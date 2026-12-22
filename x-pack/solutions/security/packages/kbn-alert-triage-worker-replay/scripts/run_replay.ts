/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import path from 'path';
import { assertStackAllowed, connectStack, readCorpus } from '@kbn/alert-triage-testbed';
import { readProfile } from '@kbn/alert-triage-eval-runner';
import { assertRunId } from '../src/alert_document';
import type { FilterDecision } from '../src/alert_document';
import { cleanRun } from '../src/clean_run';
import {
  DEFAULT_AUDIT_SHARE,
  FILTER_LABEL,
  applyFilter,
  assertAuditShare,
  assertFilterCallsConfirmed,
  batchesOf,
  filterTargetFromEnv,
} from '../src/filter_hook';
import { planLines, planRun } from '../src/plan_run';
import { stackConfigFrom } from '../src/stack_args';
import { assertCallsConfirmed, replayRun } from '../src/write_alerts';

const USAGE = `Replays generated alerts through the alert triage worker.

  replay plan <corpus dir> --profile <file> [--seed <text>] [--split dev|test]

  replay replay <corpus dir> --profile <file> --run-id <id> [--speed <n>] [--space <id>]
         [--seed <text>] [--split dev|test] [--confirm-docs <n>] [--confirm-calls <n>]
         [--interim-filter --confirm-filter-calls <n> [--audit-share <0 to 1>]]
         --es <url> --kibana <url> [--allow-remote]
  replay clean --run-id <id> [--space <id>] [--confirm-clean] --es <url> --kibana <url>

plan draws the alerts and prints what a run would write and what the worker is expected to do. It
writes nothing and needs no stack.

replay writes the drawn alerts into the security alerts index of a stack, tagged with the run id, at
the pace of the profile divided by --speed. The worker then picks them up on its own schedule and
calls its model, so the command needs --confirm-docs with the document count and --confirm-calls
with the expected model calls that plan prints. Without them it only prints the plan.

--interim-filter (${FILTER_LABEL}) sends the alerts through a decision endpoint before
writing and writes the ones it rates benign already closed, so the worker skips them. The endpoint
comes from FILTER_ES_URL, FILTER_ENDPOINT and FILTER_API_KEY in the environment. It needs dev split,
and --confirm-filter-calls must equal the number of calls it prints. A failed call leaves its alerts
open. Pass the printed alert count minus the closed alerts to collect as --expect-docs.

clean deletes the alerts of one run and the investigation conversations the worker created for them.
Without --confirm-clean it only counts. Credentials come from --user and --password (default elastic
and changeme) or from ES_API_KEY in the environment.`;

const args = process.argv.slice(2);

const flag = (name: string, fallback: string): string => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const stackFrom = (): ReturnType<typeof connectStack> => {
  const config = stackConfigFrom(args, process.env);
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

const replayCommand = async (): Promise<number> => {
  const corpusDir = args[1];
  if (!corpusDir) throw new Error('replay needs a corpus directory');
  const profile = readProfile(flag('--profile', ''));
  const split = flag('--split', 'dev');
  if (split !== 'dev' && split !== 'test') throw new Error('--split must be dev or test');
  const { records } = readCorpus(path.resolve(corpusDir));
  const plan = planRun({ records, profile, seed: flag('--seed', 'replay-1'), split });
  planLines(plan, profile).forEach(out);
  if (!flag('--confirm-docs', '') && !flag('--confirm-calls', '')) {
    out(
      `nothing was written. To write ${plan.documents} documents add --run-id <id> --confirm-docs ${plan.documents} --confirm-calls ${plan.expected.modelCalls}`
    );
    return 0;
  }
  assertCallsConfirmed(plan.expected.modelCalls, Number(flag('--confirm-calls', '')));
  let filtered: Map<string, FilterDecision> | undefined;
  if (args.includes('--interim-filter')) {
    assertRunId(flag('--run-id', ''));
    if (Number(flag('--confirm-docs', '')) !== plan.documents) {
      throw new Error(`--confirm-docs must be ${plan.documents} before the filter makes any call`);
    }
    if (split !== 'dev') throw new Error(`the ${FILTER_LABEL} runs on the dev split only`);
    assertAuditShare(Number(flag('--audit-share', String(DEFAULT_AUDIT_SHARE))));
    const planned = batchesOf(plan.arrivals, records).length;
    out(`${FILTER_LABEL}: ${planned} calls to the filter endpoint`);
    assertFilterCallsConfirmed(planned, Number(flag('--confirm-filter-calls', '')));
    const result = await applyFilter({
      target: filterTargetFromEnv(process.env),
      arrivals: plan.arrivals,
      records,
      seed: flag('--seed', 'replay-1'),
      auditShare: Number(flag('--audit-share', String(DEFAULT_AUDIT_SHARE))),
      log: out,
    });
    filtered = result.decisions;
    out(
      `${FILTER_LABEL}: collect --expect-docs ${plan.documents - result.closed.size} (the closed alerts never get a verdict)`
    );
  }
  await replayRun({
    stack: stackFrom(),
    arrivals: plan.arrivals,
    records: records.filter((record) => record.split === split),
    runId: flag('--run-id', ''),
    speed: Number(flag('--speed', '1')),
    confirmDocs: Number(flag('--confirm-docs', '')),
    filtered,
    spaceId: flag('--space', 'default'),
    log: out,
  });
  return 0;
};

const cleanCommand = async (): Promise<number> => {
  const result = await cleanRun({
    stack: stackFrom(),
    runId: flag('--run-id', ''),
    confirm: args.includes('--confirm-clean'),
    spaceId: flag('--space', 'default'),
    log: out,
  });
  if (!result.deleted) out('nothing was deleted. Add --confirm-clean to delete them');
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
  if (args[0] === 'replay') return replayCommand();
  if (args[0] === 'clean') return cleanCommand();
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
