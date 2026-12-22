/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ALERTZERO_ENABLED_SETTING_ID } from '@kbn/alertzero-common';
import { accountOf, fakeKibana } from './fake_kibana.test_helpers';
import { ACCOUNT_NAME, ROLE_NAME, applySetup, readSetupState, stepsOf } from './setup_stack';

const quiet = (): void => undefined;

describe('setup', () => {
  it('prepares a fresh stack in an order the routes accept: setting, account, then worker', async () => {
    const fake = fakeKibana();
    await applySetup(fake.kibana, quiet);
    const writes = fake.writes().map(({ method, path }) => `${method} ${path}`);
    expect(writes).toEqual([
      'POST /internal/kibana/settings',
      'POST /internal/security/service_account',
      'PATCH /internal/alertzero/workers/system-security-floor-alert-triage',
    ]);
  });

  it('creates the account with the built-in role, as the onboarding page does', async () => {
    const fake = fakeKibana();
    await applySetup(fake.kibana, quiet);
    const create = fake.writes().find(({ path }) => path.endsWith('service_account'));
    expect(create?.body).toMatchObject({ name: ACCOUNT_NAME, roles: [ROLE_NAME] });
  });

  it('switches the setting on by its upstream id', async () => {
    const fake = fakeKibana();
    await applySetup(fake.kibana, quiet);
    const change = fake.writes()[0];
    expect(change.body).toEqual({ changes: { [ALERTZERO_ENABLED_SETTING_ID]: true } });
  });

  it('sends the settings revision and the account when it enables a worker that was never installed', async () => {
    const fake = fakeKibana();
    await applySetup(fake.kibana, quiet);
    const patch = fake.writes().find(({ method }) => method === 'PATCH');
    expect(patch?.body).toEqual({
      enabled: true,
      settingsRevision: null,
      settings: { serviceAccountId: `kibana/${ACCOUNT_NAME}` },
    });
  });

  it('changes nothing when it is run again', async () => {
    const fake = fakeKibana();
    await applySetup(fake.kibana, quiet);
    const before = fake.writes().length;
    await applySetup(fake.kibana, quiet);
    expect(fake.writes()).toHaveLength(before);
  });

  it('uses an account that already exists instead of creating a second one', async () => {
    const fake = fakeKibana({ settingEnabled: true, accounts: [accountOf()] });
    await applySetup(fake.kibana, quiet);
    expect(
      fake
        .writes()
        .some(({ method, path }) => method === 'POST' && path.endsWith('service_account'))
    ).toBe(false);
    expect(fake.state.worker.serviceAccountId).toBe(`kibana/${ACCOUNT_NAME}`);
  });

  it('keeps the account a worker is already bound to and creates none', async () => {
    const fake = fakeKibana({
      settingEnabled: true,
      worker: { enabled: false, serviceAccountId: 'kibana/other', settingsRevision: 4 },
    });
    await applySetup(fake.kibana, quiet);
    expect(fake.writes().map(({ method }) => method)).toEqual(['PATCH']);
    expect(fake.writes()[0].body).toEqual({ enabled: true });
    expect(fake.state.worker.serviceAccountId).toBe('kibana/other');
  });

  it('carries on when another process created the account first', async () => {
    const fake = fakeKibana({ conflictOnCreate: true });
    await applySetup(fake.kibana, quiet);
    expect(fake.state.worker.enabled).toBe(true);
  });

  it('stops before any write when the built-in role is missing, naming the role', async () => {
    const fake = fakeKibana({ role: false });
    await expect(applySetup(fake.kibana, quiet)).rejects.toThrow(ROLE_NAME);
    expect(fake.writes()).toHaveLength(0);
  });

  it('refuses an account that exists but cannot be assumed', async () => {
    const fake = fakeKibana({ accounts: [accountOf({ assumable: false })] });
    await expect(applySetup(fake.kibana, quiet)).rejects.toThrow('cannot be used');
    expect(fake.writes()).toHaveLength(0);
  });

  it('fails when the stack accepts the change but the read-back shows it did not hold', async () => {
    const fake = fakeKibana({ patchSticks: false });
    await expect(applySetup(fake.kibana, quiet)).rejects.toThrow('enable_worker');
  });

  it('describes what it would change without writing anything', async () => {
    const fake = fakeKibana();
    const steps = stepsOf(await readSetupState(fake.kibana));
    expect(steps).toEqual(['enable_setting', 'create_account', 'enable_worker']);
    expect(fake.writes()).toHaveLength(0);
  });
});
