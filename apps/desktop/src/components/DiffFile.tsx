// One changed file: its diff, and the user's comments between the lines.

import { useEffect, useRef, type JSX } from 'react';
import type { WorkspaceDiffHunk } from '@deepcode/protocol';
import type { ChangedFile } from '../lib/changes-reducer.js';
import { t, type Phrase } from '../lib/i18n.js';
import type { CommentTarget, PlacedComment } from '../lib/review-comments.js';
import type { UseReview } from '../lib/use-review.js';

const FILE_STATUS: Record<ChangedFile['status'], Phrase> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
  conflicted: 'conflicted',
};

interface DiffFileProps {
  file: ChangedFile;
  expanded: boolean;
  comments: PlacedComment[];
  review: UseReview;
  onToggle: () => void;
  onOpen: () => void;
  onLoad: () => void;
}

type Line = NonNullable<CommentTarget['line']>;

export function DiffFile({
  file,
  expanded,
  comments,
  review,
  onToggle,
  onOpen,
  onLoad,
}: DiffFileProps): JSX.Element {
  const { path } = file;
  const { draft, setDraft } = review;
  // A new one; one that is there already is edited in its place.
  const writing = draft && draft.path === path && !draft.id ? draft : null;
  const inLine = (comment: PlacedComment) => typeof comment.now === 'number';
  const leftOut = file.truncated && !file.binary && file.hunks.length === 0;
  const write = (line?: Line) => {
    if (!expanded) onToggle();
    // Not over one that is being written: it would be lost.
    if (!draft?.body.trim()) setDraft({ path, line, body: '' });
  };

  return (
    <div className="ch-file">
      <div className="ch-file-head">
        <button
          type="button"
          className="ch-disclose"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={t('Changes in {path}', { path })}
        >
          {expanded ? '▾' : '▸'}
        </button>
        <button
          type="button"
          className="ch-path"
          onClick={file.status === 'deleted' ? onToggle : onOpen}
          title={file.status === 'deleted' ? path : t('Open {path}', { path })}
        >
          {file.previousPath && <span className="ch-was">{file.previousPath} → </span>}
          {path}
        </button>
        {comments.length > 0 && (
          <span className="ch-count" title={t('Comments: {count}', { count: comments.length })}>
            {comments.length}
          </span>
        )}
        <span className="ch-status">{t(FILE_STATUS[file.status])}</span>
        <span className="ch-stat add">+{file.additions}</span>
        <span className="ch-stat del">-{file.deletions}</span>
      </div>
      {expanded && (
        <div className="ch-hunks">
          <button
            type="button"
            className="ch-comment-file"
            aria-label={t('Comment on {path}', { path })}
            onClick={() => write()}
          >
            {t('Comment on this file')}
          </button>
          {writing && !writing.line && <CommentEditor review={review} />}
          {comments
            .filter((comment) => !inLine(comment))
            .map((comment) => (
              <Comment key={comment.id} comment={comment} review={review} />
            ))}
          {file.binary ? (
            <div className="ch-empty">{t('Binary file — no textual diff.')}</div>
          ) : leftOut ? (
            <button type="button" className="ch-btn" onClick={onLoad}>
              {t('Load these changes')}
            </button>
          ) : (
            file.hunks.length === 0 && <div className="ch-empty">{t('No lines changed.')}</div>
          )}
          {file.hunks.map((hunk) => (
            <div className="ch-hunk" key={`${hunk.oldStart}/${hunk.newStart}`}>
              <div className="ch-hunk-head">{hunkHeader(hunk)}</div>
              {hunk.lines.map((shown, index) => {
                const side = shown.kind === 'deletion' ? 'old' : 'new';
                const number = (side === 'old' ? shown.oldLine : shown.newLine)!;
                const here = (line?: Line) => line?.side === side;
                return (
                  <div key={index}>
                    <div className={`ch-line ${shown.kind}`}>
                      {/* The keyboard has "Comment on this file": a stop at
                          every line would bury everything after the diff. */}
                      <button
                        type="button"
                        className="ch-add"
                        tabIndex={-1}
                        aria-label={
                          side === 'old'
                            ? t('Comment on deleted line {line}', { line: number })
                            : t('Comment on line {line}', { line: number })
                        }
                        onClick={() => write({ side, number, text: shown.text })}
                      >
                        +
                      </button>
                      <span className="ch-no">{shown.oldLine ?? ''}</span>
                      <span className="ch-no">{shown.newLine ?? ''}</span>
                      <span className="ch-sign">
                        {shown.kind === 'addition' ? '+' : shown.kind === 'deletion' ? '-' : ' '}
                      </span>
                      <span className="ch-text">{shown.text}</span>
                    </div>
                    {comments
                      .filter((comment) => here(comment.line) && comment.now === number)
                      .map((comment) => (
                        <Comment key={comment.id} comment={comment} review={review} />
                      ))}
                    {writing && here(writing.line) && writing.line!.number === number && (
                      <CommentEditor review={review} />
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {file.truncated && !leftOut && (
            <div className="ch-empty">{t('File diff truncated.')}</div>
          )}
        </div>
      )}
    </div>
  );
}

function hunkHeader({ oldStart, oldLines, newStart, newLines }: WorkspaceDiffHunk): string {
  return `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;
}

export function Comment({
  comment,
  review,
}: {
  comment: PlacedComment;
  review: UseReview;
}): JSX.Element {
  const { id, body, line, now } = comment;
  if (review.draft?.id === id) return <CommentEditor review={review} />;
  return (
    <div className="ch-comment">
      {line && typeof now !== 'number' && (
        <div className="ch-comment-about">
          <code>{line.text.trim() || ' '}</code>
          {now === null && <span>{t('not in the changes shown now')}</span>}
        </div>
      )}
      <p>{body}</p>
      <div className="ch-actions">
        <button
          type="button"
          className="ch-btn"
          disabled={review.draft !== null}
          onClick={() => review.setDraft(comment)}
        >
          {t('Edit')}
        </button>
        <button type="button" className="ch-btn" onClick={() => review.remove(id)}>
          {t('Remove')}
        </button>
      </div>
    </div>
  );
}

/** Writes `review.draft`, which outlives this field if the panel is closed. */
function CommentEditor({ review }: { review: UseReview }): JSX.Element {
  const { draft, setDraft, saveDraft } = review;
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  if (!draft) return <></>;
  return (
    <form
      className="ch-comment"
      onSubmit={(e) => {
        e.preventDefault();
        saveDraft();
      }}
    >
      <textarea
        ref={field}
        value={draft.body}
        rows={3}
        aria-label={t('Comment')}
        placeholder={t('What should the agent change here?')}
        onChange={(e) => setDraft({ ...draft, body: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            saveDraft();
          }
        }}
      />
      <div className="ch-actions">
        <button type="submit" className="ch-btn primary" disabled={!draft.body.trim()}>
          {t('Keep comment')}
        </button>
        <button type="button" className="ch-btn" onClick={() => setDraft(null)}>
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}
