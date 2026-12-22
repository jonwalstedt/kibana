/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { cleanRun } from './clean_run';
import { runTagOf } from './alert_document';
import { fakeStack } from './fake_stack.test_helpers';

const prefix = 'az:triage_investigation:';

const seeded = (options: Parameters<typeof fakeStack>[0] = {}) => {
  const fake = fakeStack(options);
  fake.seed('a1', [runTagOf('run-a'), `${prefix}conv-1`]);
  fake.seed('a2', [runTagOf('run-a'), `${prefix}conv-2`]);
  fake.seed('a3', [runTagOf('run-a')]);
  fake.seed('ab1', [runTagOf('run-ab'), `${prefix}conv-9`]);
  fake.seed('real-alert', ['some-analyst-tag']);
  return fake;
};

describe('cleanRun', () => {
  it('deletes the alerts of the run and nothing else, even for a run id that starts the same', async () => {
    const fake = seeded();
    await cleanRun({ stack: fake.stack, runId: 'run-a', confirm: true });
    expect([...fake.docs.keys()].sort()).toEqual(['ab1', 'real-alert']);
  });

  it('deletes the investigation conversations before the alerts, because the alert tags are the only link to them', async () => {
    const fake = seeded();
    await cleanRun({ stack: fake.stack, runId: 'run-a', confirm: true });
    const deletes = fake.calls.filter((call) => call.startsWith('DELETE'));
    expect(deletes.map((call) => call.split('/').pop()).sort()).toEqual(['conv-1', 'conv-2']);
    expect(fake.calls.indexOf('delete-by-query')).toBeGreaterThan(
      fake.calls.lastIndexOf(deletes[0])
    );
    expect(fake.calls[fake.calls.length - 1]).toBe('delete-by-query');
  });

  it('keeps the alerts when a conversation cannot be deleted, so a second try can still find it', async () => {
    const fake = seeded({ conversationErrors: { 'conv-2': 500 } });
    await expect(cleanRun({ stack: fake.stack, runId: 'run-a', confirm: true })).rejects.toThrow(
      'conv-2'
    );
    expect(fake.docs.has('a1')).toBe(true);
    expect(fake.calls).not.toContain('delete-by-query');
  });

  it('treats a conversation that is already gone as deleted', async () => {
    const fake = seeded({ conversationErrors: { 'conv-1': 404 } });
    const result = await cleanRun({ stack: fake.stack, runId: 'run-a', confirm: true });
    expect(result.deleted).toBe(true);
    expect(fake.docs.has('a1')).toBe(false);
  });

  it('only counts what it would delete unless it is confirmed', async () => {
    const fake = seeded();
    const result = await cleanRun({ stack: fake.stack, runId: 'run-a', confirm: false });
    expect(result).toEqual({ alerts: 3, conversations: 2, deleted: false });
    expect(fake.docs.size).toBe(5);
    expect(fake.calls).toEqual([]);
  });

  it('refuses a run id that could match other runs', async () => {
    const fake = seeded();
    await expect(cleanRun({ stack: fake.stack, runId: '', confirm: true })).rejects.toThrow(
      'run id'
    );
    expect(fake.docs.size).toBe(5);
  });
});
