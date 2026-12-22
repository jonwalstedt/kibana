/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AlertRow, Outcome, SeriesRow } from './collect_run';
import { compareLines, summarizeRun, summaryLines } from './report_run';
import type { CollectedRun, Expected } from './report_run';
import { arrivalOf } from './test_helpers';

const MINUTE = 60_000;
const WRITTEN = Date.parse('2026-12-22T18:00:00.000Z');

const arrivals = [
  arrivalOf({ id: 'x1', truth: 'attack' }),
  arrivalOf({ id: 'x2', truth: 'attack' }),
  arrivalOf({ id: 'x3', truth: 'benign' }),
  arrivalOf({ id: 'x4', truth: 'benign' }),
];

const alertOf = (id: string, outcome: Outcome, minutes?: number): AlertRow => ({
  id: `run-a-${id}`,
  writtenAt: WRITTEN,
  outcome,
  claimed: false,
  seenAt: minutes === undefined ? undefined : WRITTEN + minutes * MINUTE,
});

const seriesOf = (rows: Array<[number, number]>): SeriesRow[] =>
  rows.map(([found, settled], i) => ({
    at: WRITTEN + i * MINUTE,
    elapsedMs: i * MINUTE,
    found,
    claimed: 0,
    settled,
    outcomes: { true_positive: 0, false_positive: 0, inconclusive: 0, failed: 0, open: 0 },
  }));

const expected: Expected = { sweeps: 8, modelCalls: 8, missingFields: ['cloud.region'] };

const runOf = (overrides: Partial<CollectedRun> = {}): CollectedRun => ({
  runId: 'run-a',
  spaceId: 'default',
  expectDocs: 4,
  drained: true,
  series: seriesOf([
    [2, 0],
    [4, 1],
    [4, 4],
  ]),
  alerts: [
    alertOf('x1', 'true_positive', 5),
    alertOf('x2', 'false_positive', 10),
    alertOf('x3', 'false_positive', 20),
    alertOf('x4', 'true_positive', 40),
  ],
  executions: [
    { workflowId: 'system-security-floor-alert-triage-default', startedAt: 1, status: 'completed' },
    { workflowId: 'system-security-floor-alert-triage-default', startedAt: 2, status: 'completed' },
    { workflowId: 'system-security-floor-alert-triage-batch', startedAt: 3, duration: 20_000 },
    {
      workflowId: 'system-security-floor-alert-triage-batch',
      startedAt: 4,
      duration: 30_000,
      status: 'failed',
    },
    { workflowId: 'system-security-floor-alert-analysis', startedAt: 5 },
  ],
  prompts: [
    { startedAt: 1, inputTokens: 1000, outputTokens: 200 },
    { startedAt: 2, inputTokens: 500, outputTokens: 100 },
  ],
  ...overrides,
});

describe('summarizeRun', () => {
  it('judges each outcome against the truth the corpus gave the alert', () => {
    const run = runOf({
      alerts: [
        alertOf('x1', 'false_positive', 5),
        alertOf('x3', 'true_positive', 5),
        alertOf('x4', 'true_positive', 5),
      ],
    });
    const summary = summarizeRun(run, arrivals, expected);
    expect(summary.attacks).toMatchObject({ true_positive: 0, false_positive: 1 });
    expect(summary.benign).toMatchObject({ true_positive: 2, false_positive: 0 });
  });

  it('refuses an alert that is not in the plan, because its truth would be guessed', () => {
    const run = runOf({ alerts: [alertOf('unknown', 'open')] });
    expect(() => summarizeRun(run, arrivals, expected)).toThrow('not in the plan');
  });

  it('measures the time to a verdict from the write to the first poll that saw it, leaving out alerts without one', () => {
    const { minutesToVerdict } = summarizeRun(runOf(), arrivals, expected);
    expect(minutesToVerdict).toEqual({ p50: 10, p90: 40, max: 40 });
    const withOpen = runOf({
      alerts: [alertOf('x1', 'true_positive', 5), alertOf('x2', 'open')],
    });
    expect(summarizeRun(withOpen, arrivals, expected).minutesToVerdict).toEqual({
      p50: 5,
      p90: 5,
      max: 5,
    });
  });

  it('takes the backlog as the alerts written but not yet settled', () => {
    const summary = summarizeRun(runOf(), arrivals, expected);
    expect(summary.peakUnsettled).toBe(3);
    expect(summary.finalUnsettled).toBe(0);
  });

  it('counts the sweeps of this space, the batches, the failed runs, the model calls and the tokens', () => {
    const summary = summarizeRun(runOf(), arrivals, expected);
    expect(summary).toMatchObject({
      sweeps: 2,
      batches: 2,
      batchMeanSeconds: 25,
      failedRuns: 1,
      modelCalls: 2,
      inputTokens: 1500,
      outputTokens: 300,
    });
    const other = summarizeRun(runOf({ spaceId: 'other' }), arrivals, expected);
    expect(other.sweeps).toBe(0);
  });
});

describe('summaryLines', () => {
  it('shows the real counts beside what the runner model expected', () => {
    const text = summaryLines(summarizeRun(runOf(), arrivals, expected)).join('\n');
    expect(text).toContain('sweeps: 2 (expected 8)');
    expect(text).toContain('model calls: 2 (expected 8)');
    expect(text).toContain('cloud.region');
  });

  it('says so when the run did not drain', () => {
    const text = summaryLines(summarizeRun(runOf({ drained: false }), arrivals, expected)).join(
      '\n'
    );
    expect(text).toContain('did not drain');
  });
});

describe('compareLines', () => {
  it('puts the two runs side by side for each metric', () => {
    const current = summarizeRun(runOf(), arrivals, expected);
    const other = summarizeRun(
      runOf({
        runId: 'run-b',
        alerts: runOf().alerts.map((alert) => ({
          ...alert,
          id: alert.id.replace('run-a', 'run-b'),
        })),
        prompts: [{ startedAt: 1, inputTokens: 10, outputTokens: 1 }],
      }),
      arrivals,
      expected
    );
    const lines = compareLines(current, other);
    expect(lines[0]).toContain('run-a');
    expect(lines[0]).toContain('run-b');
    const calls = lines.find((line) => line.startsWith('model calls')) ?? '';
    expect(calls.replace(/\s+/g, ' ')).toBe('model calls 2 1');
  });
});
