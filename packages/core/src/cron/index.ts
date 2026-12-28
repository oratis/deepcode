// Cron — scheduled agent tasks. Stores jobs in ~/.deepcode/cron.json and matches
// 5-field cron expressions. The CronCreate/CronList/CronDelete tools CRUD the
// store; a separate `deepcode scheduler run` (CLI) executes due jobs.
// Spec: docs/DEVELOPMENT_PLAN.md §3.15.4 / §0.1 (CronCreate family)
//
// Several schedulers may look at the same time, so none runs a job that it has
// not claimed in the store, and nobody writes the store without its lock.
// Decision: docs/adr/0010-owned-background-work.md

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { stillRuns, thisProcess, withLock, type ProcessId } from '../process-lock.js';
import { replaceFile } from '../sessions/lease.js';
import type { TriggerProfile } from './profile.js';
import {
  describeTrigger,
  isTriggerDue,
  resolveTrigger,
  validateTrigger,
  type TriggerSource,
  type TriggerVerdict,
} from './triggers.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * What an unattended run does when a tool call resolves to `ask`.
 *
 * `deny` (default, and the pre-existing behaviour) refuses that one call and
 * lets the run continue. `abort` stops the whole run instead — the right choice
 * when a half-executed job is worse than no job, since a denied first call
 * otherwise leaves the agent looping against a wall while it burns tokens.
 */
export type UnattendedApprovalPolicy = 'deny' | 'abort';

export interface CronJob {
  id: string;
  /**
   * 5-field cron expression: "min hour day-of-month month day-of-week".
   *
   * Still the source when `trigger` is absent, which is every job written
   * before triggers existed. Kept rather than migrated: a store nobody has to
   * rewrite is a store that cannot be rewritten wrongly.
   */
  schedule: string;
  /**
   * Where this job's events come from. Absent means the `schedule` above.
   */
  trigger?: TriggerSource;
  /** Prompt to run headlessly when the job fires. */
  prompt: string;
  /** Working directory to run in. */
  cwd: string;
  createdAt: string;
  /** The minute of the last run, or for a file trigger the time to compare with. */
  lastRunAt?: string;
  /** When that run ended, and how. `interrupted`: its process went away. */
  lastFinishedAt?: string;
  lastResult?: 'completed' | 'failed' | 'interrupted';
  lastError?: string;
  /** Why it cannot run, as the scheduler has said in its log. */
  problem?: string;
  /** The run that is going on, and whose it is. */
  running?: ProcessId & { token: string; startedAt: string };
  enabled: boolean;
  /**
   * Unattended approval policy for this job. Absent on jobs created before this
   * field existed, which is why every read goes through
   * `resolveUnattendedApproval` instead of touching the field directly.
   */
  onApprovalRequired?: UnattendedApprovalPolicy;
  /**
   * Permission posture for this job, independent of the interactive settings it
   * would otherwise inherit. Absent means "use the ambient settings, clamped" —
   * see `resolveTriggerMode`.
   */
  profile?: TriggerProfile;
}

/** The effective policy for a job, defaulting to the historical `deny`. */
export function resolveUnattendedApproval(
  job: Pick<CronJob, 'onApprovalRequired'>,
): UnattendedApprovalPolicy {
  return job.onApprovalRequired === 'abort' ? 'abort' : 'deny';
}

export interface CronStore {
  jobs: CronJob[];
}

export function cronStorePath(home: string = homedir()): string {
  return join(home, '.deepcode', 'cron.json');
}

export async function loadCronStore(home: string = homedir()): Promise<CronStore> {
  try {
    const raw = await fs.readFile(cronStorePath(home), 'utf8');
    const parsed = JSON.parse(raw) as CronStore;
    // What a newer version put next to the jobs has to survive the next write.
    return { ...parsed, jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: [] };
    throw err;
  }
}

/** To change what is there, use `updateCronStore`: others change it too. */
export async function saveCronStore(store: CronStore, home: string = homedir()): Promise<void> {
  const path = cronStorePath(home);
  await fs.mkdir(dirname(path), { recursive: true });
  // Not in place of a link to where someone keeps their settings.
  const target = await fs.realpath(path).catch(() => path);
  await replaceFile(target, JSON.stringify(store, null, 2) + '\n');
}

/**
 * Read, change and write the store while no other process does. Nothing is
 * written if `change` throws or changes nothing.
 */
export function updateCronStore<T>(
  change: (store: CronStore) => T | Promise<T>,
  home: string = homedir(),
): Promise<T> {
  const work = async (): Promise<T> => {
    const store = await loadCronStore(home);
    const before = JSON.stringify(store);
    const result = await change(store);
    if (JSON.stringify(store) !== before) await saveCronStore(store, home);
    return result;
  };
  return withLock(join(dirname(cronStorePath(home)), 'cron-lock'), work, {
    busy: (holder) => new Error(`Scheduled jobs are locked by process ${holder}; try again`),
  });
}

