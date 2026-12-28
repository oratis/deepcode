import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addCronJob,
  beginCronTick,
  claimCronJob,
  cronStorePath,
  describeLastRun,
  describeSchedule,
  dueJobsWithTriggers,
  finishCronJob,
  isCronDue,
  listCronJobs,
  loadCronStore,
  removeCronJob,
  resolveUnattendedApproval,
  saveCronStore,
  updateCronStore,
  validateCronExpr,
  type CronJob,
} from './index.js';

describe('validateCronExpr', () => {
  it('accepts valid 5-field expressions', () => {
    expect(validateCronExpr('* * * * *')).toBeNull();
    expect(validateCronExpr('0 9 * * 1-5')).toBeNull();
    expect(validateCronExpr('*/15 0-6 1,15 */2 *')).toBeNull();
    expect(validateCronExpr('30 8 1 1 0')).toBeNull();
  });

  it('rejects wrong field count', () => {
    expect(validateCronExpr('* * * *')).toMatch(/5 fields/);
    expect(validateCronExpr('* * * * * *')).toMatch(/5 fields/);
    expect(validateCronExpr('')).toMatch(/5 fields/);
  });

  it('rejects out-of-range values', () => {
    expect(validateCronExpr('60 * * * *')).toMatch(/invalid cron field/); // minute max 59
    expect(validateCronExpr('* 24 * * *')).toMatch(/invalid cron field/); // hour max 23
    expect(validateCronExpr('* * 0 * *')).toMatch(/invalid cron field/); // dom min 1
    expect(validateCronExpr('* * * 13 *')).toMatch(/invalid cron field/); // month max 12
    expect(validateCronExpr('* * * * 7')).toMatch(/invalid cron field/); // dow max 6
  });

  it('rejects malformed steps and ranges', () => {
    expect(validateCronExpr('*/0 * * * *')).toMatch(/invalid cron field/);
    expect(validateCronExpr('5-2 * * * *')).toMatch(/invalid cron field/); // lo>hi
    expect(validateCronExpr('a * * * *')).toMatch(/invalid cron field/);
  });
});

describe('isCronDue', () => {
  // 2026-03-09 is a Monday (getDay()===1). 09:30 local.
  const monday0930 = new Date(2026, 2, 9, 9, 30, 0);

  it('matches wildcard', () => {
    expect(isCronDue('* * * * *', monday0930)).toBe(true);
  });

  it('matches exact minute+hour', () => {
    expect(isCronDue('30 9 * * *', monday0930)).toBe(true);
    expect(isCronDue('31 9 * * *', monday0930)).toBe(false);
    expect(isCronDue('30 10 * * *', monday0930)).toBe(false);
  });

  it('matches weekday ranges', () => {
    expect(isCronDue('30 9 * * 1-5', monday0930)).toBe(true); // Mon in 1-5
    expect(isCronDue('30 9 * * 6', monday0930)).toBe(false); // not Sat
    expect(isCronDue('30 9 * * 0', monday0930)).toBe(false); // not Sun
  });

  it('matches step values', () => {
    // minute 30 is divisible by 15 → */15 matches; 0,15,30,45
    expect(isCronDue('*/15 * * * *', monday0930)).toBe(true);
    expect(isCronDue('*/20 * * * *', new Date(2026, 2, 9, 9, 40, 0))).toBe(true);
    expect(isCronDue('*/20 * * * *', monday0930)).toBe(false); // 30 % 20 !== 0
  });

  it('matches comma lists', () => {
    expect(isCronDue('0,30 9 * * *', monday0930)).toBe(true);
    expect(isCronDue('0,15,45 9 * * *', monday0930)).toBe(false);
  });

  it('matches day-of-month + month', () => {
    expect(isCronDue('30 9 9 3 *', monday0930)).toBe(true); // 9th March
    expect(isCronDue('30 9 10 3 *', monday0930)).toBe(false);
    expect(isCronDue('30 9 9 4 *', monday0930)).toBe(false);
  });

  it('returns false on malformed schedule rather than throwing', () => {
    expect(isCronDue('not a cron', monday0930)).toBe(false);
    expect(isCronDue('* * * *', monday0930)).toBe(false);
  });
});

describe('dueJobsWithTriggers', () => {
  const monday0930 = new Date(2026, 2, 9, 9, 30, 0);
  it('returns only enabled + due jobs', async () => {
    const jobs = [
      { id: 'a', schedule: '30 9 * * *', prompt: '', cwd: '/', createdAt: '', enabled: true },
      { id: 'b', schedule: '0 9 * * *', prompt: '', cwd: '/', createdAt: '', enabled: true },
      { id: 'c', schedule: '30 9 * * *', prompt: '', cwd: '/', createdAt: '', enabled: false },
    ];
    expect((await dueJobsWithTriggers(jobs, monday0930)).map(({ job }) => job.id)).toEqual(['a']);
  });
});

