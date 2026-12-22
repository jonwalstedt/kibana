/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { connectStack } from '@kbn/alert-triage-testbed';

type Stack = ReturnType<typeof connectStack>;

export type KibanaCall = (
  method: string,
  path: string,
  body?: unknown,
  version?: string
) => Promise<Record<string, unknown>>;

export const internalKibana =
  (stack: Stack): KibanaCall =>
  (method, path, body, version) =>
    stack.kibana(method, path, body, {
      'x-elastic-internal-origin': 'kibana',
      ...(version ? { 'elastic-api-version': version } : {}),
    });

export const statusOf = (error: unknown): number | undefined => {
  const match = /failed with (\d{3}):/.exec(error instanceof Error ? error.message : '');
  return match ? Number(match[1]) : undefined;
};
