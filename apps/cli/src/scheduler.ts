// `deepcode scheduler run` + `deepcode cron <install|uninstall|list|status>`
// Spec: docs/DEVELOPMENT_PLAN.md §3.15 / §0.1
//
// The scheduler is fired once a minute by a launchd LaunchAgent (macOS). On each
// tick it loads ~/.deepcode/cron.json, finds jobs due *this minute*, and runs
// each one headlessly in its own project dir, appending output to a per-job log.
//
// `cron install` writes the LaunchAgent plist (pointing at THIS node + cli entry,
// so it survives `nvm`/path quirks) and best-effort `launchctl load`s it.

import {
  beginCronTick,
  claimCronJob,
  describeLastRun,
  describeSchedule,
  finishCronJob,
  installPlist,
  jobProblem,
  launchdPlistPath,
  listCronJobs,
  describeClamp,
  loadSettings,
  resolveTriggerMode,
  resolveUnattendedApproval,
  tightenSandbox,
  uninstallPlist,
  visibleLine,
  type CronJob,
} from '@deepcode/core';
import { execFile } from 'node:child_process';
import { createWriteStream, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Writable } from 'node:stream';
import { runHeadless } from './headless.js';

const execFileAsync = promisify(execFile);

export interface SchedulerDeps {
  /** "Now" — injectable for tests. Defaults to wall-clock. */
  now?: Date;
  /** Override HOME (tests). */
  home?: string;
  /** Where status/log lines go. Defaults to process.stdout. */
  output?: Writable;
  /** Run a single due job. Injectable for tests; default runs it headlessly. */
  runJob?: (job: CronJob) => Promise<void>;
}

/**
 * Run every job due at `now`, one after the other. Returns those that ran to
 * the end. Another scheduler may be doing the same: each job goes to whoever
 * claims it first, and never to both.
 */
export async function runSchedulerRun(deps: SchedulerDeps = {}): Promise<{ ran: string[] }> {
  const now = deps.now ?? new Date();
  const home = deps.home ?? homedir();
  const out = deps.output ?? process.stdout;
  const run = deps.runJob ?? ((job: CronJob) => defaultRunJob(job, home));
  const log = (line: string): void => void out.write(`[scheduler] ${line}\n`);
  const started = Date.now();
  const ran: string[] = [];

  const { due, notes } = await beginCronTick(now, home);
  notes.forEach(log);
  if (due.length > 0) log(`${now.toISOString()} — ${due.length} job(s) due`);

  for (const { job: seen, verdict } of due) {
    // Say what the calendar could not express, next to the job it belongs to.
    for (const note of verdict.diagnostics ?? []) log(`${seen.id}: ${note}`);
    try {
      const job = await claimCronJob(seen.id, now, home);
      if (!job) {
        log(`${seen.id}: skipped, another scheduler has run it or it was changed`);
        continue;
      }
      const failure = await run(job).then(
        () => undefined,
        (error: Error) => error.message,
      );
      if (failure === undefined) {
        ran.push(job.id);
        log(`ran ${job.id}${verdict.reason ? ` — ${verdict.reason}` : ''}`);
      } else log(`job ${job.id} failed: ${failure}`);
      await finishCronJob(job, new Date(now.getTime() + Date.now() - started), failure, home);
    } catch (error) {
      log(`job ${seen.id}: ${(error as Error).message}`);
    }
  }
  return { ran };
}

/** Why a headless run stopped, by exit code. See the header of headless.ts. */
const STOPPED: Record<number, string> = {
  3: 'the request to the model failed',
  4: 'it used up its steps or its token budget',
  5: 'it was aborted',
  6: 'a tool call required approval and onApprovalRequired=abort',
};

/** Default execution: run the prompt headlessly in the job's cwd, logging to a file. */
async function defaultRunJob(job: CronJob, home: string): Promise<void> {
  const logPath = join(home, '.deepcode', 'cron-logs', `${job.id}.log`);
  await fs.mkdir(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: 'a' });
  try {
    const onApprovalRequired = resolveUnattendedApproval(job);
    // Resolve the posture here rather than letting headless inherit it, so the
    // job log states what it ran as instead of leaving it implied.
    const { merged } = await loadSettings({ cwd: job.cwd, home });
    const resolvedMode = resolveTriggerMode(
      job.profile,
      merged.permissions?.defaultMode ?? 'default',
    );
    const sandbox = tightenSandbox(merged.sandbox?.mode, job.profile?.sandbox);

    log.write(`\n===== ${new Date().toISOString()} =====\n`);
    log.write(`[job] mode=${resolvedMode.mode} onApprovalRequired=${onApprovalRequired}\n`);
    const clamp = describeClamp(resolvedMode);
    if (clamp) log.write(`[job] ${clamp}\n`);

    const code = await runHeadless({
      output: log,
      errOutput: log,
      cwd: job.cwd,
      home,
      prompt: job.prompt,
      outputFormat: 'text',
      onApprovalRequired,
      mode: resolvedMode.mode,
      modeResolvedByCaller: true,
      ...(sandbox ? { sandbox } : {}),
      ...(job.profile?.permissions ? { permissionsOverride: job.profile.permissions } : {}),
    });
    // A failure, so that neither the log nor the job list reads like a clean run.
    if (code !== 0) throw new Error(`stopped: ${STOPPED[code] ?? `exit code ${code}`}`);
  } finally {
    log.end();
  }
}

