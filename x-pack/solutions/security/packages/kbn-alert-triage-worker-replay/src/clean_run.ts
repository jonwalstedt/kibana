/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { assertRunId, runTagOf } from './alert_document';
import { alertsAliasOf } from './write_alerts';
import type { Stack } from './write_alerts';

const TAGS_FIELD = 'kibana.alert.workflow_tags';
const CONVERSATION_TAG_PREFIX = 'az:triage_investigation:';
const CONVERSATION_API_VERSION = '2023-10-31';
const MAX_CONVERSATIONS = 10_000;

export interface CleanOptions {
  stack: Stack;
  runId: string;
  confirm: boolean;
  spaceId?: string;
  log?: (message: string) => void;
}

export interface CleanResult {
  alerts: number;
  conversations: number;
  deleted: boolean;
}

interface SearchResponse {
  hits: { total: { value: number } };
  aggregations: { conversations: { buckets: Array<{ key: string }> } };
}

const isNotFound = (error: unknown): boolean =>
  error instanceof Error && /failed with 404:/.test(error.message);

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const cleanRun = async ({
  stack,
  runId,
  confirm,
  spaceId = 'default',
  log = () => undefined,
}: CleanOptions): Promise<CleanResult> => {
  assertRunId(runId);
  const alias = alertsAliasOf(spaceId);
  const runQuery = { term: { [TAGS_FIELD]: runTagOf(runId) } };
  const found = (await stack.es('POST', `/${alias}/_search`, {
    size: 0,
    track_total_hits: true,
    query: runQuery,
    aggs: {
      conversations: {
        terms: {
          field: TAGS_FIELD,
          include: `${CONVERSATION_TAG_PREFIX}.*`,
          size: MAX_CONVERSATIONS,
        },
      },
    },
  })) as unknown as SearchResponse;
  const conversations = found.aggregations.conversations.buckets.map(({ key }) =>
    key.slice(CONVERSATION_TAG_PREFIX.length)
  );
  const alerts = found.hits.total.value;
  log(`run ${runId}: ${alerts} alerts and ${conversations.length} investigation conversations`);
  if (!confirm) return { alerts, conversations: conversations.length, deleted: false };

  const failed: string[] = [];
  for (const id of conversations) {
    try {
      await stack.kibana(
        'DELETE',
        `/api/agent_builder/conversations/${encodeURIComponent(id)}`,
        undefined,
        { 'elastic-api-version': CONVERSATION_API_VERSION }
      );
    } catch (error) {
      if (!isNotFound(error)) failed.push(`${id}: ${messageOf(error)}`);
    }
  }
  if (failed.length) {
    throw new Error(
      `${failed.length} conversations could not be deleted, so the alerts were kept (their tags are the only link to the conversations): ${failed.join('; ')}`
    );
  }

  const response = await stack.es('POST', `/${alias}/_delete_by_query?refresh=true`, {
    query: runQuery,
  });
  const failures = (response.failures ?? []) as unknown[];
  if (failures.length) throw new Error(`the alert delete reported ${failures.length} failures`);
  log(`deleted ${String(response.deleted)} alerts and ${conversations.length} conversations`);
  return { alerts, conversations: conversations.length, deleted: true };
};