describe('cron store CRUD', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-cron-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('cronStorePath is under ~/.deepcode', () => {
    expect(cronStorePath(home)).toBe(join(home, '.deepcode', 'cron.json'));
  });

  it('loads empty store when file is absent', async () => {
    expect(await loadCronStore(home)).toEqual({ jobs: [] });
  });

  it('adds, lists, and removes jobs', async () => {
    const job = await addCronJob(
      { schedule: '0 9 * * 1-5', prompt: 'standup', cwd: '/proj' },
      home,
    );
    expect(job.id).toMatch(/^cron-/);
    expect(job.enabled).toBe(true);
    expect(job.createdAt).not.toBe('');

    const list = await listCronJobs(home);
    expect(list).toHaveLength(1);
    expect(list[0]!.prompt).toBe('standup');

    expect(await removeCronJob(job.id, home)).toBe(true);
    expect(await listCronJobs(home)).toHaveLength(0);
    // second removal is a no-op
    expect(await removeCronJob(job.id, home)).toBe(false);
  });

  it('generates unique ids for rapid adds', async () => {
    const a = await addCronJob({ schedule: '* * * * *', prompt: 'a', cwd: '/' }, home);
    const b = await addCronJob({ schedule: '* * * * *', prompt: 'b', cwd: '/' }, home);
    expect(a.id).not.toBe(b.id);
    expect(await listCronJobs(home)).toHaveLength(2);
  });

  it('rejects invalid schedules', async () => {
    await expect(addCronJob({ schedule: 'bad', prompt: 'x', cwd: '/' }, home)).rejects.toThrow(
      /5 fields/,
    );
  });
});

describe('the store with several writers', () => {
  let home: string;
  const job = { schedule: '* * * * *', prompt: 'x', cwd: '/' };
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-cron-shared-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('loses none of their changes', async () => {
    const [first] = await Promise.all(Array.from({ length: 8 }, () => addCronJob(job, home)));
    await Promise.all([removeCronJob(first!.id, home), addCronJob(job, home)]);
    const ids = (await listCronJobs(home)).map(({ id }) => id);
    expect(new Set(ids).size).toBe(8);
    expect(ids).not.toContain(first!.id);
  });

  it('keeps what it does not know, and a file it cannot read', async () => {
    const path = cronStorePath(home);
    await mkdir(join(home, '.deepcode'));
    await writeFile(path, JSON.stringify({ version: 9, jobs: [{ id: 'a', colour: 'red' }] }));
    await addCronJob(job, home);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      version: 9,
      jobs: [{ id: 'a', colour: 'red' }, job],
    });
    await writeFile(path, '{"jobs": [');
    await expect(addCronJob(job, home)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('{"jobs": [');
  });

  it('writes through a link, and only if something changed', async () => {
    const real = join(home, 'dotfiles.json');
    await mkdir(join(home, '.deepcode'));
    await writeFile(real, '{"jobs":[]}');
    await symlink(real, cronStorePath(home));
    await updateCronStore(() => undefined, home);
    expect(await readFile(real, 'utf8')).toBe('{"jobs":[]}');
    await addCronJob(job, home);
    expect((await lstat(cronStorePath(home))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, 'utf8')).jobs).toHaveLength(1);
  });
});

describe('a job someone wrote by hand', () => {
  it('that cannot run is named, and holds up no other', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dc-cron-'));
    const now = new Date(2026, 2, 9, 9, 30);
    const job = { prompt: 'p', cwd: home, enabled: true, createdAt: '2026-03-01T00:00:00Z' };
    const jobs = [
      { ...job, id: 'no-paths', trigger: { kind: 'file' } },
      { ...job, id: 'not-a-kind', trigger: 'file' },
      { ...job, id: 'no-time' },
      { ...job, id: 'bad-time', schedule: '99 9 * * *' },
      { ...job, id: 'off', trigger: { kind: 'file' }, enabled: false },
      { ...job, id: 'good', schedule: '30 9 * * *' },
    ];
    await saveCronStore({ jobs: jobs as never }, home);
    const { due, notes } = await beginCronTick(now, home);
    expect(due.map(({ job }) => job.id)).toEqual(['good']);
    expect(notes).toEqual([
      'no-paths: cannot run, file trigger needs at least one path',
      'not-a-kind: cannot run, unknown kind of trigger, not "cron", "ics" or "file"',
      'no-time: cannot run, cron trigger needs a schedule',
      expect.stringMatching(/^bad-time: cannot run, invalid cron field "99"/),
    ]);
    // Not every minute, and again if it is something else.
    expect((await beginCronTick(now, home)).notes).toEqual([]);
    await updateCronStore(({ jobs }) => void (jobs[2]!.schedule = '9'), home);
    expect((await beginCronTick(now, home)).notes).toEqual([
      expect.stringMatching(/^no-time: cannot run, cron expression must have 5 fields/),
    ]);
    await updateCronStore(({ jobs }) => void (jobs[2]!.schedule = '30 9 * * *'), home);
    expect((await beginCronTick(now, home)).due.map(({ job }) => job.id)).toContain('no-time');
    expect((await listCronJobs(home))[2]).not.toHaveProperty('problem');
    await updateCronStore(({ jobs }) => void (jobs[2]!.schedule = '9'), home);
    expect((await listCronJobs(home)).map(describeSchedule)).toEqual([
      ...['never', 'never', 'never', 'never', 'never'],
      '30 9 * * *',
    ]);
    await rm(home, { recursive: true, force: true });
  });
});