let cronSeq = 0;
function newCronId(): string {
  return `cron-${Date.now().toString(36)}-${(cronSeq++).toString(36)}`;
}

export async function addCronJob(
  job: {
    schedule: string;
    prompt: string;
    cwd: string;
    onApprovalRequired?: UnattendedApprovalPolicy;
    profile?: TriggerProfile;
  },
  home: string = homedir(),
): Promise<CronJob> {
  const invalid = validateCronExpr(job.schedule);
  if (invalid) throw new Error(invalid);
  const created: CronJob = {
    id: newCronId(),
    schedule: job.schedule.trim(),
    prompt: job.prompt,
    cwd: job.cwd,
    createdAt: new Date().toISOString(),
    enabled: true,
    ...(job.onApprovalRequired ? { onApprovalRequired: job.onApprovalRequired } : {}),
    ...(job.profile ? { profile: job.profile } : {}),
  };
  await updateCronStore((store) => void store.jobs.push(created), home);
  return created;
}

export async function removeCronJob(id: string, home: string = homedir()): Promise<boolean> {
  return updateCronStore((store) => {
    const before = store.jobs.length;
    store.jobs = store.jobs.filter((j) => j.id !== id);
    return store.jobs.length < before;
  }, home);
}

export async function listCronJobs(home: string = homedir()): Promise<CronJob[]> {
  return (await loadCronStore(home)).jobs;
}

// ── Runs ────────────────────────────────────────────────────────────────

/** What a scheduler finds when it wakes up. */
export interface CronTick {
  /** Jobs to claim, one after the other. */
  due: DueJob[];
  /** For its log. */
  notes: string[];
}

/** Look at every job, and settle what a scheduler that is gone has left. */
export function beginCronTick(now: Date, home: string = homedir()): Promise<CronTick> {
  return updateCronStore(async (store) => {
    const notes: string[] = [];
    const ready: CronJob[] = [];
    for (const job of store.jobs) {
      const run = job.running;
      if (run && stillRuns(run)) {
        const [again] = await dueJobsWithTriggers([job], now);
        if (again)
          notes.push(
            `${job.id}: skipped, it still runs since ${run.startedAt} (process ${run.pid})`,
          );
        continue;
      }
      if (run) {
        // Nobody knows how far it got, so nobody but the user may repeat it.
        endRun(job, 'interrupted', now);
        notes.push(`${job.id}: the run of ${run.startedAt} was interrupted and is not repeated`);
      }
      const problem = job.enabled ? jobProblem(job) : null;
      // Once, not every minute until somebody looks.
      if (problem && problem !== job.problem) notes.push(`${job.id}: cannot run, ${problem}`);
      if (problem) job.problem = problem;
      else delete job.problem;
      if (problem) continue;
      // A file trigger compares with `lastRunAt`. Without a first one, the job
      // would stay silent forever while looking configured.
      if (job.enabled && !job.lastRunAt && resolveTrigger(job).kind === 'file') {
        job.lastRunAt = now.toISOString();
        notes.push(`${job.id}: watching from ${job.lastRunAt}`);
        continue;
      }
      ready.push(job);
    }
    return { due: await dueJobsWithTriggers(ready, now), notes };
  }, home);
}

/**
 * Take a due job for this process. Nothing if there is nothing to run any more:
 * another scheduler was faster, or the job was deleted or switched off.
 */
export function claimCronJob(
  id: string,
  now: Date,
  home: string = homedir(),
): Promise<CronJob | undefined> {
  return updateCronStore(async (store) => {
    const job = store.jobs.find((candidate) => candidate.id === id);
    if (!job || job.running) return undefined;
    if ((await dueJobsWithTriggers([job], now)).length === 0) return undefined;
    // Before it starts: a run that is not on record could happen twice.
    job.lastRunAt = now.toISOString();
    job.running = { ...thisProcess(), token: randomUUID(), startedAt: new Date().toISOString() };
    return structuredClone(job);
  }, home);
}

/** Record how the run of a claimed job ended. The job may be gone by now. */
export function finishCronJob(
  claimed: CronJob,
  now: Date,
  error?: string,
  home: string = homedir(),
): Promise<void> {
  return updateCronStore((store) => {
    const job = store.jobs.find(({ id }) => id === claimed.id);
    if (!job?.running || job.running.token !== claimed.running?.token) return;
    endRun(job, error === undefined ? 'completed' : 'failed', now, error);
  }, home);
}

function endRun(
  job: CronJob,
  result: NonNullable<CronJob['lastResult']>,
  now: Date,
  error?: string,
): void {
  delete job.running;
  delete job.lastError;
  job.lastFinishedAt = now.toISOString();
  job.lastResult = result;
  if (error !== undefined) job.lastError = error;
}

