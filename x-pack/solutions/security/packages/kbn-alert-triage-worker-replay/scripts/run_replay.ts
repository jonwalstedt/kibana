/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import path from 'path';
import { assertStackAllowed, connectStack, readCorpus } from '@kbn/alert-triage-testbed';
import { readProfile } from '@kbn/alert-triage-eval-runner';
import { collectExecutions, collectRun } from '../src/collect_run';
import { planLines, planRun } from '../src/plan_run';
import { compareLines, summarizeRun, summaryLines } from '../src/report_run';
import { readRunDir, readSummary, writeRunDir, writeSummary } from '../src/run_files';

const USAGE = `Replays generated alerts through the alert triage worker.

  replay plan <corpus dir> --profile <file> [--seed <text>] [--split dev|test]

  replay collect --run-id <id> --expect-docs <n> --out <dir> [--space <id>] [--poll-seconds <n>]
         [--timeout-minutes <n>] [--es <url>] [--kibana <url>] [--allow-remote]
  replay report <corpus dir> --profile <file> --out <dir> [--seed <text>] [--split dev|test]
         [--against <dir>]

plan draws the alerts and prints what a run would write and what the worker is expected to do. It
writes nothing and needs no stack.

collect polls the alerts of one run until every alert has a verdict or failure tag, or the timeout
passes (default 180 minutes), then reads the worker's workflow executions and model calls. It writes
run.json, series.jsonl, alerts.jsonl and workflows.json into --out. It only reads from the stack.

report joins a collected run with the truth of the corpus. Pass the same corpus, profile, seed and
split that the replay used. It prints the summary, writes summary.json into --out, and with
--against prints the same metrics next to those of an earlier run. Credentials come from --user and
--password (default elastic and changeme) or from ES_API_KEY in the environment.`;

const args = process.argv.slice(2);

const flag = (name: string, fallback: string): string => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const stackFrom = (): ReturnType<typeof connectStack> => {
  const config = {
    esUrl: flag('--es', 'http://localhost:9200'),
    kibanaUrl: flag('--kibana', 'http://localhost:5601'),
    user: flag('--user', 'elastic'),
    password: flag('--password', 'changeme'),
    apiKey: process.env.ES_API_KEY ?? process.env.ELASTIC_API_KEY,
  };
  assertStackAllowed(config, {
    allowRemote: args.includes('--allow-remote'),
    allowRemoteReset: false,
    reset: false,
  });
  return connectStack(config);
};

const out = (message: string): void => {
  process.stdout.write(`${message}\n`);
};

const collectCommand = async (): Promise<number> => {
  const runId = flag('--run-id', '');
  const outDir = flag('--out', '');
  const expectDocs = Number(flag('--expect-docs', ''));
  if (!runId || !outDir || !Number.isInteger(expectDocs) || expectDocs < 1) {
    throw new Error('collect needs --run-id, --out and --expect-docs with the document count');
  }
  const stack = stackFrom();
  const spaceId = flag('--space', 'default');
  const collected = await collectRun({
    stack,
    runId,
    expectDocs,
    spaceId,
    pollMs: Number(flag('--poll-seconds', '15')) * 1000,
    timeoutMs: Number(flag('--timeout-minutes', '180')) * 60 * 1000,
    log: out,
  });
  const firstWrite = Math.min(...collected.alerts.map(({ writtenAt }) => writtenAt));
  const sinceMs = (Number.isFinite(firstWrite) ? firstWrite : collected.series[0].at) - 60 * 1000;
  const workflows = await collectExecutions(stack, sinceMs);
  writeRunDir(path.resolve(outDir), { runId, spaceId, expectDocs, ...collected, ...workflows });
  out(`${collected.drained ? 'drained' : 'timed out'}: wrote ${path.resolve(outDir)}`);
  return collected.drained ? 0 : 2;
};

const reportCommand = (): number => {
  const corpusDir = args[1];
  if (!corpusDir) throw new Error('report needs a corpus directory');
  const outDir = path.resolve(flag('--out', ''));
  const profile = readProfile(flag('--profile', ''));
  const split = flag('--split', 'dev');
  if (split !== 'dev' && split !== 'test') throw new Error('--split must be dev or test');
  const { records } = readCorpus(path.resolve(corpusDir));
  const plan = planRun({ records, profile, seed: flag('--seed', 'replay-1'), split });
  const summary = summarizeRun(readRunDir(outDir), plan.arrivals, {
    sweeps: plan.sweeps,
    modelCalls: plan.expected.modelCalls,
    missingFields: plan.missingFields.map(({ field }) => field),
  });
  writeSummary(outDir, summary);
  summaryLines(summary).forEach(out);
  const against = flag('--against', '');
  if (against) compareLines(summary, readSummary(path.resolve(against))).forEach(out);
  return 0;
};

const planCommand = (): number => {
  const corpusDir = args[1];
  if (!corpusDir) throw new Error('plan needs a corpus directory');
  const profile = readProfile(flag('--profile', ''));
  const split = flag('--split', 'dev');
  if (split !== 'dev' && split !== 'test') throw new Error('--split must be dev or test');
  const { records } = readCorpus(path.resolve(corpusDir));
  const plan = planRun({ records, profile, seed: flag('--seed', 'replay-1'), split });
  planLines(plan, profile).forEach((line) => process.stdout.write(`${line}\n`));
  return 0;
};

const main = async (): Promise<number> => {
  if (args[0] === 'plan') return planCommand();
  if (args[0] === 'collect') return collectCommand();
  if (args[0] === 'report') return reportCommand();
  process.stdout.write(`${USAGE}\n`);
  return args.length ? 1 : 0;
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
);
