// What the jobs panel shows of what runs next to the conversations.

import type { Job } from '@deepcode/protocol';

import { duration } from './attempts.js';
import { t } from './i18n.js';
import { sessionRelativeTime } from './session-navigation.js';

/** Runs, or can: something may go on in an open shell that nobody waits for. */
export const isOn = (job: Job): boolean => job.state === 'running' || job.state === 'idle';

/** Goes on when the agent is not at work. One it waits for is part of its turn. */
export const goesOn = (job: Job): boolean => isOn(job) && !job.awaited;

export interface JobGroups {
  /** Of the session on screen, oldest first. */
  here: Job[];
  /** Of the others. */
  elsewhere: Job[];
  /** What has ended in the session on screen, latest first. */
  ended: Job[];
}

export function groupJobs(jobs: readonly Job[], threadId: string | null): JobGroups {
  const mine = jobs.filter((job) => job.threadId === threadId);
  return {
    here: mine.filter(isOn),
    elsewhere: jobs.filter((job) => job.threadId !== threadId && isOn(job)),
    ended: mine
      .filter((job) => !isOn(job))
      .sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? '')),
  };
}

/** What it does and since when, or how it ended. */
export function jobStatus(job: Job, now: number): string {
  const from = Date.parse(job.startedAt);
  const lasted = (until: number): string => duration(Math.max(0, until - from));
  const took = job.endedAt ? lasted(Date.parse(job.endedAt)) : '';
  switch (job.state) {
    case 'running':
      return t('Running for {time}', { time: lasted(now) });
    case 'idle':
      return t('Open, last used {time}', {
        time: sessionRelativeTime(job.endedAt ?? job.startedAt, new Date(now)),
      });
    case 'done':
      return t('Done in {time}', { time: took });
    case 'stopped':
      return t('Stopped after {time}', { time: took });
    case 'failed':
      return job.exitCode === undefined
        ? t('Failed after {time}', { time: took })
        : t('Failed after {time} (exit code {code})', { time: took, code: job.exitCode });
  }
}

export interface LocalAddress {
  href: string;
  /** Without the scheme, the query and a lone slash. */
  label: string;
}

/**
 * Where a running command can be reached. A program wrote that, so only an
 * address on this computer is taken for one.
 */
export function addressOf({ state, url }: Job): LocalAddress | null {
  if (state !== 'running' || !url || !URL.canParse(url)) return null;
  const { protocol, hostname, host, pathname, href, username, password } = new URL(url);
  const web = protocol === 'http:' || protocol === 'https:';
  const here = /^(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)$/.test(hostname);
  if (!web || !here || username || password) return null;
  return { href, label: pathname === '/' ? host : host + pathname };
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** Colors, cursor moves, window titles and what else a terminal would act on. */
const TERMINAL = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|[()][0-9A-Za-z]|[ -~])`,
  'g',
);

/** As it reads in a terminal, without what only a terminal can show. */
export function plainOutput(text: string): string {
  return (
    text
      .replace(TERMINAL, '')
      .split('\n')
      // A line that is written again and again, like a progress bar: the last one counts.
      .map((line) => line.replace(/\r+$/, '').split('\r').at(-1))
      .join('\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  );
}
