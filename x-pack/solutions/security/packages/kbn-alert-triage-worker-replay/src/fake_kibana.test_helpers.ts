/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ALERTZERO_ENABLED_SETTING_ID,
  SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
} from '@kbn/alertzero-common';
import type { KibanaCall } from './kibana_client';
import { ACCOUNT_NAME, ROLE_NAME } from './setup_stack';

interface FakeAccount {
  id: string;
  name: string;
  enabled: boolean;
  assumable: boolean;
}

export interface FakeKibanaOptions {
  role?: boolean;
  settingEnabled?: boolean;
  accounts?: FakeAccount[];
  worker?: { enabled: boolean; serviceAccountId?: string; settingsRevision: number | null };
  conflictOnCreate?: boolean;
  patchSticks?: boolean;
}

export interface Call {
  method: string;
  path: string;
  body?: unknown;
}

const failure = (method: string, path: string, status: number): Error =>
  new Error(`${method} ${path} failed with ${status}: fake`);

export const accountOf = (overrides: Partial<FakeAccount> = {}): FakeAccount => ({
  id: `kibana/${ACCOUNT_NAME}`,
  name: ACCOUNT_NAME,
  enabled: true,
  assumable: true,
  ...overrides,
});

export const fakeKibana = (options: FakeKibanaOptions = {}) => {
  const state = {
    settingEnabled: options.settingEnabled ?? false,
    accounts: [...(options.accounts ?? [])],
    worker: options.worker ?? { enabled: false, settingsRevision: null },
  };
  const calls: Call[] = [];
  const writes = (): Call[] => calls.filter(({ method }) => method !== 'GET');

  const kibana: KibanaCall = async (method, rawPath, body) => {
    const path = rawPath.split('?')[0];
    calls.push({ method, path, body });
    const route = `${method} ${path}`;
    if (route === `GET /api/security/role/${ROLE_NAME}`) {
      if (options.role === false) throw failure(method, path, 404);
      return { metadata: { _reserved: true } };
    }
    if (route === 'GET /internal/kibana/settings') {
      return {
        settings: state.settingEnabled
          ? { [ALERTZERO_ENABLED_SETTING_ID]: { userValue: true } }
          : {},
      };
    }
    if (route === 'POST /internal/kibana/settings') {
      state.settingEnabled = true;
      return {};
    }
    if (route === 'GET /internal/security/service_account') {
      return { serviceAccounts: state.accounts };
    }
    if (route === 'POST /internal/security/service_account') {
      state.accounts.push(accountOf());
      if (options.conflictOnCreate) throw failure(method, path, 409);
      return {};
    }
    if (route === 'GET /internal/alertzero/workers') {
      if (!state.settingEnabled) throw failure(method, path, 404);
      return {
        workers: [
          {
            id: SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
            enabled: state.worker.enabled,
            settingsRevision: state.worker.settingsRevision,
            settings: { serviceAccountId: state.worker.serviceAccountId },
          },
        ],
      };
    }
    if (
      route === `PATCH /internal/alertzero/workers/${SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID}`
    ) {
      const patch = body as {
        enabled?: boolean;
        settings?: { serviceAccountId?: string };
      };
      const accountId = state.worker.serviceAccountId ?? patch.settings?.serviceAccountId;
      if (!accountId) throw failure(method, path, 400);
      if (options.patchSticks !== false) {
        state.worker = {
          enabled: patch.enabled ?? state.worker.enabled,
          serviceAccountId: accountId,
          settingsRevision: (state.worker.settingsRevision ?? 0) + 2,
        };
      }
      return {};
    }
    throw failure(method, path, 404);
  };

  return { kibana, calls, writes, state };
};
