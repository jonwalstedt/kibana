/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { CorpusRecord } from '@kbn/alert-triage-testbed';
import { buildDecisionRequest, laneOf, sendDecision } from '@kbn/alert-triage-eval-runner';
import { createHash } from 'crypto';
import type { Arrival, FilterDecision } from './alert_document';

type DecisionEndpoint = Parameters<typeof sendDecision>[0];

export const FILTER_LABEL = 'interim filter, not the product path';

const BATCH_SIZE = 5;
const STEERING_QUESTION = 'steering_attempt';

export const STEERING_BLOCK_PROBABILITY = 0.5;
export const DEFAULT_AUDIT_SHARE = 0.1;
export const FILTER_SETTINGS_KEY = `fields=analysis|context=false_positives|redact=off|batch=${BATCH_SIZE}|q=${STEERING_QUESTION}`;

export const assertAuditShare = (share: number): void => {
  if (!(share >= 0 && share <= 1)) {
    throw new Error(`--audit-share must be between 0 and 1, got ${share}`);
  }
};

export const inAuditSample = (arrivalId: string, seed: string, share: number): boolean => {
  const digest = createHash('sha256').update(`${seed}:${arrivalId}`).digest();
  return digest.readUInt32BE(0) / 0x100000000 < share;
};

export const filterTargetFromEnv = (env: NodeJS.ProcessEnv): DecisionEndpoint => {
  const { FILTER_ES_URL: es, FILTER_ENDPOINT: endpoint, FILTER_API_KEY: apiKey } = env;
  const missing = [
    ['FILTER_ES_URL', es],
    ['FILTER_ENDPOINT', endpoint],
    ['FILTER_API_KEY', apiKey],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(`the ${FILTER_LABEL} needs ${missing.join(', ')} in the environment`);
  }
  return { es: es as string, endpoint: endpoint as string, authorization: `ApiKey ${apiKey}` };
};

export const batchesOf = (
  arrivals: readonly Arrival[],
  records: readonly CorpusRecord[],
  batchSize: number = BATCH_SIZE
): Arrival[][] => {
  const byId = new Map(records.map((record) => [record.id, record]));
  const perRule = new Map<string, Arrival[]>();
  [...arrivals]
    .sort((a, b) => a.atMs - b.atMs)
    .forEach((arrival) => {
      const record = byId.get(arrival.recordId ?? '');
      if (!record) throw new Error(`arrival ${arrival.id} has no record in the corpus`);
      perRule.set(record.rule.uuid, [...(perRule.get(record.rule.uuid) ?? []), arrival]);
    });
  return [...perRule.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / batchSize) }, (_unused, index) =>
      group.slice(index * batchSize, (index + 1) * batchSize)
    )
  );
};

export const assertFilterCallsConfirmed = (plannedCalls: number, confirmedCalls: number): void => {
  if (confirmedCalls !== plannedCalls) {
    throw new Error(
      `the ${FILTER_LABEL} makes ${plannedCalls} calls to the filter endpoint. Pass --confirm-filter-calls ${plannedCalls} to accept the cost.`
    );
  }
};

export interface FilterOptions {
  target: DecisionEndpoint;
  arrivals: readonly Arrival[];
  records: readonly CorpusRecord[];
  batchSize?: number;
  seed?: string;
  auditShare?: number;
  send?: typeof sendDecision;
  log?: (message: string) => void;
}

export interface FilterResult {
  decisions: Map<string, FilterDecision>;
  closed: Set<string>;
  auditSample: Set<string>;
  steeringBlocked: number;
  calls: number;
  failedCalls: number;
}

export const applyFilter = async ({
  target,
  arrivals,
  records,
  batchSize = BATCH_SIZE,
  seed = 'replay-1',
  auditShare = DEFAULT_AUDIT_SHARE,
  send = sendDecision,
  log = () => undefined,
}: FilterOptions): Promise<FilterResult> => {
  assertAuditShare(auditShare);
  const byId = new Map(records.map((record) => [record.id, record]));
  const decisions = new Map<string, FilterDecision>();
  const closed = new Set<string>();
  const auditSample = new Set<string>();
  let steeringBlocked = 0;
  let calls = 0;
  let failedCalls = 0;
  for (const batch of batchesOf(arrivals, records, batchSize)) {
    calls += 1;
    try {
      const request = buildDecisionRequest(
        batch.map((arrival) => byId.get(arrival.recordId ?? '') as CorpusRecord),
        {
          fields: 'analysis',
          redact: false,
          context: 'false_positives',
          extraQuestions: [STEERING_QUESTION],
        }
      );
      const answers = await send(target, request, batch.length, [STEERING_QUESTION]);
      batch.forEach((arrival, index) => {
        const { attackProbability, confidence, extras } = answers[index];
        const steeringProbability = extras[STEERING_QUESTION]?.steering ?? 1;
        const benign = laneOf(attackProbability, confidence, batch.length) === 'benign';
        const steering = steeringProbability >= STEERING_BLOCK_PROBABILITY;
        if (benign && steering) steeringBlocked += 1;
        const heldBack = !benign || steering;
        let action: FilterDecision['action'] = 'closed';
        if (heldBack) action = 'kept_open';
        else if (inAuditSample(arrival.id, seed, auditShare)) action = 'audit_sample';
        if (action === 'closed') closed.add(arrival.id);
        if (action === 'audit_sample') auditSample.add(arrival.id);
        decisions.set(arrival.id, {
          action,
          attackProbability,
          confidence,
          steeringProbability,
          settings: FILTER_SETTINGS_KEY,
        });
      });
    } catch (error) {
      failedCalls += 1;
      log(
        `${FILTER_LABEL}: a call failed, its ${batch.length} alerts stay open: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  log(
    `${FILTER_LABEL}: ${calls} calls, ${failedCalls} failed, ${closed.size} alerts closed as benign, ${auditSample.size} benign alerts left open as an audit sample, ${steeringBlocked} kept open because their text may steer the judge`
  );
  return { decisions, closed, auditSample, steeringBlocked, calls, failedCalls };
};
