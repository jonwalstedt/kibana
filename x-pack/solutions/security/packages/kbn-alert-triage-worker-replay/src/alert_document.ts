/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ALERT_ANALYSIS_FIELDS } from '@kbn/workflows/managed';
import type { CorpusRecord } from '@kbn/alert-triage-testbed';
import type { drawArrivals } from '@kbn/alert-triage-eval-runner';

export type Arrival = ReturnType<typeof drawArrivals>[number];

export const RUN_TAG_PREFIX = 'e2e-run:';

export const FILTER_CLOSED_TAG = 'e2e-filter:benign';
export const FILTER_AUDIT_TAG = 'e2e-filter:audit-sample';

export type FilterAction = 'closed' | 'audit_sample' | 'kept_open';

export interface FilterDecision {
  action: FilterAction;
  attackProbability: number;
  confidence: number;
  steeringProbability: number;
  settings: string;
}

const FILTER_TAGS: Partial<Record<FilterAction, string>> = {
  closed: FILTER_CLOSED_TAG,
  audit_sample: FILTER_AUDIT_TAG,
};

export const runTagOf = (runId: string): string => `${RUN_TAG_PREFIX}${runId}`;

export const assertRunId = (runId: string): void => {
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(runId)) {
    throw new Error(
      `run id "${runId}" must be 3 to 64 lowercase letters, digits or dashes and start with a letter or digit`
    );
  }
};

export const WORKER_READ_FIELDS: readonly string[] = [
  ...new Set([...ALERT_ANALYSIS_FIELDS, 'host.id', 'host.name', 'user.name', 'process.executable']),
];

export interface BuildAlertOptions {
  record: CorpusRecord;
  arrival: Arrival;
  runId: string;
  timestamp: string;
  spaceId?: string;
  filter?: FilterDecision;
}

export interface BuiltAlert {
  id: string;
  document: Record<string, unknown>;
  absentFields: string[];
}

export const buildAlertDocument = ({
  record,
  arrival,
  runId,
  timestamp,
  spaceId = 'default',
  filter,
}: BuildAlertOptions): BuiltAlert => {
  const id = `${runId}-${arrival.id}`;
  const document: Record<string, unknown> = {
    ...record.alert,
    '@timestamp': timestamp,
    'kibana.space_ids': [spaceId],
    'kibana.alert.uuid': id,
    'kibana.alert.rule.uuid': arrival.ruleId,
    'kibana.alert.rule.name': record.rule.name,
    'kibana.alert.workflow_status': filter?.action === 'closed' ? 'closed' : 'open',
    'kibana.alert.workflow_tags': [
      runTagOf(runId),
      ...(filter ? [FILTER_TAGS[filter.action]] : []),
    ].filter(Boolean),
    'kibana.alert.severity': arrival.severity,
    'kibana.alert.risk_score': arrival.riskScore,
  };
  if (filter) {
    document['e2e.filter.action'] = filter.action;
    document['e2e.filter.attack_probability'] = filter.attackProbability;
    document['e2e.filter.confidence'] = filter.confidence;
    document['e2e.filter.steering_probability'] = filter.steeringProbability;
    document['e2e.filter.settings'] = filter.settings;
  }
  const absentFields = WORKER_READ_FIELDS.filter((field) => !(field in document));
  return { id, document, absentFields };
};
