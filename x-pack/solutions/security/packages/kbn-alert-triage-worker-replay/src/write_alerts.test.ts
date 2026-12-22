/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { fakeClock, fakeStack } from './fake_stack.test_helpers';
import { alertsAliasOf, assertCallsConfirmed, replayRun, scheduleOf } from './write_alerts';
import { arrivalOf, recordOf } from './test_helpers';

const MINUTE = 60 * 1000;

const records = [recordOf({ id: 'record-1' })];

const arrivalsAt = (offsetsMs: number[]) =>
  offsetsMs.map((atMs, i) => arrivalOf({ id: `a${i}`, atMs, recordId: 'record-1' }));

describe('scheduleOf', () => {
  it('orders the arrivals and groups those that fall in the same tick', () => {
    const ticks = scheduleOf(arrivalsAt([12_000, 1000, 2000]), 1, 5000);
    expect(ticks.map((tick) => tick.dueMs)).toEqual([0, 10_000]);
    expect(ticks[0].arrivals.map(({ id }) => id)).toEqual(['a1', 'a2']);
  });

  it('shrinks the schedule by the speed', () => {
    const ticks = scheduleOf(arrivalsAt([10 * MINUTE]), 10, 5000);
    expect(ticks[0].dueMs).toBe(MINUTE);
  });
});

describe('replayRun', () => {
  const run = (overrides: Partial<Parameters<typeof replayRun>[0]> = {}) => {
    const fake = fakeStack({ failBulk: undefined });
    const time = fakeClock();
    const arrivals = arrivalsAt([0, 1000, 10 * MINUTE]);
    const promise = replayRun({
      stack: fake.stack,
      arrivals,
      records,
      runId: 'run-a',
      speed: 1,
      confirmDocs: arrivals.length,
      now: time.now,
      sleep: time.sleep,
      ...overrides,
    });
    return { fake, time, promise };
  };

  it('writes nothing when the confirmed count differs from the plan', async () => {
    const { fake, promise } = run({ confirmDocs: 2 });
    await expect(promise).rejects.toThrow('nothing was written');
    expect(fake.docs.size).toBe(0);
  });

  it('writes the alerts the filter closed as closed and the others open, with the filter audit fields', async () => {
    const decision = {
      attackProbability: 0.01,
      confidence: 0.97,
      steeringProbability: 0.02,
      settings: 's',
    };
    const { fake, promise } = run({
      filtered: new Map([
        ['a1', { ...decision, action: 'closed' as const }],
        ['a2', { ...decision, action: 'audit_sample' as const }],
      ]),
    });
    await promise;
    const doc = (id: string) => fake.docs.get(`run-a-${id}`);
    expect(['a0', 'a1', 'a2'].map((id) => doc(id)?.['kibana.alert.workflow_status'])).toEqual([
      'open',
      'closed',
      'open',
    ]);
    expect(doc('a1')?.['e2e.filter.attack_probability']).toBe(0.01);
    expect(doc('a0')?.['e2e.filter.action']).toBeUndefined();
  });

  it('refuses a run id that could match other runs', async () => {
    const { fake, promise } = run({ runId: 'a' });
    await expect(promise).rejects.toThrow('run id');
    expect(fake.docs.size).toBe(0);
  });

  it('writes every arrival once, tagged with the run, into the space alerts index', async () => {
    const { fake, promise } = run();
    expect(await promise).toBe(3);
    expect(fake.docs.size).toBe(3);
    expect(fake.bulks.every(({ index }) => index === alertsAliasOf('default'))).toBe(true);
    expect(
      [...fake.docs.values()].every(
        (doc) => (doc['kibana.alert.workflow_tags'] as string[])[0] === 'e2e-run:run-a'
      )
    ).toBe(true);
  });

  it('stamps the time of writing, even when the schedule is compressed', async () => {
    const { fake, time, promise } = run({ speed: 10 });
    await promise;
    const last = fake.bulks[fake.bulks.length - 1];
    expect(Date.parse(String(last.timestamps[0]))).toBe(time.start + MINUTE);
  });

  it('waits for the schedule, scaled by the speed', async () => {
    const slow = run({ speed: 1 });
    await slow.promise;
    expect(slow.time.clock.time - slow.time.start).toBe(10 * MINUTE);
    const fast = run({ speed: 10 });
    await fast.promise;
    expect(fast.time.clock.time - fast.time.start).toBe(MINUTE);
  });

  it('stops at the first failed bulk write and says how many documents were written', async () => {
    const fake = fakeStack({ failBulk: 2 });
    const time = fakeClock();
    await expect(
      replayRun({
        stack: fake.stack,
        arrivals: arrivalsAt([0, 0, 0]),
        records,
        runId: 'run-a',
        speed: 1,
        confirmDocs: 3,
        chunk: 1,
        now: time.now,
        sleep: time.sleep,
      })
    ).rejects.toThrow('after 1 documents: disk is full');
    expect(fake.calls.filter((call) => call === 'bulk')).toHaveLength(2);
    expect(fake.docs.size).toBe(1);
  });
});

describe('assertCallsConfirmed', () => {
  it('refuses to start until the person has accepted at least the expected number of model calls', () => {
    expect(() => assertCallsConfirmed(8, Number.NaN)).toThrow('8 model calls');
    expect(() => assertCallsConfirmed(8, 7)).toThrow('--confirm-calls 8');
  });

  it('accepts a confirmation that covers the expected calls', () => {
    expect(() => assertCallsConfirmed(8, 8)).not.toThrow();
    expect(() => assertCallsConfirmed(8, 24)).not.toThrow();
  });
});
