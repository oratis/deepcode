// Going back to before a message: the button on it, the form that says what
// that changes, and the way back.
// Decision: docs/adr/0009-desktop-rewind.md

import { useEffect, useRef, useState, type JSX } from 'react';
import type { GoalTurn, MessageOrigin, RewindFile, RewindPlanResult } from '@deepcode/protocol';
import type { RewoundHere } from '../lib/conversation.js';
import { reasonOf } from '../lib/errors.js';
import { t, tKnown, type Phrase } from '../lib/i18n.js';
import { ActionForm } from './ActionForm.js';

export interface RewindControls {
  /** The turn whose form is open. */
  turnId: string | null;
  open: (turnId: string | null) => void;
  plan: (turnId: string) => Promise<RewindPlanResult>;
  rewind: (request: { turnId: string; turns: string[]; files: string[] }) => Promise<void>;
}

export function UserMessage({
  text,
  turnId,
  from,
  goal,
  onOpenSession,
  controls,
}: {
  text: string;
  turnId?: string;
  /** The session whose agent wrote it, not the user. */
  from?: MessageOrigin;
  /** A goal began the turn. `text` is what it told the agent. */
  goal?: GoalTurn;
  onOpenSession?: (threadId: string) => void;
  /** Absent while there is no going back. */
  controls?: RewindControls;
}): JSX.Element {
  const button = useRef<HTMLButtonElement>(null);
  const open = turnId !== undefined && controls?.turnId === turnId;
  return (
    <div className={'msg user' + (from ? ' from-session' : goal ? ' from-goal' : '')}>
      <div className="avatar">{from ? '⇄' : goal ? '◎' : t('YO')}</div>
      <div className="body">
        <div className="author">{from ? t('Another session') : goal ? t('Goal') : t('You')}</div>
        {from && (
          <div className="from">
            {t('Written by the agent of another session:')}{' '}
            <button type="button" className="link" onClick={() => onOpenSession?.(from.threadId)}>
              {from.title}
            </button>
          </div>
        )}
        {goal ? (
          <>
            <div className="from">{t('Goal · turn {number}', { number: goal.turn })}</div>
            <div className="content gl-line">{goal.objective}</div>
            {goal.note && <div className="content gl-added">{goal.note}</div>}
            <details>
              <summary>{t('What the agent was told')}</summary>
              <div className="gl-told">{text}</div>
            </details>
          </>
        ) : (
          <div className="content">{text}</div>
        )}
        {controls && turnId && (
          <button
            ref={button}
            type="button"
            className="rewind-btn"
            aria-expanded={open}
            title={t('Go back to before this message')}
            onClick={() => controls.open(open ? null : turnId)}
          >
            {t('Rewind')}
          </button>
        )}
      </div>
      {controls && open && (
        <RewindForm
          plan={() => controls.plan(turnId)}
          onRewind={(request) => controls.rewind({ turnId, ...request })}
          onClose={() => {
            controls.open(null);
            button.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function RewindForm({
  plan: load,
  onRewind,
  onClose,
}: {
  plan: () => Promise<RewindPlanResult>;
  onRewind: (request: { turns: string[]; files: string[] }) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [plan, setPlan] = useState<RewindPlanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conversation, setConversation] = useState(true);
  const [files, setFiles] = useState(true);
  const root = useRef<HTMLDivElement>(null);
  const shown = useRef(true);

  async function look(): Promise<void> {
    try {
      const next = await load();
      if (shown.current) setPlan(next);
    } catch (cause) {
      if (shown.current) setError(tKnown(reasonOf(cause)));
    }
  }
  useEffect(() => {
    shown.current = true;
    void look();
    return () => {
      shown.current = false;
    };
  }, []);
  useEffect(() => {
    // No shorthand: some browsers return a promise here.
    root.current?.scrollIntoView({ block: 'nearest' });
  }, [plan, error]);

  const ready = plan?.files.filter(({ conflict }) => conflict === undefined) ?? [];
  const left = plan?.files.filter(({ conflict }) => conflict !== undefined) ?? [];
  const turns = plan?.conversation && conversation ? plan.turns : [];
  const paths = files ? ready.map(({ path }) => path) : [];
  return (
    <div className="rewind" ref={root}>
      <ActionForm
        label={t('Go back to before this message')}
        submit={t('Rewind')}
        working={t('Rewinding…')}
        disabled={turns.length + paths.length === 0}
        action={async () => {
          try {
            await onRewind({ turns, files: paths });
          } catch (cause) {
            // It may be another plan by now. The user has to see it first.
            await look();
            throw cause;
          }
        }}
        onClose={onClose}
        takesFocus
      >
        {error && (
          <p className="ch-note error" role="alert">
            {error}
          </p>
        )}
        {!plan && !error && <p>{t('Looking at what changed since…')}</p>}
        {plan && (
          <>
            <label className="ch-check">
              <input
                type="checkbox"
                name="conversation"
                checked={plan.conversation && conversation}
                disabled={!plan.conversation}
                onChange={(e) => setConversation(e.target.checked)}
              />
              {plan.turns.length === 1
                ? t('Take this turn out of the conversation')
                : t('Take the last {count} turns out of the conversation', {
                    count: plan.turns.length,
                  })}
            </label>
            {!plan.conversation && (
              <p className="ch-note">
                {t('Another engine keeps the history of this session, so it stays as it is.')}
              </p>
            )}
            <label className="ch-check">
              <input
                type="checkbox"
                name="files"
                checked={ready.length > 0 && files}
                disabled={ready.length === 0}
                onChange={(e) => setFiles(e.target.checked)}
              />
              {ready.length === 0
                ? t('No files to put back')
                : ready.length === 1
                  ? t('Put 1 file back as it was')
                  : t('Put {count} files back as they were', { count: ready.length })}
            </label>
            {ready.length > 0 && <Files files={ready} />}
            {left.length > 0 && (
              <>
                <p className="ch-note warn">{t('These stay as they are:')}</p>
                <Files files={left} />
              </>
            )}
            {plan.gaps.length > 0 && (
              <p className="ch-note warn">
                {t('It isn’t known what some commands changed, so that stays: {reasons}', {
                  reasons: [...new Set(plan.gaps)].map(tKnown).join(', '),
                })}
              </p>
            )}
            {plan.moved && (
              <p className="ch-note warn">
                {t('Commits and branch changes made since then stay.')}
              </p>
            )}
            {plan.inherited > 0 && (
              <p className="ch-note warn">
                {t(
                  'What was changed before this session was forked stays. Rewind the original session for that.',
                )}
              </p>
            )}
            {turns.length === 0 && paths.length > 0 && (
              <p className="ch-note">
                {t('The conversation still says that these changes were made.')}
              </p>
            )}
          </>
        )}
      </ActionForm>
    </div>
  );
}

const ACTION: Record<RewindFile['action'], Phrase> = {
  restore: 'gets its old content',
  delete: 'is deleted',
  recreate: 'comes back',
};

function Files({ files }: { files: RewindFile[] }): JSX.Element {
  return (
    <ul className="ch-files">
      {files.map(({ path, action, conflict }) => (
        <li key={path}>
          <code>{path}</code>
          <span>{conflict === undefined ? t(ACTION[action]) : tKnown(conflict)}</span>
        </li>
      ))}
    </ul>
  );
}

/** At the end of the transcript, until the conversation goes on. */
export function RewoundNotice({
  rewound,
  onUndo,
}: {
  rewound: RewoundHere;
  /** Resolves with the files that stopped it. */
  onUndo: (options: { skipConflicts: boolean }) => Promise<RewindFile[]>;
}): JSX.Element {
  const [conflicts, setConflicts] = useState<RewindFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  async function undo(): Promise<void> {
    setRunning(true);
    setError(null);
    try {
      setConflicts(await onUndo({ skipConflicts: conflicts.length > 0 }));
    } catch (cause) {
      setError(tKnown(reasonOf(cause)));
    } finally {
      setRunning(false);
    }
  }
  const done = [
    ...(rewound.turns ? [t('turns taken out: {count}', { count: rewound.turns })] : []),
    ...(rewound.files ? [t('files put back: {count}', { count: rewound.files })] : []),
  ];
  return (
    <section className="rewind rewound" aria-label={t('Rewound')}>
      <p role="status">
        {t('Rewound')} · {done.join(' · ')}
      </p>
      <button type="button" className="ch-btn" disabled={running} onClick={() => void undo()}>
        {running ? t('Undoing…') : conflicts.length ? t('Undo without them') : t('Undo')}
      </button>
      {conflicts.length > 0 && (
        <div role="alert">
          <p className="ch-note warn">{t('Nothing was undone, because of these files:')}</p>
          <Files files={conflicts} />
        </div>
      )}
      {error && (
        <p className="ch-note error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
