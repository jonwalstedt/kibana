/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { collectExecutions, collectRun, outcomeOf } from './collect_run';
import { alertOf, fakeRunStack } from './fake_run_stack.test_helpers';

const START = Date.parse('2026-12-22T18:00:00.000Z');

const clock = () => {
  const state = { time: START };
  return {
    state,
    now: (): number => state.time,
    sleep: async (ms: number): Promise<void> => {
      state.time += ms;
    },
  };
};

describe('outcomeOf', () => {
  it('reads the verdict from the tags, and a failure only when there is no verdict', () => {
    expect(outcomeOf(['az:false_positive', 'az:triage_pending'])).toBe('false_positive');
    expect(outcomeOf(['az:true_positive'])).toBe('true_positive');
    expect(outcomeOf(['az:inconclusive'])).toBe('inconclusive');
    expect(outcomeOf(['az:triage_failed'])).toBe('failed');
    expect(outcomeOf(['az:triage_failed', 'az:true_positive'])).toBe('true_positive');
  });

  it('does not count a claim as a verdict', () => {
    expect(outcomeOf(['az:triage_pending', 'az:triage_exec:abc'])).toBe('open');
    expect(outcomeOf([])).toBe('open');
  });
});

describe('collectRun', () => {
  const snapshots = [
    [alertOf('a1', 0), alertOf('a2', 0)],
    [alertOf('a1', 0, ['az:triage_pending']), alertOf('a2', 0, ['az:triage_pending'])],
    [alertOf('a1', 0, ['az:false_positive']), alertOf('a2', 0, ['az:triage_pending'])],
    [alertOf('a1', 0, ['az:false_positive']), alertOf('a2', 0, ['az:true_positive'])],
  ];

  it('polls until every expected alert has a verdict or a failure, and says it drained', async () => {
    const fake = fakeRunStack({ snapshots });
    const time = clock();
    const result = await collectRun({
      stack: fake.stack,
      runId: 'run-a',
      expectDocs: 2,
      pollMs: 10_000,
      now: time.now,
      sleep: time.sleep,
    });
    expect(result.drained).toBe(true);
    expect(result.series).toHaveLength(4);
    expect(result.series.map(({ settled }) => settled)).toEqual([0, 0, 1, 2]);
    expect(result.series.map(({ claimed }) => claimed)).toEqual([0, 2, 1, 0]);
  });

  it('records when each alert was first seen with its verdict, not when it was last polled', async () => {
    const fake = fakeRunStack({ snapshots });
    const time = clock();
    const result = await collectRun({
      stack: fake.stack,
      runId: 'run-a',
      expectDocs: 2,
      pollMs: 10_000,
      now: time.now,
      sleep: time.sleep,
    });
    const byId = new Map(result.alerts.map((alert) => [alert.id, alert]));
    expect(byId.get('a1')?.seenAt).toBe(START + 20_000);
    expect(byId.get('a2')?.seenAt).toBe(START + 30_000);
  });

  it('gives up at the timeout and reports that the run did not drain', async () => {
    const fake = fakeRunStack({ snapshots: [[alertOf('a1', 0)]] });
    const time = clock();
    const result = await collectRun({
      stack: fake.stack,
      runId: 'run-a',
      expectDocs: 1,
      pollMs: 10_000,
      timeoutMs: 30_000,
      now: time.now,
      sleep: time.sleep,
    });
    expect(result.drained).toBe(false);
    expect(result.series.length).toBe(4);
  });

  it('does not stop on the alerts it has seen so far when more are still to be written', async () => {
    const fake = fakeRunStack({
      snapshots: [
        [alertOf('a1', 0, ['az:true_positive'])],
        [alertOf('a1', 0, ['az:true_positive']), alertOf('a2', 0, ['az:true_positive'])],
      ],
    });
    const time = clock();
    const result = await collectRun({
      stack: fake.stack,
      runId: 'run-a',
      expectDocs: 2,
      pollMs: 10_000,
      now: time.now,
      sleep: time.sleep,
    });
    expect(result.series).toHaveLength(2);
  });

  it('searches only the alerts that carry the run tag', async () => {
    const fake = fakeRunStack({ snapshots: [[alertOf('a1', 0, ['az:true_positive'])]] });
    await collectRun({ stack: fake.stack, runId: 'run-a', expectDocs: 1, pollMs: 1 });
    expect(JSON.stringify(fake.searches[0].body)).toContain('e2e-run:run-a');
  });
});

describe('collectExecutions', () => {
  it('reads the workflow runs and the tokens of each model call', async () => {
    const fake = fakeRunStack({
      snapshots: [[]],
      executions: [
        {
          workflowId: 'system-security-floor-alert-triage-batch',
          status: 'completed',
          startedAt: '2026-12-22T18:32:36.469Z',
          finishedAt: '2026-12-22T18:32:58.147Z',
          duration: 21678,
          triggeredBy: 'workflow-step',
        },
      ],
      prompts: [
        { startedAt: '2026-12-22T18:32:39.862Z', usage: { inputTokens: 3594, outputTokens: 864 } },
      ],
    });
    const { executions, prompts } = await collectExecutions(fake.stack, START);
    expect(executions[0]).toMatchObject({ duration: 21678, status: 'completed' });
    expect(prompts).toEqual([
      { startedAt: Date.parse('2026-12-22T18:32:39.862Z'), inputTokens: 3594, outputTokens: 864 },
    ]);
  });

  it('only asks for runs that started after the run did', async () => {
    const fake = fakeRunStack({ snapshots: [[]] });
    await collectExecutions(fake.stack, START);
    expect(JSON.stringify(fake.searches[0].body)).toContain('2026-12-22T18:00:00.000Z');
  });
});
