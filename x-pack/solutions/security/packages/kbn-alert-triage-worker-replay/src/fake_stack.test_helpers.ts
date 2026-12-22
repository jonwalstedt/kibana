/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Stack } from './write_alerts';

const TAGS_FIELD = 'kibana.alert.workflow_tags';
const CONVERSATION_PREFIX = 'az:triage_investigation:';

export interface FakeStackOptions {
  failBulk?: number;
  conversationErrors?: Record<string, number>;
}

type Doc = Record<string, unknown>;

interface TermBody {
  query?: { term?: Record<string, string> };
}

const tagsOf = (doc: Doc): string[] => (doc[TAGS_FIELD] as string[] | undefined) ?? [];

const matching = (docs: Map<string, Doc>, body: TermBody): Array<[string, Doc]> => {
  const tag = body.query?.term?.[TAGS_FIELD];
  return [...docs.entries()].filter(([, doc]) => tag !== undefined && tagsOf(doc).includes(tag));
};

export const fakeStack = (options: FakeStackOptions = {}) => {
  const docs = new Map<string, Doc>();
  const calls: string[] = [];
  const bulks: Array<{ ids: string[]; timestamps: unknown[]; index: string }> = [];

  const stack: Stack = {
    bulk: async (lines) => {
      calls.push('bulk');
      if (options.failBulk === bulks.length + 1) {
        bulks.push({ ids: [], timestamps: [], index: '' });
        return { errors: true, items: [{ index: { error: { reason: 'disk is full' } } }] };
      }
      const entry = { ids: [] as string[], timestamps: [] as unknown[], index: '' };
      for (let i = 0; i < lines.length; i += 2) {
        const action = JSON.parse(lines[i]) as { index: { _index: string; _id: string } };
        const doc = JSON.parse(lines[i + 1]) as Doc;
        docs.set(action.index._id, doc);
        entry.ids.push(action.index._id);
        entry.timestamps.push(doc['@timestamp']);
        entry.index = action.index._index;
      }
      bulks.push(entry);
      return { errors: false, items: [] };
    },
    es: async (_method, path, body) => {
      const request = (body ?? {}) as TermBody;
      if (path.endsWith('/_search')) {
        const found = matching(docs, request);
        const keys = new Set(
          found.flatMap(([, doc]) =>
            tagsOf(doc).filter((tag) => tag.startsWith(CONVERSATION_PREFIX))
          )
        );
        return {
          hits: { total: { value: found.length } },
          aggregations: { conversations: { buckets: [...keys].map((key) => ({ key })) } },
        };
      }
      calls.push('delete-by-query');
      const found = matching(docs, request);
      found.forEach(([id]) => docs.delete(id));
      return { deleted: found.length, failures: [] };
    },
    kibana: async (method, path) => {
      calls.push(`${method} ${path}`);
      const id = decodeURIComponent(path.split('/').pop() ?? '');
      const status = options.conversationErrors?.[id];
      if (status) throw new Error(`${method} ${path} failed with ${status}: fake`);
      return {};
    },
  };

  const seed = (id: string, tags: string[]): void => {
    docs.set(id, { [TAGS_FIELD]: tags });
  };

  return { stack, docs, calls, bulks, seed };
};

export const fakeClock = (start = Date.parse('2026-12-22T18:00:00.000Z')) => {
  const clock = { time: start };
  return {
    start,
    clock,
    now: (): number => clock.time,
    sleep: async (ms: number): Promise<void> => {
      clock.time += ms;
    },
  };
};
