/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import path from 'path';
import { assertStackAllowed, connectStack, readCorpus } from '@kbn/alert-triage-testbed';
import { readProfile } from '@kbn/alert-triage-eval-runner';
import { internalKibana } from '../src/kibana_client';
import { planLines, planRun } from '../src/plan_run';
import { STEP_TEXT, applySetup, readSetupState, stepsOf } from '../src/setup_stack';

const USAGE = `Replays generated alerts through the alert triage worker.

  replay plan <corpus dir> --profile <file> [--seed <text>] [--split dev|test]
  replay setup [--es <url>] [--kibana <url>] [--allow-remote] [--confirm-setup]

plan draws the alerts and prints what a run would write and what the worker is expected to do. It
writes nothing and needs no stack.

setup prepares a stack for a run: it switches on the AlertZero advanced setting, creates the alert
triage worker's service account with its built-in role, and enables the worker. Without
--confirm-setup it only prints what it would change. Credentials come from --user and --password
(default elastic and changeme) or from ES_API_KEY in the environment.`;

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

const setupCommand = async (): Promise<number> => {
  const kibana = internalKibana(stackFrom());
  const log = (message: string): void => {
    process.stdout.write(`${message}\n`);
  };
  if (!args.includes('--confirm-setup')) {
    const steps = stepsOf(await readSetupState(kibana));
    log(steps.length ? 'setup would:' : 'the stack is already set up');
    steps.forEach((step) => log(`  ${STEP_TEXT[step]}`));
    if (steps.length) log('run again with --confirm-setup to apply');
    return 0;
  }
  await applySetup(kibana, (message) => log(`done: ${message}`));
  log('the stack is set up');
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
  if (args[0] === 'setup') return setupCommand();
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
