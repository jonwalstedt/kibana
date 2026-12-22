/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { CorpusRecord, connectStack } from '@kbn/alert-triage-testbed';
import { assertRunId, buildAlertDocument } from './alert_document';
import type { Arrival, FilterDecision } from './alert_document';

export type Stack = ReturnType<typeof connectStack>;

export const alertsAliasOf = (spaceId: string): string => `.alerts-security.alerts-${spaceId}`;

const DEFAULT_TICK_MS = 5000;
const DEFAULT_CHUNK = 500;
const LOG_EVERY_MS = 60_000;

export interface Tick {
  dueMs: number;
  arrivals: Arrival[];
}

export const scheduleOf = (
  arrivals: readonly Arrival[],
  speed: number,
  tickMs: number = DEFAULT_TICK_MS
): Tick[] => {
  const ticks = new Map<number, Arrival[]>();
  [...arrivals]
    .sort((a, b) => a.atMs - b.atMs)
    .forEach((arrival) => {
      const dueMs = Math.floor(arrival.atMs / speed / tickMs) * tickMs;
      ticks.set(dueMs, [...(ticks.get(dueMs) ?? []), arrival]);
    });
  return [...ticks.entries()].map(([dueMs, due]) => ({ dueMs, arrivals: due }));
};

export const assertCallsConfirmed = (expectedCalls: number, confirmedCalls: number): void => {
  if (!(confirmedCalls >= expectedCalls)) {
    throw new Error(
      `the worker is expected to make ${expectedCalls} model calls for these alerts (a failed batch is retried up to twice, so the real count can be higher). Pass --confirm-calls ${expectedCalls} or more to accept the cost.`
    );
  }
};

export interface ReplayOptions {
  stack: Stack;
  arrivals: readonly Arrival[];
  records: readonly CorpusRecord[];
  runId: string;
  speed: number;
  confirmDocs: number;
  filtered?: ReadonlyMap<string, FilterDecision>;
  spaceId?: string;
  tickMs?: number;
  chunk?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

interface BulkItem {
  index?: { error?: { reason?: string } };
}

const firstBulkError = (response: Record<string, unknown>): string | undefined => {
  if (response.errors !== true) return undefined;
  const items = (response.items ?? []) as BulkItem[];
  return items.find((item) => item.index?.error)?.index?.error?.reason ?? 'unknown error';
};

export const replayRun = async ({
  stack,
  arrivals,
  records,
  runId,
  speed,
  confirmDocs,
  filtered = new Map<string, FilterDecision>(),
  spaceId = 'default',
  tickMs = DEFAULT_TICK_MS,
  chunk = DEFAULT_CHUNK,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => undefined,
}: ReplayOptions): Promise<number> => {
  assertRunId(runId);
  if (!(speed > 0)) throw new Error('--speed must be above 0');
  if (confirmDocs !== arrivals.length) {
    throw new Error(
      `--confirm-docs is ${confirmDocs} but the plan writes ${arrivals.length} documents, so nothing was written`
    );
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  const index = alertsAliasOf(spaceId);
  const start = now();
  let written = 0;
  let lastLog = start;

  for (const tick of scheduleOf(arrivals, speed, tickMs)) {
    const wait = start + tick.dueMs - now();
    if (wait > 0) await sleep(wait);
    const timestamp = new Date(now()).toISOString();
    const lines = tick.arrivals.flatMap((arrival) => {
      const record = byId.get(arrival.recordId ?? '');
      if (!record) throw new Error(`arrival ${arrival.id} has no record in the corpus`);
      const { id, document } = buildAlertDocument({
        record,
        arrival,
        runId,
        timestamp,
        spaceId,
        filter: filtered.get(arrival.id),
      });
      return [JSON.stringify({ index: { _index: index, _id: id } }), JSON.stringify(document)];
    });
    for (let from = 0; from < lines.length; from += chunk * 2) {
      const slice = lines.slice(from, from + chunk * 2);
      const error = firstBulkError(await stack.bulk(slice));
      if (error) {
        throw new Error(`the bulk write failed after ${written} documents: ${error}`);
      }
      written += slice.length / 2;
    }
    if (now() - lastLog >= LOG_EVERY_MS) {
      log(`written ${written} of ${arrivals.length}`);
      lastLog = now();
    }
  }
  log(`written ${written} of ${arrivals.length}`);
  return written;
};