/** The last run of a job in a few words, or the one that is going on. */
export function describeLastRun(job: CronJob): string | undefined {
  if (job.running)
    return stillRuns(job.running)
      ? `running since ${job.running.startedAt} (process ${job.running.pid})`
      : `interrupted, started ${job.running.startedAt}`;
  if (!job.lastRunAt || (!job.lastResult && resolveTrigger(job).kind === 'file')) return undefined;
  const result = job.lastResult ? ` ${job.lastResult}` : '';
  return `${job.lastRunAt}${result}${job.lastError ? `: ${job.lastError}` : ''}`;
}

// ── Cron expression matching ────────────────────────────────────────────
// 5 fields: minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-6, 0=Sun).
// Each supports: *  a  a-b  a,b,c  */n  a-b/n

const FIELD_RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

/** Returns an error message if `expr` is not a valid 5-field cron, else null. */
export function validateCronExpr(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return `cron expression must have 5 fields (got ${fields.length}): "${expr}"`;
  }
  for (let i = 0; i < 5; i++) {
    try {
      matchField(fields[i]!, FIELD_RANGES[i]![0], FIELD_RANGES[i]![1], FIELD_RANGES[i]![0]);
    } catch (err) {
      return `invalid cron field "${fields[i]}": ${(err as Error).message}`;
    }
  }
  return null;
}

/** Whether a single field matches `value` within [min,max]. Throws on bad syntax. */
function matchField(field: string, min: number, max: number, value: number): boolean {
  return field.split(',').some((part) => {
    let step = 1;
    let range = part;
    const slash = part.indexOf('/');
    if (slash !== -1) {
      step = Number(part.slice(slash + 1));
      range = part.slice(0, slash);
      if (!Number.isInteger(step) || step <= 0) throw new Error(`bad step "${part}"`);
    }
    let lo = min;
    let hi = max;
    if (range !== '*') {
      const dash = range.indexOf('-');
      if (dash !== -1) {
        lo = Number(range.slice(0, dash));
        hi = Number(range.slice(dash + 1));
      } else {
        lo = hi = Number(range);
      }
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new Error(`out of range [${min}-${max}]`);
      }
    }
    if (value < lo || value > hi) return false;
    return (value - lo) % step === 0;
  });
}

/** Is `date` a firing time for `schedule`? (minute granularity.) */
export function isCronDue(schedule: string, date: Date): boolean {
  const fields = schedule.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const values = [
    date.getMinutes(),
    date.getHours(),
    date.getDate(),
    date.getMonth() + 1,
    date.getDay(),
  ];
  try {
    for (let i = 0; i < 5; i++) {
      if (!matchField(fields[i]!, FIELD_RANGES[i]![0], FIELD_RANGES[i]![1], values[i]!)) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

/** Why a job never runs, or nothing if it can. */
export function jobProblem(job: CronJob): string | null {
  const source = resolveTrigger(job);
  return (
    validateTrigger(source) ?? (source.kind === 'cron' ? validateCronExpr(source.schedule) : null)
  );
}

/** When a job runs, in a few words. */
export function describeSchedule(job: CronJob): string {
  return jobProblem(job) ? 'never' : describeTrigger(resolveTrigger(job));
}

export interface DueJob {
  job: CronJob;
  verdict: TriggerVerdict;
}

/**
 * Every enabled job whose trigger has fired, whatever kind it is.
 *
 * Async because a calendar has to be read and a watched file has to be stat'd.
 * Diagnostics ride along on the verdict so the scheduler can log "this
 * calendar has an RRULE I cannot express" next to the job it belongs to,
 * instead of on nobody's behalf.
 */
export async function dueJobsWithTriggers(jobs: CronJob[], now: Date): Promise<DueJob[]> {
  const out: DueJob[] = [];
  for (const job of jobs) {
    if (!job.enabled || jobProblem(job)) continue;
    const verdict = await isTriggerDue(
      resolveTrigger(job),
      {
        now,
        cwd: job.cwd,
        lastRunAt: job.lastRunAt,
        lastFinishedAt: job.lastFinishedAt,
        createdAt: job.createdAt,
      },
      isCronDue,
    );
    if (verdict.due) out.push({ job, verdict });
  }
  return out;
}

export {
  resolveTrigger,
  type TriggerContext,
  type TriggerSource,
  type TriggerVerdict,
} from './triggers.js';

export {
  matchingEvents,
  occursAt,
  parseIcs,
  type IcsCalendar,
  type IcsEvent,
  type IcsRecurrence,
} from './ics.js';

export {
  describeClamp,
  resolveTriggerMode,
  tightenPermissions,
  tightenSandbox,
  type ResolvedTriggerMode,
  type TriggerProfile,
} from './profile.js';