// ── `deepcode cron <subcommand>` ────────────────────────────────────────

export interface CronCliDeps {
  home?: string;
  output?: Writable;
  errOutput?: Writable;
  /** Skip the `launchctl load/unload` side effect (tests). */
  skipLaunchctl?: boolean;
  /** The argv used to launch this process — [execPath, scriptPath, ...]. */
  argv?: string[];
}

export async function runCronCommand(sub: string[], deps: CronCliDeps = {}): Promise<number> {
  const home = deps.home ?? homedir();
  const out = deps.output ?? process.stdout;
  const err = deps.errOutput ?? process.stderr;
  const cmd = sub[0];

  switch (cmd) {
    case 'install':
      return cronInstall(home, out, err, deps);
    case 'uninstall':
      return cronUninstall(home, out, deps);
    case 'list':
      return cronList(home, out);
    case 'status':
      return cronStatus(home, out);
    default:
      out.write(cronHelp());
      return cmd ? 2 : 0;
  }
}

async function cronInstall(
  home: string,
  out: Writable,
  err: Writable,
  deps: CronCliDeps,
): Promise<number> {
  const argv = deps.argv ?? process.argv;
  const node = argv[0] ?? process.execPath;
  const script = argv[1] ?? '';
  if (!script) {
    err.write('cron install: could not determine the deepcode entry script.\n');
    return 1;
  }
  // Embed the absolute node + cli.js so the agent runs even outside a login shell.
  const programArgs = [node, script, 'scheduler', 'run'];
  const path = await installPlist({ home, binPath: node, programArgs, intervalSec: 60 });
  out.write(`Wrote LaunchAgent: ${path}\n`);

  if (!deps.skipLaunchctl && process.platform === 'darwin') {
    try {
      // Reload: unload first (ignore failure), then load -w to enable at login.
      await execFileAsync('launchctl', ['unload', path]).catch(() => undefined);
      await execFileAsync('launchctl', ['load', '-w', path]);
      out.write('Loaded into launchd (fires every 60s).\n');
    } catch (e) {
      out.write(`Wrote plist but launchctl load failed: ${(e as Error).message}\n`);
      out.write(`Load it manually: launchctl load -w "${path}"\n`);
    }
  } else if (process.platform !== 'darwin') {
    out.write('Note: automatic scheduling is macOS-only. On Linux, add a cron entry:\n');
    out.write(`  * * * * * "${node}" "${script}" scheduler run\n`);
  }
  return 0;
}

async function cronUninstall(home: string, out: Writable, deps: CronCliDeps): Promise<number> {
  const path = launchdPlistPath(home);
  if (!deps.skipLaunchctl && process.platform === 'darwin') {
    await execFileAsync('launchctl', ['unload', path]).catch(() => undefined);
  }
  const removed = await uninstallPlist(home);
  out.write(removed ? `Removed LaunchAgent: ${path}\n` : 'No LaunchAgent was installed.\n');
  return 0;
}

async function cronList(home: string, out: Writable): Promise<number> {
  const jobs = await listCronJobs(home);
  if (jobs.length === 0) {
    out.write('No scheduled jobs. Create one with the CronCreate tool in a session.\n');
    return 0;
  }
  for (const j of jobs) {
    out.write(
      `${j.id}  [${visibleLine(describeSchedule(j))}]${j.enabled ? '' : ' (disabled)'}  ${j.cwd}\n` +
        (jobProblem(j) ? `    ⚠ cannot run: ${jobProblem(j)}\n` : '') +
        `    ${j.prompt.slice(0, 100)}\n` +
        (describeLastRun(j) ? `    last run: ${describeLastRun(j)}\n` : ''),
    );
  }
  return 0;
}

async function cronStatus(home: string, out: Writable): Promise<number> {
  const path = launchdPlistPath(home);
  const installed = await fs
    .access(path)
    .then(() => true)
    .catch(() => false);
  const jobs = await listCronJobs(home);
  out.write(
    `Scheduler: ${installed ? `installed (${path})` : 'NOT installed — run `deepcode cron install`'}\n`,
  );
  out.write(`Jobs: ${jobs.length} (${jobs.filter((j) => j.enabled).length} enabled)\n`);
  for (const job of jobs.filter(({ running, lastResult }) => running ?? lastResult === 'failed'))
    out.write(`  ${job.id}: ${describeLastRun(job)}\n`);
  for (const job of jobs.filter((job) => job.enabled && jobProblem(job)))
    out.write(`  ${job.id}: cannot run, ${jobProblem(job)}\n`);
  return 0;
}

function cronHelp(): string {
  return [
    'Usage: deepcode cron <command>',
    '',
    '  install     Install the launchd scheduler (fires every 60s)',
    '  uninstall   Remove the launchd scheduler',
    '  list        List scheduled jobs',
    '  status      Show scheduler + job status',
    '',
    'Create/delete jobs from inside a session with the CronCreate / CronDelete tools.',
    '',
  ].join('\n');
}
