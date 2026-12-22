/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { RUN_TAG_PREFIX, WORKER_READ_FIELDS, buildAlertDocument, runTagOf } from './alert_document';
import type { FilterDecision } from './alert_document';
import { arrivalOf, recordOf } from './test_helpers';

const WRITE_TIME = '2026-12-22T18:00:00.000Z';

const build = (record = recordOf(), arrival = arrivalOf(), runId = 'run-a') =>
  buildAlertDocument({ record, arrival, runId, timestamp: WRITE_TIME });

describe('buildAlertDocument', () => {
  it('stamps the write time, because the sweep reads everything newer than its look-back and a future time would be swept at once', () => {
    const { document } = build(recordOf(), arrivalOf({ atMs: 3 * 60 * 60 * 1000 }));
    expect(document['@timestamp']).toBe(WRITE_TIME);
  });

  it('tags the alert with the run so that clean can find exactly this run', () => {
    const { document } = build(recordOf(), arrivalOf(), 'run-a');
    expect(document['kibana.alert.workflow_tags']).toEqual([`${RUN_TAG_PREFIX}run-a`]);
    expect(runTagOf('run-a')).toBe('e2e-run:run-a');
  });

  it('takes rule, severity and risk from the arrival, so the profile decides how the worker groups the alerts', () => {
    const { document } = build();
    expect(document['kibana.alert.rule.uuid']).toBe('profile-rule');
    expect(document['kibana.alert.severity']).toBe('medium');
    expect(document['kibana.alert.risk_score']).toBe(47);
    expect(document['kibana.alert.rule.name']).toBe('Synthetic key rule');
  });

  it('writes the alert open, because the worker only picks open and acknowledged alerts', () => {
    expect(build().document['kibana.alert.workflow_status']).toBe('open');
  });

  describe('with a filter decision', () => {
    const decision = {
      attackProbability: 0.01,
      confidence: 0.97,
      steeringProbability: 0.02,
      settings: 'settings-a',
    };
    const built = (action: FilterDecision['action']) =>
      buildAlertDocument({
        record: recordOf(),
        arrival: arrivalOf(),
        runId: 'run-a',
        timestamp: WRITE_TIME,
        filter: { ...decision, action },
      }).document;

    it('writes a closed alert closed and tagged, so the sweep skips it and a report can tell why', () => {
      const document = built('closed');
      expect(document['kibana.alert.workflow_status']).toBe('closed');
      expect(document['kibana.alert.workflow_tags']).toEqual([
        'e2e-run:run-a',
        'e2e-filter:benign',
      ]);
    });

    it('writes an audit-sample alert open, because the worker must still judge it, and tags it', () => {
      const document = built('audit_sample');
      expect(document['kibana.alert.workflow_status']).toBe('open');
      expect(document['kibana.alert.workflow_tags']).toEqual([
        'e2e-run:run-a',
        'e2e-filter:audit-sample',
      ]);
    });

    it('leaves a kept-open alert with only the run tag', () => {
      const document = built('kept_open');
      expect(document['kibana.alert.workflow_status']).toBe('open');
      expect(document['kibana.alert.workflow_tags']).toEqual(['e2e-run:run-a']);
    });

    it('stores what the filter saw on every filtered alert, so a closed alert can be audited later', () => {
      const document = built('closed');
      expect(document['e2e.filter.action']).toBe('closed');
      expect(document['e2e.filter.attack_probability']).toBe(0.01);
      expect(document['e2e.filter.confidence']).toBe(0.97);
      expect(document['e2e.filter.steering_probability']).toBe(0.02);
      expect(document['e2e.filter.settings']).toBe('settings-a');
      expect(build().document['e2e.filter.action']).toBeUndefined();
    });
  });

  it('keeps the corpus fields the worker reads', () => {
    const { document } = build();
    expect(document['user.name']).toBe('synthetic-user');
    expect(document['cloud.provider']).toBe('aws');
  });

  it('gives each run its own document id, so two runs of the same arrival never overwrite each other', () => {
    const first = build(recordOf(), arrivalOf(), 'run-a');
    const second = build(recordOf(), arrivalOf(), 'run-b');
    expect(first.id).not.toBe(second.id);
    expect(first.document['kibana.alert.uuid']).toBe(first.id);
  });

  it('reports the worker fields the record lacks and not the ones it has', () => {
    const { absentFields } = build();
    expect(absentFields).toContain('process.parent.command_line');
    expect(absentFields).not.toContain('user.name');
    expect(absentFields).not.toContain('kibana.alert.severity');
    expect(absentFields.every((field) => WORKER_READ_FIELDS.includes(field))).toBe(true);
  });
});