describe('claiming a job', () => {
  let home: string;
  let id: string;
  const now = new Date(2026, 2, 9, 9, 30, 10);
  const stored = async (): Promise<CronJob> => (await listCronJobs(home))[0]!;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-cron-claim-'));
    id = (await addCronJob({ schedule: '30 9 * * *', prompt: 'x', cwd: '/' }, home)).id;
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('succeeds once, however many try', async () => {
    const claims = await Promise.all([1, 2, 3, 4, 5].map(() => claimCronJob(id, now, home)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const [claimed] = claims.filter(Boolean);
    // On record before anything runs, so that a crash cannot repeat it.
    expect(await stored()).toEqual(claimed);
    expect(claimed).toMatchObject({
      lastRunAt: now.toISOString(),
      running: { pid: process.pid, token: expect.any(String) },
    });
    await finishCronJob(claimed!, now, undefined, home);
    expect(await claimCronJob(id, now, home)).toBeUndefined();
    expect(describeLastRun(await stored())).toBe(`${now.toISOString()} completed`);
  });

  it('fails for a job that was deleted or switched off since', async () => {
    expect((await beginCronTick(now, home)).due).toHaveLength(1);
    await updateCronStore(({ jobs }) => void (jobs[0]!.enabled = false), home);
    expect(await claimCronJob(id, now, home)).toBeUndefined();
    await removeCronJob(id, home);
    expect(await claimCronJob(id, now, home)).toBeUndefined();
  });

  it('is not possible while the last run goes on, and the log says so', async () => {
    const claimed = await claimCronJob(id, now, home);
    const tomorrow = new Date(2026, 2, 10, 9, 30);
    expect(await beginCronTick(tomorrow, home)).toEqual({
      due: [],
      notes: [expect.stringMatching(/skipped, it still runs since .* \(process \d+\)/)],
    });
    expect(await claimCronJob(id, tomorrow, home)).toBeUndefined();
    expect(describeLastRun(await stored())).toMatch(/^running since/);
    await finishCronJob(claimed!, now, 'it broke', home);
    expect(await stored()).toMatchObject({ lastResult: 'failed', lastError: 'it broke' });
    expect((await beginCronTick(tomorrow, home)).due).toHaveLength(1);
  });

  it('of a scheduler that is gone ends, and its run is not repeated', async () => {
    await claimCronJob(id, now, home);
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    await updateCronStore(({ jobs }) => void (jobs[0]!.running!.pid = pid), home);
    expect(describeLastRun(await stored())).toMatch(/^interrupted/);
    // Ten minutes later, when a missed run would still be made up for.
    expect(await beginCronTick(new Date(2026, 2, 9, 9, 40), home)).toEqual({
      due: [],
      notes: [expect.stringContaining('was interrupted and is not repeated')],
    });
    const after = await stored();
    expect(after.running).toBeUndefined();
    expect(after.lastResult).toBe('interrupted');
    expect((await beginCronTick(new Date(2026, 2, 10, 9, 30), home)).due).toHaveLength(1);
  });

  it('is ended by nobody but its owner', async () => {
    const claimed = await claimCronJob(id, now, home);
    const other = { ...claimed!, running: { ...claimed!.running!, token: 'other' } };
    await finishCronJob(other, now, undefined, home);
    expect((await stored()).running).toEqual(claimed!.running);
    // Deleted during the run: it does not come back.
    await removeCronJob(id, home);
    await finishCronJob(claimed!, now, undefined, home);
    expect(await listCronJobs(home)).toEqual([]);
  });
});

describe('resolveUnattendedApproval', () => {
  it('defaults to deny — jobs stored before the field existed keep old behaviour', () => {
    expect(resolveUnattendedApproval({})).toBe('deny');
    expect(resolveUnattendedApproval({ onApprovalRequired: undefined })).toBe('deny');
  });

  it('honours an explicit abort', () => {
    expect(resolveUnattendedApproval({ onApprovalRequired: 'abort' })).toBe('abort');
  });

  it('treats an unrecognised stored value as deny rather than trusting it', () => {
    // The store is a plain JSON file a user can hand-edit; a typo must not
    // silently widen behaviour.
    expect(
      resolveUnattendedApproval({
        onApprovalRequired: 'ABORT' as unknown as 'abort',
      }),
    ).toBe('deny');
  });
});

describe('addCronJob — unattended policy', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-cron-policy-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('omits the field when unspecified, so the default stays implicit', async () => {
    const job = await addCronJob({ schedule: '* * * * *', prompt: 'x', cwd: '/' }, home);
    expect(job.onApprovalRequired).toBeUndefined();
    expect(resolveUnattendedApproval(job)).toBe('deny');
  });

  it('persists an explicit abort across a store round-trip', async () => {
    await addCronJob(
      { schedule: '* * * * *', prompt: 'x', cwd: '/', onApprovalRequired: 'abort' },
      home,
    );
    const [stored] = await listCronJobs(home);
    expect(resolveUnattendedApproval(stored!)).toBe('abort');
  });
});
