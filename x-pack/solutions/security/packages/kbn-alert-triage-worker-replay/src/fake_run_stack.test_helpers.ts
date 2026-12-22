/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { connectStack } from '@kbn/alert-triage-testbed';

type Stack = ReturnType<typeof connectStack>;

interface FakeAlert {
  id: string;
  timestamp: string;
  tags: string[];
}

export interface FakeRunStackOptions {
  snapshots: FakeAlert[][];
  executions?: Array<Record<string, unknown>>;
  prompts?: Array<Record<string, unknown>>;
}

export const fakeRunStack = ({ snapshots, executions = [], prompts = [] }: FakeRunStackOptions) => {
  const searches: Array<{ index: string; body: unknown }> = [];
  let alertSearches = 0;

  const stack: Stack = {
    bulk: async () => ({}),
    kibana: async () => ({}),
    es: async (_method, path, body) => {
      searches.push({ index: path, body });
      if (path.includes('.workflows-executions'))
        return { hits: { hits: executions.map((_source) => ({ _source })) } };
      if (path.includes('.workflows-step-executions'))
        return { hits: { hits: prompts.map((_source) => ({ _source })) } };
      const alerts = snapshots[Math.min(alertSearches, snapshots.length - 1)];
      alertSearches += 1;
      return {
        hits: {
          total: { value: alerts.length },
          hits: alerts.map(({ id, timestamp, tags }) => ({
            _id: id,
            _source: { '@timestamp': timestamp, 'kibana.alert.workflow_tags': tags },
          })),
        },
      };
    },
  };

  return { stack, searches, alertSearches: () => alertSearches };
};

export const alertOf = (id: string, minutesAfterStart: number, tags: string[] = []): FakeAlert => ({
  id,
  timestamp: new Date(
    Date.parse('2026-12-22T18:00:00.000Z') + minutesAfterStart * 60_000
  ).toISOString(),
  tags: ['e2e-run:run-a', ...tags],
});
