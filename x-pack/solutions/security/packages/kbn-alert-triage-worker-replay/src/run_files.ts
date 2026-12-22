/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import fs from 'fs';
import path from 'path';
import type { CollectedRun, RunSummary } from './report_run';

const FILES = {
  info: 'run.json',
  series: 'series.jsonl',
  alerts: 'alerts.jsonl',
  workflows: 'workflows.json',
  summary: 'summary.json',
};

const jsonLines = (rows: readonly unknown[]): string =>
  rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');

const readJson = <T>(dir: string, file: string): T => {
  const target = path.join(dir, file);
  if (!fs.existsSync(target)) {
    throw new Error(`${target} does not exist. Run collect with --out ${dir} first`);
  }
  return JSON.parse(fs.readFileSync(target, 'utf8')) as T;
};

const readLines = <T>(dir: string, file: string): T[] => {
  const text = fs.readFileSync(path.join(dir, file), 'utf8');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
};

export const writeRunDir = (dir: string, run: CollectedRun): void => {
  fs.mkdirSync(dir, { recursive: true });
  const { series, alerts, executions, prompts, ...info } = run;
  fs.writeFileSync(path.join(dir, FILES.info), `${JSON.stringify(info, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, FILES.series), jsonLines(series));
  fs.writeFileSync(path.join(dir, FILES.alerts), jsonLines(alerts));
  fs.writeFileSync(
    path.join(dir, FILES.workflows),
    `${JSON.stringify({ executions, prompts }, null, 2)}\n`
  );
};

export const readRunDir = (dir: string): CollectedRun => {
  const info = readJson<Omit<CollectedRun, 'series' | 'alerts' | 'executions' | 'prompts'>>(
    dir,
    FILES.info
  );
  const { executions, prompts } = readJson<Pick<CollectedRun, 'executions' | 'prompts'>>(
    dir,
    FILES.workflows
  );
  return {
    ...info,
    series: readLines(dir, FILES.series),
    alerts: readLines(dir, FILES.alerts),
    executions,
    prompts,
  };
};

export const writeSummary = (dir: string, summary: RunSummary): void => {
  fs.writeFileSync(path.join(dir, FILES.summary), `${JSON.stringify(summary, null, 2)}\n`);
};

export const readSummary = (dir: string): RunSummary => readJson<RunSummary>(dir, FILES.summary);
