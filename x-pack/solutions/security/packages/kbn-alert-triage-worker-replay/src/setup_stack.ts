/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ALERTZERO_ENABLED_SETTING_ID,
  ALERTZERO_WORKERS_URL,
  API_VERSIONS,
  SECURITY_ROLE_API_VERSION,
  SECURITY_SERVICE_ACCOUNT_URL,
  SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID,
  WORKER_SERVICE_ACCOUNT_NAMES,
  buildSecurityRoleUrl,
  getWorkerRoleName,
} from '@kbn/alertzero-common';
import { statusOf } from './kibana_client';
import type { KibanaCall } from './kibana_client';

const SETTINGS_URL = '/internal/kibana/settings';
const WORKER_URL = `${ALERTZERO_WORKERS_URL}/${SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID}`;
const ACCOUNT_PAGE_SIZE = 100;

const accountNameOf = (): string => {
  const name = WORKER_SERVICE_ACCOUNT_NAMES[SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID];
  if (!name) throw new Error('the alert triage worker has no service account name upstream');
  return name;
};

export const ACCOUNT_NAME = accountNameOf();
export const ROLE_NAME = getWorkerRoleName(ACCOUNT_NAME, { isServerless: false });

export type SetupStep = 'enable_setting' | 'create_account' | 'enable_worker';

export const STEP_TEXT: Record<SetupStep, string> = {
  enable_setting: `switch on the advanced setting ${ALERTZERO_ENABLED_SETTING_ID}`,
  create_account: `create the service account ${ACCOUNT_NAME} with the built-in role ${ROLE_NAME}`,
  enable_worker: 'enable the alert triage worker with its service account',
};

interface Account {
  id: string;
  name: string;
  enabled: boolean;
  assumable: boolean;
}

interface WorkerState {
  enabled: boolean;
  serviceAccountId?: string;
  settingsRevision: number | null;
}

export interface SetupState {
  settingEnabled: boolean;
  account?: Account;
  worker?: WorkerState;
}

interface SettingsResponse {
  settings?: Record<string, { userValue?: unknown }>;
}

interface AccountsPage {
  serviceAccounts: Account[];
  nextPage?: string;
}

interface WorkersResponse {
  workers: Array<{
    id: string;
    enabled: boolean;
    settingsRevision: number | null;
    settings?: { serviceAccountId?: string };
  }>;
}

interface RoleResponse {
  metadata?: { _reserved?: unknown };
}

const as = <T>(response: Record<string, unknown>): T => response as T;

const assertRoleExists = async (kibana: KibanaCall): Promise<void> => {
  const missing = new Error(
    `the built-in role ${ROLE_NAME} was not found, so this Elasticsearch has no AlertZero worker roles and the worker cannot run here`
  );
  try {
    const role = as<RoleResponse>(
      await kibana('GET', buildSecurityRoleUrl(ROLE_NAME), undefined, SECURITY_ROLE_API_VERSION)
    );
    if (role.metadata?._reserved !== true) throw missing;
  } catch (error) {
    throw statusOf(error) === 404 ? missing : error;
  }
};

const listAccounts = async (kibana: KibanaCall): Promise<Account[]> => {
  const accounts: Account[] = [];
  let after: string | undefined;
  do {
    const query = `limit=${ACCOUNT_PAGE_SIZE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const page = as<AccountsPage>(await kibana('GET', `${SECURITY_SERVICE_ACCOUNT_URL}?${query}`));
    accounts.push(...page.serviceAccounts);
    after = page.nextPage;
  } while (after);
  return accounts;
};

const readWorker = async (kibana: KibanaCall): Promise<WorkerState | undefined> => {
  const { workers } = as<WorkersResponse>(
    await kibana('GET', ALERTZERO_WORKERS_URL, undefined, API_VERSIONS.internal.v1)
  );
  const worker = workers.find(({ id }) => id === SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID);
  return worker
    ? {
        enabled: worker.enabled,
        serviceAccountId: worker.settings?.serviceAccountId,
        settingsRevision: worker.settingsRevision,
      }
    : undefined;
};

export const readSetupState = async (kibana: KibanaCall): Promise<SetupState> => {
  await assertRoleExists(kibana);
  const { settings } = as<SettingsResponse>(await kibana('GET', SETTINGS_URL));
  const settingEnabled = settings?.[ALERTZERO_ENABLED_SETTING_ID]?.userValue === true;
  const account = (await listAccounts(kibana)).find(({ name }) => name === ACCOUNT_NAME);
  if (account && !(account.enabled && account.assumable)) {
    throw new Error(
      `the service account ${account.id} exists but cannot be used (disabled or not assumable)`
    );
  }
  return { settingEnabled, account, worker: settingEnabled ? await readWorker(kibana) : undefined };
};

export const stepsOf = ({ settingEnabled, account, worker }: SetupState): SetupStep[] => {
  const steps: SetupStep[] = [];
  if (!settingEnabled) steps.push('enable_setting');
  if (!account && !worker?.serviceAccountId) steps.push('create_account');
  if (!worker?.enabled || !worker.serviceAccountId) steps.push('enable_worker');
  return steps;
};

const createAccount = async (kibana: KibanaCall): Promise<void> => {
  try {
    await kibana('POST', SECURITY_SERVICE_ACCOUNT_URL, {
      name: ACCOUNT_NAME,
      description: `Service account for the alert triage worker (built-in role ${ROLE_NAME})`,
      roles: [ROLE_NAME],
    });
  } catch (error) {
    if (statusOf(error) !== 409) throw error;
  }
};

const enableWorker = async (kibana: KibanaCall, state: SetupState): Promise<void> => {
  const { worker, account } = state;
  const body = worker?.serviceAccountId
    ? { enabled: true }
    : {
        enabled: true,
        settingsRevision: worker?.settingsRevision ?? null,
        settings: { serviceAccountId: account?.id },
      };
  await kibana('PATCH', WORKER_URL, body, API_VERSIONS.internal.v1);
};

export const applySetup = async (
  kibana: KibanaCall,
  log: (message: string) => void
): Promise<SetupState> => {
  let state = await readSetupState(kibana);
  if (stepsOf(state).includes('enable_setting')) {
    log(STEP_TEXT.enable_setting);
    await kibana('POST', SETTINGS_URL, { changes: { [ALERTZERO_ENABLED_SETTING_ID]: true } });
    state = await readSetupState(kibana);
  }
  if (stepsOf(state).includes('create_account')) {
    log(STEP_TEXT.create_account);
    await createAccount(kibana);
    state = await readSetupState(kibana);
  }
  if (stepsOf(state).includes('enable_worker')) {
    log(STEP_TEXT.enable_worker);
    await enableWorker(kibana, state);
    state = await readSetupState(kibana);
  }
  const remaining = stepsOf(state);
  if (remaining.length) {
    throw new Error(`setup did not hold after the read-back, still open: ${remaining.join(', ')}`);
  }
  return state;
};
