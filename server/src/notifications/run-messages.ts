import { loadConfig } from '../config/configuration';
import { CheckInfo } from '../database/database.types';
import { NotificationMessage } from './channel-registry';

/**
 * Builds the notification messages for finished job runs (backups and
 * integrity checks). Pure functions, so the wording is testable without a
 * database.
 */

type Meta = { label: string; value: string }[];

function baseUrl(): string {
  return loadConfig().publicBaseUrl.replace(/\/$/, '');
}

function duration(startedAt: Date | null, finishedAt: Date | null): string | null {
  if (!startedAt || !finishedAt) return null;
  const secs = Math.max(
    0,
    Math.round((new Date(finishedAt).getTime() - new Date(startedAt).getTime()) / 1000),
  );
  if (secs < 120) return `${secs}s`;
  const m = Math.floor(secs / 60);
  return m < 120 ? `${m} min ${secs % 60}s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Plain-text rendering: the detail rows, then the error on lines of its own. */
function plainBody(meta: Meta, error: string | null): string {
  const rows = meta.map((m) => `${m.label}: ${m.value}`).join('\n');
  return error ? `${rows}\n\nError:\n${error}` : rows;
}

export interface JobRunMessageInput {
  status: 'success' | 'failed';
  jobName: string;
  /** Agent that ran the backup; null for a run on the server itself. */
  agentName: string | null;
  snapshotId: string | null;
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  attempt?: number;
}

/** Message for a finished backup run. */
export function buildJobRunMessage(run: JobRunMessageInput): NotificationMessage {
  const ok = run.status === 'success';
  const meta: Meta = [
    { label: 'Job', value: run.jobName },
    { label: 'Status', value: ok ? 'Success' : 'Failed' },
    { label: 'Host', value: run.agentName ? `${run.agentName} (agent)` : 'Amber server' },
  ];
  const took = duration(run.startedAt, run.finishedAt);
  if (took) meta.push({ label: 'Duration', value: took });
  if (ok && run.snapshotId) {
    meta.push({ label: 'Snapshot', value: run.snapshotId.slice(0, 8) });
  }
  // A retried backup says how many attempts it took (or were spent in vain).
  if ((run.attempt ?? 1) > 1) meta.push({ label: 'Attempts', value: String(run.attempt) });
  const error = ok ? null : run.error?.trim() || null;
  return {
    status: run.status,
    title: `${ok ? '✅' : '❌'} Backup ${ok ? 'succeeded' : 'failed'}: ${run.jobName}`,
    body: plainBody(meta, error),
    jobName: run.jobName,
    url: `${baseUrl()}/#/jobs`,
    meta,
    error: error ?? undefined,
  };
}

/** Message for a finished integrity check; damage is called out as such. */
export function buildCheckMessage(
  status: 'success' | 'failed',
  jobName: string,
  checkInfo: unknown,
  error: string | null,
  startedAt: Date | null,
  finishedAt: Date | null,
): NotificationMessage {
  const info = (
    typeof checkInfo === 'string' ? JSON.parse(checkInfo) : checkInfo
  ) as CheckInfo | null;
  const ok = status === 'success';
  const damaged = !ok && !!info?.damaged;
  const levelLabel =
    info?.level === 'full'
      ? 'Full (all data read)'
      : info?.level === 'rotating'
        ? `Rotating (data part ${info.part}/${info.parts})`
        : 'Quick (structure only)';
  const meta: Meta = [
    { label: 'Job', value: jobName },
    {
      label: 'Result',
      value: ok ? 'No errors found' : damaged ? 'Repository damaged' : 'Check could not complete',
    },
    { label: 'Level', value: levelLabel },
  ];
  const took = duration(startedAt, finishedAt);
  if (took) meta.push({ label: 'Duration', value: took });
  const title = ok
    ? `✅ Integrity check passed: ${jobName}`
    : damaged
      ? `🚨 Repository damaged: ${jobName}`
      : `❌ Integrity check failed: ${jobName}`;
  return {
    status,
    title,
    body: plainBody(meta, ok ? null : error),
    jobName,
    url: `${baseUrl()}/#/snapshots`,
    meta,
    error: ok ? undefined : (error ?? undefined),
  };
}
