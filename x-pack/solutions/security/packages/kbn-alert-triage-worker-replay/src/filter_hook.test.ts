/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { sendDecision } from '@kbn/alert-triage-eval-runner';
import {
  applyFilter,
  assertFilterCallsConfirmed,
  batchesOf,
  filterTargetFromEnv,
} from './filter_hook';
import { arrivalOf, recordOf } from './test_helpers';

const ruleOf = (uuid: string) => ({ ...recordOf().rule, uuid, name: `Rule ${uuid}` });

const records = [
  recordOf({ id: 'r-a', rule: ruleOf('rule-a') }),
  recordOf({ id: 'r-b', rule: ruleOf('rule-b') }),
];

const arrivals = (spec: Array<[string, string, number]>) =>
  spec.map(([id, recordId, atMs]) => arrivalOf({ id, recordId, atMs }));

const answer = (attackProbability: number, confidence = 0.95) => ({
  attackProbability,
  confidence,
  probabilities: { true_positive: attackProbability, false_positive: 1 - attackProbability },
  extras: {},
});

const target = { es: 'http://filter', endpoint: 'ep', authorization: 'ApiKey k' };

describe('filterTargetFromEnv', () => {
  it('names every missing variable so a run does not stop on them one at a time', () => {
    expect(() => filterTargetFromEnv({ FILTER_ENDPOINT: 'ep' })).toThrow(
      'needs FILTER_ES_URL, FILTER_API_KEY'
    );
  });

  it('sends the key as an API key to the configured endpoint only', () => {
    expect(
      filterTargetFromEnv({ FILTER_ES_URL: 'http://x', FILTER_ENDPOINT: 'ep', FILTER_API_KEY: 'k' })
    ).toEqual({ es: 'http://x', endpoint: 'ep', authorization: 'ApiKey k' });
  });
});

describe('batchesOf', () => {
  it('never mixes rules in one batch, because the decision request holds one rule', () => {
    const batches = batchesOf(
      arrivals([
        ['a1', 'r-a', 1],
        ['b1', 'r-b', 2],
        ['a2', 'r-a', 3],
      ]),
      records
    );
    expect(batches.map((batch) => batch.map(({ id }) => id))).toEqual([['a1', 'a2'], ['b1']]);
  });

  it('cuts a rule into batches of the batch size, in arrival order', () => {
    const many = arrivals(Array.from({ length: 7 }, (_u, i) => [`a${i}`, 'r-a', 10 - i]));
    const batches = batchesOf(many, records, 5);
    expect(batches.map((batch) => batch.length)).toEqual([5, 2]);
    expect(batches[0][0].id).toBe('a6');
  });

  it('fails on an arrival whose record is not in the corpus', () => {
    expect(() => batchesOf(arrivals([['x', 'missing', 1]]), records)).toThrow('no record');
  });
});

describe('assertFilterCallsConfirmed', () => {
  it('accepts only the exact planned count, because the filter calls are the cost of the run', () => {
    expect(() => assertFilterCallsConfirmed(3, 3)).not.toThrow();
    expect(() => assertFilterCallsConfirmed(3, 2)).toThrow('--confirm-filter-calls 3');
    expect(() => assertFilterCallsConfirmed(3, 4)).toThrow('--confirm-filter-calls 3');
    expect(() => assertFilterCallsConfirmed(3, NaN)).toThrow('--confirm-filter-calls 3');
  });
});

describe('applyFilter', () => {
  const run = async (
    send: typeof sendDecision,
    spec: Array<[string, string, number]>,
    batchSize?: number
  ) => applyFilter({ target, arrivals: arrivals(spec), records, send, batchSize });

  it('closes the alerts rated benign and leaves attack and middle alerts open', async () => {
    const send = jest.fn(async () => [answer(0.001), answer(0.99), answer(0.5)]);
    const result = await run(send, [
      ['a1', 'r-a', 1],
      ['a2', 'r-a', 2],
      ['a3', 'r-a', 3],
    ]);
    expect([...result.closed]).toEqual(['a1']);
    expect(result).toMatchObject({ calls: 1, failedCalls: 0 });
  });

  it('applies the stricter benign bound to a batch than to a single alert', async () => {
    const single = await run(async () => [answer(0.03)], [['a1', 'r-a', 1]]);
    const batched = await run(
      async () => [answer(0.03), answer(0.03)],
      [
        ['a1', 'r-a', 1],
        ['a2', 'r-a', 2],
      ]
    );
    expect([...single.closed]).toEqual(['a1']);
    expect(batched.closed.size).toBe(0);
  });

  it('does not close a benign-looking alert the filter is unsure about', async () => {
    const result = await run(async () => [answer(0.001, 0.5)], [['a1', 'r-a', 1]]);
    expect(result.closed.size).toBe(0);
  });

  it('leaves the alerts of a failed call open and still filters the other batches', async () => {
    const logs: string[] = [];
    const send = jest
      .fn()
      .mockRejectedValueOnce(new Error('status 503'))
      .mockResolvedValueOnce([answer(0.001)]);
    const result = await applyFilter({
      target,
      arrivals: arrivals([
        ['a1', 'r-a', 1],
        ['b1', 'r-b', 2],
      ]),
      records,
      send,
      log: (message) => logs.push(message),
    });
    expect([...result.closed]).toEqual(['b1']);
    expect(result).toMatchObject({ calls: 2, failedCalls: 1 });
    expect(logs.join('\n')).toContain('stay open: status 503');
  });

  it('labels its output so nobody mistakes it for the product path', async () => {
    const logs: string[] = [];
    await applyFilter({
      target,
      arrivals: arrivals([['a1', 'r-a', 1]]),
      records,
      send: async () => [answer(0.5)],
      log: (message) => logs.push(message),
    });
    expect(logs.every((line) => line.startsWith('interim filter, not the product path'))).toBe(
      true
    );
  });
});
