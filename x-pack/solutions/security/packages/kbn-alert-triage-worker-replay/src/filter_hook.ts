/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { CorpusRecord } from '@kbn/alert-triage-testbed';
import { buildDecisionRequest, laneOf, sendDecision } from '@kbn/alert-triage-eval-runner';
import type { Arrival } from './alert_document';

type DecisionEndpoint = Parameters<typeof sendDecision>[0];

export const FILTER_LABEL = 'interim filter, not the product path';

const BATCH_SIZE = 5;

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
  send?: typeof sendDecision;
  log?: (message: string) => void;
}

export interface FilterResult {
  closed: Set<string>;
  calls: number;
  failedCalls: number;
}

export const applyFilter = async ({
  target,
  arrivals,
  records,
  batchSize = BATCH_SIZE,
  send = sendDecision,
  log = () => undefined,
}: FilterOptions): Promise<FilterResult> => {
  const byId = new Map(records.map((record) => [record.id, record]));
  const closed = new Set<string>();
  let calls = 0;
  let failedCalls = 0;
  for (const batch of batchesOf(arrivals, records, batchSize)) {
    calls += 1;
    try {
      const request = buildDecisionRequest(
        batch.map((arrival) => byId.get(arrival.recordId ?? '') as CorpusRecord),
        { fields: 'analysis', redact: false, context: 'false_positives' }
      );
      const answers = await send(target, request, batch.length);
      batch.forEach((arrival, index) => {
        const { attackProbability, confidence } = answers[index];
        if (laneOf(attackProbability, confidence, batch.length) === 'benign') {
          closed.add(arrival.id);
        }
      });
    } catch (error) {
      failedCalls += 1;
      log(
        `${FILTER_LABEL}: a call failed, its ${batch.length} alerts stay open: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  log(
    `${FILTER_LABEL}: ${calls} calls, ${failedCalls} failed, ${closed.size} alerts closed as benign`
  );
  return { closed, calls, failedCalls };
};
