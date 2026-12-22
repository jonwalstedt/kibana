/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { readRunDir, readSummary, writeRunDir, writeSummary } from './run_files';
import type { CollectedRun, RunSummary } from './report_run';

const run: CollectedRun = {
  runId: 'run-a',
  spaceId: 'default',
  expectDocs: 2,
  drained: true,
  series: [
    {
      at: 10,
      elapsedMs: 0,
      found: 2,
      claimed: 0,
      settled: 0,
      outcomes: { true_positive: 0, false_positive: 0, inconclusive: 0, failed: 0, open: 2 },
    },
  ],
  alerts: [
    { id: 'run-a-1', writtenAt: 1, outcome: 'open', claimed: false },
    { id: 'run-a-2', writtenAt: 2, outcome: 'inconclusive', claimed: true, seenAt: 9 },
  ],
  executions: [{ workflowId: 'system-security-floor-alert-triage-default', startedAt: 5 }],
  prompts: [{ startedAt: 6, inputTokens: 100, outputTokens: 20 }],
};

describe('run files', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-run-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads back exactly what collect wrote, so a report can be rebuilt later', () => {
    writeRunDir(path.join(dir, 'nested'), run);
    expect(readRunDir(path.join(dir, 'nested'))).toEqual(run);
  });

  it('keeps one alert per line so large runs can be inspected with line tools', () => {
    writeRunDir(dir, run);
    expect(fs.readFileSync(path.join(dir, 'alerts.jsonl'), 'utf8').trim().split('\n')).toHaveLength(
      2
    );
  });

  it('reads an empty run', () => {
    writeRunDir(dir, { ...run, series: [], alerts: [] });
    expect(readRunDir(dir)).toMatchObject({ series: [], alerts: [] });
  });

  it('names the missing file and the command that creates it', () => {
    expect(() => readRunDir(dir)).toThrow(/run\.json does not exist\. Run collect with --out/);
    expect(() => readSummary(dir)).toThrow(/summary\.json does not exist/);
  });

  it('reads back a summary written for comparison', () => {
    const summary = { runId: 'run-a', documents: 2 } as RunSummary;
    writeSummary(dir, summary);
    expect(readSummary(dir)).toEqual(summary);
  });
});
