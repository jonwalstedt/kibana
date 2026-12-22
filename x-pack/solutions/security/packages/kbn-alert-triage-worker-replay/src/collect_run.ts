/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { connectStack } from '@kbn/alert-triage-testbed';
import { runTagOf } from './alert_document';

type Stack = ReturnType<typeof connectStack>;

const TAGS_FIELD = 'kibana.alert.workflow_tags';
const TIMESTAMP_FIELD = '@timestamp';
const MAX_ALERTS = 10_000;
const EXECUTIONS_INDEX = '.workflows-executions';
const STEPS_INDEX = '.workflows-step-executions';
export const WORKFLOW_PREFIX = 'system-security-floor-alert-';

export type Outcome = 'true_positive' | 'false_positive' | 'inconclusive' | 'failed' | 'open';

const VERDICT_TAGS: Record<string, Outcome> = {
  'az:true_positive': 'true_positive',
  'az:false_positive': 'false_positive',
  'az:inconclusive': 'inconclusive',
};
const FAILED_TAG = 'az:triage_failed';
const CLAIM_TAG = 'az:triage_pending';

export interface AlertRow {
  id: string;
  writtenAt: number;
  outcome: Outcome;
  claimed: boolean;
  seenAt?: number;
}

export interface SeriesRow {
  at: number;
  elapsedMs: number;
  found: number;
  claimed: number;
  settled: number;
  outcomes: Record<Outcome, number>;
}

export interface ExecutionRow {
  workflowId: string;
  status?: string;
  startedAt: number;
  finishedAt?: number;
  duration?: number;
  triggeredBy?: string;
}

export interface PromptRow {
  startedAt: number;
  inputTokens: number;
  outputTokens: number;
}

export interface CollectOptions {
  stack: Stack;
  runId: string;
  expectDocs: number;
  spaceId?: string;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface Collected {
  series: SeriesRow[];
  alerts: AlertRow[];
  drained: boolean;
}

interface Hit {
  _id: string;
  _source: Record<string, unknown>;
}

interface SearchResponse {
  hits: { total: { value: number }; hits: Hit[] };
}

const valueAt = (source: Record<string, unknown>, field: string): unknown => {
  if (field in source) return source[field];
  return field
    .split('.')
    .reduce<unknown>(
      (node, key) =>
        typeof node === 'object' && node !== null
          ? (node as Record<string, unknown>)[key]
          : undefined,
      source
    );
};

export const outcomeOf = (tags: readonly string[]): Outcome => {
  const verdict = tags.map((tag) => VERDICT_TAGS[tag]).find(Boolean);
  if (verdict) return verdict;
  return tags.includes(FAILED_TAG) ? 'failed' : 'open';
};

const emptyOutcomes = (): Record<Outcome, number> => ({
  true_positive: 0,
  false_positive: 0,
  inconclusive: 0,
  failed: 0,
  open: 0,
});

const readAlerts = async (stack: Stack, alias: string, runId: string): Promise<Hit[]> => {
  const response = (await stack.es('POST', `/${alias}/_search`, {
    size: MAX_ALERTS,
    track_total_hits: true,
    query: { term: { [TAGS_FIELD]: runTagOf(runId) } },
    _source: [TIMESTAMP_FIELD, TAGS_FIELD],
  })) as unknown as SearchResponse;
  if (response.hits.total.value > MAX_ALERTS) {
    throw new Error(
      `the run has ${response.hits.total.value} alerts, more than the ${MAX_ALERTS} collect can read in one search`
    );
  }
  return response.hits.hits;
};

export const collectRun = async ({
  stack,
  runId,
  expectDocs,
  spaceId = 'default',
  pollMs = 15_000,
  timeoutMs = 3 * 60 * 60 * 1000,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => undefined,
}: CollectOptions): Promise<Collected> => {
  const alias = `.alerts-security.alerts-${spaceId}`;
  const start = now();
  const seen = new Map<string, AlertRow>();
  const series: SeriesRow[] = [];

  for (;;) {
    const at = now();
    const outcomes = emptyOutcomes();
    let claimed = 0;
    for (const hit of await readAlerts(stack, alias, runId)) {
      const tags = (valueAt(hit._source, TAGS_FIELD) as string[] | undefined) ?? [];
      const outcome = outcomeOf(tags);
      const before = seen.get(hit._id);
      const row: AlertRow = {
        id: hit._id,
        writtenAt: Date.parse(String(valueAt(hit._source, TIMESTAMP_FIELD))),
        outcome,
        claimed: tags.includes(CLAIM_TAG),
        seenAt: outcome === 'open' ? undefined : (before?.seenAt ?? at),
      };
      seen.set(hit._id, row);
      outcomes[outcome] += 1;
      if (row.claimed) claimed += 1;
    }
    const settled = seen.size - outcomes.open;
    series.push({ at, elapsedMs: at - start, found: seen.size, claimed, settled, outcomes });
    log(`${seen.size} found, ${settled} settled, ${claimed} claimed`);
    const drained = settled >= expectDocs;
    if (drained || at - start >= timeoutMs) {
      return { series, alerts: [...seen.values()], drained };
    }
    await sleep(pollMs);
  }
};

interface ExecutionHit {
  _source: Record<string, unknown>;
}

const toMs = (value: unknown): number | undefined =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : undefined;

export const collectExecutions = async (
  stack: Stack,
  sinceMs: number
): Promise<{ executions: ExecutionRow[]; prompts: PromptRow[] }> => {
  const since = new Date(sinceMs).toISOString();
  const filter = [
    { prefix: { workflowId: WORKFLOW_PREFIX } },
    { range: { startedAt: { gte: since } } },
  ];
  const executions = (await stack.es('POST', `/${EXECUTIONS_INDEX}/_search`, {
    size: MAX_ALERTS,
    query: { bool: { filter } },
    _source: ['workflowId', 'status', 'startedAt', 'finishedAt', 'duration', 'triggeredBy'],
  })) as unknown as { hits: { hits: ExecutionHit[] } };
  const steps = (await stack.es('POST', `/${STEPS_INDEX}/_search`, {
    size: MAX_ALERTS,
    query: { bool: { filter: [...filter, { term: { stepType: 'ai.prompt' } }] } },
    _source: ['startedAt', 'usage'],
  })) as unknown as { hits: { hits: ExecutionHit[] } };

  return {
    executions: executions.hits.hits.map(({ _source }) => ({
      workflowId: String(_source.workflowId),
      status: _source.status as string | undefined,
      startedAt: toMs(_source.startedAt) ?? 0,
      finishedAt: toMs(_source.finishedAt),
      duration: _source.duration as number | undefined,
      triggeredBy: _source.triggeredBy as string | undefined,
    })),
    prompts: steps.hits.hits.map(({ _source }) => {
      const usage = (_source.usage ?? {}) as { inputTokens?: number; outputTokens?: number };
      return {
        startedAt: toMs(_source.startedAt) ?? 0,
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
      };
    }),
  };
};
