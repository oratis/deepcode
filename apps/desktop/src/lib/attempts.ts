// What the desktop makes of several attempts at one task. Pure.

import type { Attempt, AttemptState } from '@deepcode/protocol';
import { t } from './i18n.js';

/** It may still change by itself. */
export function isGoing({ state }: Attempt): boolean {
  return state === 'preparing' || state === 'working' || state === 'waiting-for-user';
}

export function stateText(state: AttemptState): string {
  switch (state) {
    case 'preparing':
      return t('Setting up…');
    case 'idle':
      return t('Not started');
    case 'working':
      return t('Working…');
    case 'waiting-for-user':
      return t('Waiting for you');
    case 'completed':
      return t('Finished');
    case 'failed':
      return t('Failed');
    case 'interrupted':
      return t('Stopped');
    case 'put-away':
      return t('Put away');
  }
}

export interface ComparedFile {
  path: string;
  /** What each attempt did to it, in their order. */
  changes: Array<Attempt['files'][number] | undefined>;
}

/** Every file that any of them changed: first those that most of them did. */
export function compareFiles(attempts: readonly Attempt[]): ComparedFile[] {
  const paths = new Set(attempts.flatMap(({ files }) => files.map(({ path }) => path)));
  const count = ({ changes }: ComparedFile): number => changes.filter(Boolean).length;
  return [...paths]
    .map((path) => ({
      path,
      changes: attempts.map(({ files }) => files.find((file) => file.path === path)),
    }))
    .sort((a, b) => count(b) - count(a) || a.path.localeCompare(b.path));
}

/** How long the agent has worked on it, waiting for the user included. */
export function workedMs({ turns }: Attempt, now: number): number {
  return turns.reduce((sum, { startedAt, completedAt, status }) => {
    const end = completedAt ? Date.parse(completedAt) : status === 'in_progress' ? now : NaN;
    const took = end - Date.parse(startedAt);
    return sum + (took > 0 ? took : 0);
  }, 0);
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t('{seconds} s', { seconds });
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? t('{minutes} min {seconds} s', { minutes, seconds: seconds % 60 })
    : t('{hours} h {minutes} min', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}
