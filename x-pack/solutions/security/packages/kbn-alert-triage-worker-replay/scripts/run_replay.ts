/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import path from 'path';
import { assertStackAllowed, connectStack, readCorpus } from '@kbn/alert-triage-testbed';
import { readProfile } from '@kbn/alert-triage-eval-runner';
import { cleanRun } from '../src/clean_run';
import { planLines, planRun } from '../src/plan_run';
import { assertCallsConfirmed, replayRun } from '../src/write_alerts';

const USAGE = `Replays generated alerts through the alert triage worker.

  replay plan <corpus dir> --profile <file> [--seed <text>] [--split dev|test]

  replay replay <corpus dir> --profile <file> --run-id <id> [--speed <n>] [--space <id>]
         [--seed <text>] [--split dev|test] [--confirm-docs <n>] [--confirm-calls <n>]
         [--es <url>] [--kibana <url>] [--allow-remote]
  replay clean --run-id <id> [--space <id>] [--confirm-clean] [--es <url>] [--kibana <url>]

plan draws the alerts and prints what a run would write and what the worker is expected to do. It
writes nothing and needs no stack.

replay writes the drawn alerts into the security alerts index of a stack, tagged with the run id, at
the pace of the profile divided by --speed. The worker then picks them up on its own schedule and
calls its model, so the command needs --confirm-docs with the document count and --confirm-calls
with the expected model calls that plan prints. Without them it only prints the plan.

clean deletes the alerts of one run and the investigation conversations the worker created for them.
Without --confirm-clean it only counts. Credentials come from --user and --password (default elastic
and changeme) or from ES_API_KEY in the environment.`;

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
  await replayRun({
    stack: stackFrom(),
    arrivals: plan.arrivals,
    records: records.filter((record) => record.split === split),
    runId: flag('--run-id', ''),
    speed: Number(flag('--speed', '1')),
    confirmDocs: Number(flag('--confirm-docs', '')),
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
