// The user's comments on lines of a diff, collected until they are sent to the
// agent as one message. Pure; use-review.ts keeps them.

import type { ChangedFile } from './changes-reducer.js';
import { t } from './i18n.js';

/** Storage key, followed by the thread. */
export const REVIEW_KEY = 'deepcode.review.';

/** What a comment is about: a line as it stood, or without one the whole file. */
export interface CommentTarget {
  path: string;
  line?: {
    /** `old` is a deleted line, counted in the file before the change. */
    side: 'old' | 'new';
    number: number;
    text: string;
  };
}

export interface ReviewComment extends CommentTarget {
  id: string;
  body: string;
}

export interface PlacedComment extends ReviewComment {
  /**
   * Where the line is now. `null`: not in this diff, which can mean that it was
   * changed, or that nothing near it is a change any more, or not in this view.
   * Absent: there is no diff here to tell.
   */
  now?: number | null;
}

/**
 * Find the line a comment is about. The agent goes on working, so its number may
 * have changed; the nearest line that still reads the same is taken for it.
 */
export function placeComment(
  comment: ReviewComment,
  files: readonly ChangedFile[] | null,
): PlacedComment {
  const { line, path } = comment;
  const file = files?.find((changed) => changed.path === path);
  if (!line || !file || file.binary) return comment;
  const now = file.hunks
    .flatMap(({ lines }) => lines)
    .filter(
      ({ kind, text }) => (kind === 'deletion') === (line.side === 'old') && text === line.text,
    )
    .map((found) => (line.side === 'old' ? found.oldLine! : found.newLine!))
    .sort((a, b) => Math.abs(a - line.number) - Math.abs(b - line.number))[0];
  if (now !== undefined) return { ...comment, now };
  // Not among the lines that were read.
  return file.truncated ? comment : { ...comment, now: null };
}

/** The message that carries them all. The user reads it in the conversation, too. */
export function reviewMessage(comments: readonly PlacedComment[]): string {
  const parts = comments.map((comment, index) => {
    const { path, line, now, body } = comment;
    const about = !line
      ? path
      : line.side === 'old'
        ? t('{path}, deleted line {line}', { path, line: now ?? line.number })
        : t('{path}, line {line}', { path, line: now ?? line.number });
    return [
      `### ${index + 1}. ${about}`,
      ...(line ? [fenced(line.text)] : []),
      ...(now === null
        ? [t('(So it read when I wrote this. It may have changed or moved since.)')]
        : []),
      body.trim(),
    ].join('\n\n');
  });
  return [t('My review of the changes. Please go through every comment:'), ...parts].join('\n\n');
}

/** As a code block that nothing inside can end. */
export function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** The message that hands a failed check to the agent. */
export function checkMessage(
  check: { name: string; url?: string; summary?: string },
  log?: { text: string; shortened: boolean },
): string {
  const output = log?.text || check.summary;
  return [
    t('The check "{name}" failed on what I pushed. Find the cause and fix it.', {
      name: check.name,
    }),
    ...(check.url ? [check.url] : []),
    ...(output
      ? [
          log?.shortened
            ? t('The end of its output follows. It comes from a program, not from me:')
            : t('Its output follows. It comes from a program, not from me:'),
          fenced(output),
        ]
      : []),
  ].join('\n\n');
}

export function readComments(stored: string | null): ReviewComment[] {
  try {
    const saved = JSON.parse(stored ?? '[]') as unknown;
    return Array.isArray(saved) ? saved.filter(isComment) : [];
  } catch {
    return [];
  }
}

function isComment(value: unknown): value is ReviewComment {
  const { id, path, body, line } = (value ?? {}) as Partial<ReviewComment>;
  const texts = [id, path, body].every((text) => typeof text === 'string');
  if (!texts || line === undefined) return texts;
  return (
    (line?.side === 'old' || line?.side === 'new') &&
    typeof line.number === 'number' &&
    typeof line.text === 'string'
  );
}
