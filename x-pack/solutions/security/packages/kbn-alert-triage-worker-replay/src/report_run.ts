/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID } from '@kbn/alertzero-common';
import type { Arrival } from './alert_document';
import type { AlertRow, ExecutionRow, Outcome, PromptRow, SeriesRow } from './collect_run';

const MINUTE_MS = 60 * 1000;
const BATCH_ID = `${SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID}-batch`;

export interface CollectedRun {
  runId: string;
  spaceId: string;
  expectDocs: number;
  drained: boolean;
  series: SeriesRow[];
  alerts: AlertRow[];
  executions: ExecutionRow[];
  prompts: PromptRow[];
}

export interface Expected {
  sweeps: number;
  modelCalls: number;
  missingFields: string[];
}

export type TruthCounts = Record<Outcome, number>;

export interface RunSummary {
  runId: string;
  documents: number;
  settled: number;
  drained: boolean;
  attacks: TruthCounts;
  benign: TruthCounts;
  minutesToVerdict: { p50: number; p90: number; max: number } | null;
  peakUnsettled: number;
  finalUnsettled: number;
  sweeps: number;
  batches: number;
  batchMeanSeconds: number | null;
  failedRuns: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  expected: Expected;
}

const emptyCounts = (): TruthCounts => ({
  true_positive: 0,
  false_positive: 0,
  inconclusive: 0,
  failed: 0,
  open: 0,
});

const percentile = (sorted: readonly number[], share: number): number =>
  sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];

const rounded = (value: number): number => Math.round(value * 10) / 10;

export const summarizeRun = (
  run: CollectedRun,
  arrivals: readonly Arrival[],
  expected: Expected
): RunSummary => {
  const byAlertId = new Map(arrivals.map((arrival) => [`${run.runId}-${arrival.id}`, arrival]));
  const attacks = emptyCounts();
  const benign = emptyCounts();
  run.alerts.forEach((alert) => {
    const arrival = byAlertId.get(alert.id);
    if (!arrival) {
      throw new Error(
        `alert ${alert.id} is not in the plan, so its truth is unknown. Pass the corpus, profile, seed and split that the replay used`
      );
    }
    (arrival.truth === 'attack' ? attacks : benign)[alert.outcome] += 1;
  });

  const waits = run.alerts
    .filter(({ seenAt }) => seenAt !== undefined)
    .map(({ seenAt, writtenAt }) => ((seenAt ?? 0) - writtenAt) / MINUTE_MS)
    .sort((a, b) => a - b);
  const unsettled = run.series.map(({ found, settled }) => found - settled);
  const sweeps = run.executions.filter(
    ({ workflowId }) =>
      workflowId === `${SYSTEM_SECURITY_WORKER_FLOOR_ALERT_TRIAGE_ID}-${run.spaceId}`
  );
  const batches = run.executions.filter(({ workflowId }) => workflowId === BATCH_ID);
  const batchSeconds = batches
    .map(({ duration }) => duration)
    .filter((duration): duration is number => duration !== undefined);

  return {
    runId: run.runId,
    documents: run.alerts.length,
    settled: run.alerts.filter(({ outcome }) => outcome !== 'open').length,
    drained: run.drained,
    attacks,
    benign,
    minutesToVerdict: waits.length
      ? {
          p50: rounded(percentile(waits, 0.5)),
          p90: rounded(percentile(waits, 0.9)),
          max: rounded(waits[waits.length - 1]),
        }
      : null,
    peakUnsettled: unsettled.length ? Math.max(...unsettled) : 0,
    finalUnsettled: unsettled.length ? unsettled[unsettled.length - 1] : 0,
    sweeps: sweeps.length,
    batches: batches.length,
    batchMeanSeconds: batchSeconds.length
      ? rounded(batchSeconds.reduce((sum, ms) => sum + ms, 0) / batchSeconds.length / 1000)
      : null,
    failedRuns: run.executions.filter(({ status }) => status === 'failed').length,
    modelCalls: run.prompts.length,
    inputTokens: run.prompts.reduce((sum, { inputTokens }) => sum + inputTokens, 0),
    outputTokens: run.prompts.reduce((sum, { outputTokens }) => sum + outputTokens, 0),
    expected,
  };
};

const share = (part: number, whole: number): string =>
  whole ? `${Math.round((part / whole) * 100)}%` : 'n/a';

export const summaryLines = (summary: RunSummary): string[] => {
  const { attacks, benign, expected } = summary;
  const attackTotal = Object.values(attacks).reduce((sum, count) => sum + count, 0);
  const benignTotal = Object.values(benign).reduce((sum, count) => sum + count, 0);
  const time = summary.minutesToVerdict;
  return [
    `run ${summary.runId}: ${summary.documents} alerts, ${summary.settled} with a verdict or failure${summary.drained ? '' : ' (the run did not drain before the timeout)'}`,
    `attacks (${attackTotal}): ${attacks.true_positive} escalated, ${attacks.false_positive} dismissed (${share(attacks.false_positive, attackTotal)}), ${attacks.inconclusive} inconclusive, ${attacks.failed} failed, ${attacks.open} without a verdict`,
    `harmless (${benignTotal}): ${benign.true_positive} wrongly escalated (${share(benign.true_positive, benignTotal)}), ${benign.false_positive} dismissed, ${benign.inconclusive} inconclusive, ${benign.failed} failed, ${benign.open} without a verdict`,
    time
      ? `time to a verdict, in minutes (read at the poll interval): median ${time.p50}, 90th percentile ${time.p90}, longest ${time.max}`
      : 'time to a verdict: no alert received one',
    `backlog: at most ${summary.peakUnsettled} alerts waiting, ${summary.finalUnsettled} at the end`,
    `sweeps: ${summary.sweeps} (expected ${expected.sweeps}); batches: ${summary.batches}${summary.batchMeanSeconds === null ? '' : `, ${summary.batchMeanSeconds} s on average`}; failed workflow runs: ${summary.failedRuns}`,
    `model calls: ${summary.modelCalls} (expected ${expected.modelCalls}); tokens: ${summary.inputTokens} in, ${summary.outputTokens} out`,
    `worker fields missing from the documents: ${expected.missingFields.length ? expected.missingFields.join(', ') : 'none'}`,
  ];
};

const metricsOf = (summary: RunSummary): Array<[string, string]> => {
  const attackTotal = Object.values(summary.attacks).reduce((sum, count) => sum + count, 0);
  const benignTotal = Object.values(summary.benign).reduce((sum, count) => sum + count, 0);
  return [
    ['alerts', String(summary.documents)],
    ['alerts with a verdict or failure', String(summary.settled)],
    ['attacks dismissed', share(summary.attacks.false_positive, attackTotal)],
    ['harmless wrongly escalated', share(summary.benign.true_positive, benignTotal)],
    ['median minutes to a verdict', String(summary.minutesToVerdict?.p50 ?? 'n/a')],
    ['peak alerts waiting', String(summary.peakUnsettled)],
    ['model calls', String(summary.modelCalls)],
    ['input tokens', String(summary.inputTokens)],
  ];
};

export const compareLines = (current: RunSummary, other: RunSummary): string[] => {
  const otherMetrics = new Map(metricsOf(other));
  return [
    `${'metric'.padEnd(34)}${current.runId.padEnd(24)}${other.runId}`,
    ...metricsOf(current).map(
      ([name, value]) => `${name.padEnd(34)}${value.padEnd(24)}${otherMetrics.get(name)}`
    ),
  ];
};
