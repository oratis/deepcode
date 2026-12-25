// The needs-me panel: everything waiting on the user, then what failed,
// finished or is still running, across every session the server runs.
//
// Requests are answered here without leaving the conversation on screen. The
// list is the server's (see attention-queue.ts); nothing is removed from it
// until the server says so.

import { type Phrase, t } from '../lib/i18n.js';
import { useRef, useState, type JSX } from 'react';
import {
  isBlocking,
  type AttentionItem,
  type AttentionKind,
  type WorkspaceRecord,
} from '@deepcode/protocol';
import { reasonOf } from '../lib/errors.js';
import { projectName } from '../lib/project.js';
import { sessionRelativeTime } from '../lib/session-navigation.js';
import type { Attention } from '../lib/use-host.js';
import { workspaceAt } from '../lib/workspaces.js';
import { ApprovalPrompt, QuestionPrompt } from './InteractionPrompt.js';
import './attention.css';

type Request = Extract<AttentionItem, { requestId: string }>;
export type AttentionReply = { decision: 'allow' | 'deny' | 'always' } | { answer: string };

interface AttentionPanelProps {
  attention: Pick<Attention, 'items' | 'error' | 'refresh' | 'clear'>;
  workspaces: readonly WorkspaceRecord[];
  activeSessionId: string | null;
  /** Resolves to the reason when the reply did not go through. */
  onReply: (item: Request, reply: AttentionReply) => Promise<string | null>;
  onOpen: (threadId: string) => void;
  onCollapse: () => void;
}

const NO_REPLY = { choices: [] as string[], answer: '' };

const SECTIONS: Array<{ title: Phrase; kinds: AttentionKind[] }> = [
  { title: 'Waiting on you', kinds: ['approval', 'question'] },
  { title: 'Failed', kinds: ['failed'] },
  { title: 'Finished', kinds: ['finished'] },
  { title: 'Running', kinds: ['running'] },
];

export function AttentionPanel({
  attention,
  workspaces,
  activeSessionId,
  onReply,
  onOpen,
  onCollapse,
}: AttentionPanelProps): JSX.Element {
  const { items, error, refresh, clear } = attention;
  const root = useRef<HTMLElement>(null);
  const [sending, setSending] = useState<string[]>([]);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [replies, setReplies] = useState<Record<string, typeof NO_REPLY>>({});
  const over = items.filter(({ kind }) => kind === 'failed' || kind === 'finished');

  /** Runs one item's action; a returned or thrown reason stays on the item. */
  async function act(id: string, action: () => Promise<string | null | void>): Promise<void> {
    if (sending.includes(id)) return;
    setSending((ids) => [...ids, id]);
    setProblems(({ [id]: _, ...rest }) => rest);
    // The button about to be pressed away must not take the focus with it.
    root.current?.focus();
    const problem = await action().catch(reasonOf);
    if (problem) setProblems((known) => ({ ...known, [id]: problem }));
    setSending((ids) => ids.filter((other) => other !== id));
  }

  const reply = (item: Request, answer: AttentionReply): void =>
    void act(item.id, async () => {
      const problem = await onReply(item, answer);
      // Refused can mean answered already; either way the list knows better.
      await refresh();
      return problem;
    });

  return (
    <aside
      className="inspector attention-panel"
      ref={root}
      tabIndex={-1}
      aria-label={t('Needs me')}
      data-testid="attention-panel"
    >
      <div className="inspector-head">
        <span className="inspector-title">{t('Needs me')}</span>
        <span className="attention-head-actions">
          {over.length > 0 && (
            <button
              type="button"
              className="ch-btn"
              onClick={() => over.forEach(({ id }) => void act(id, () => clear(id)))}
            >
              {t('Clear done')}
            </button>
          )}
          <button
            type="button"
            className="rail-btn"
            aria-label={t('Collapse needs me')}
            title={t('Collapse')}
            onClick={onCollapse}
          >
            ›
          </button>
        </span>
      </div>

      {error && (
        <div className="ch-error" role="alert">
          {t('Could not refresh: {error}', { error })}{' '}
          <button type="button" className="ch-btn" onClick={() => void refresh()}>
            {t('Retry')}
          </button>
        </div>
      )}
      {items.length === 0 && !error && (
        <p className="insp-empty">
          {t('Nothing needs you. Approvals, questions and results from every session appear here.')}
        </p>
      )}

      {SECTIONS.map(({ title, kinds }) => {
        const entries = items.filter(({ kind }) => kinds.includes(kind));
        if (entries.length === 0) return null;
        return (
          <section key={title} aria-label={t(title)}>
            <h5>
              {t(title)} · {entries.length}
            </h5>
            {entries.map((item) => {
              const name = item.title?.trim() || item.threadId;
              const workspace = workspaceAt(workspaces, item.cwd);
              const busy = sending.includes(item.id);
              const problem = problems[item.id] ?? null;
              const here = item.threadId === activeSessionId;
              return (
                <article key={item.id} className={`attention-item ${item.kind}`} aria-label={name}>
                  <div className="attention-title">{name}</div>
                  <div className="attention-meta">
                    <span title={item.cwd}>{workspace?.name ?? projectName(item.cwd)}</span>
                    {' · '}
                    <time dateTime={item.since}>{sessionRelativeTime(item.since)}</time>
                  </div>
                  {item.kind === 'approval' && (
                    <ApprovalPrompt
                      label={t('Approval for {name}', { name })}
                      toolName={item.toolName}
                      reason={item.reason}
                      rule={item.rule}
                      disabled={busy}
                      error={problem}
                      status={busy ? t('Sending decision…') : ''}
                      onDecide={(decision) => reply(item, { decision })}
                    />
                  )}
                  {item.kind === 'question' && (
                    <QuestionPrompt
                      label={t('Question from {name}', { name })}
                      question={item.question}
                      options={item.options}
                      multiSelect={item.multiSelect}
                      {...(replies[item.id] ?? NO_REPLY)}
                      disabled={busy}
                      error={problem}
                      onEdit={(patch) =>
                        setReplies((known) => ({
                          ...known,
                          [item.id]: { ...(known[item.id] ?? NO_REPLY), ...patch },
                        }))
                      }
                      onAnswer={(answer) => reply(item, { answer })}
                    />
                  )}
                  {!isBlocking(item) && problem && <p role="alert">{problem}</p>}
                  <div className="attention-actions">
                    <button
                      type="button"
                      className="ch-btn"
                      disabled={here}
                      aria-label={t('Open session {name}', { name })}
                      onClick={() => onOpen(item.threadId)}
                    >
                      {here ? t('On screen') : t('Open session')}
                    </button>
                    {(item.kind === 'failed' || item.kind === 'finished') && (
                      <button
                        type="button"
                        className="ch-btn"
                        disabled={busy}
                        aria-label={t('Clear {name}', { name })}
                        onClick={() => void act(item.id, () => clear(item.id))}
                      >
                        {t('Clear')}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        );
      })}
    </aside>
  );
}
