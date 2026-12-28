// Several attempts at one task next to each other, and the choice between them.
// Decision: docs/adr/0022-attempts.md

import { useEffect, useState, type JSX } from 'react';
import type {
  Attempt,
  AttemptsKeepResult,
  WorkspaceDiffFile,
  WorkspaceRecord,
} from '@deepcode/protocol';
import { ActionForm } from '../components/ActionForm.js';
import { MessageContent } from '../components/MessageContent.js';
import { Screen } from '../components/Screen.js';
import { compareFiles, duration, isGoing, stateText, workedMs } from '../lib/attempts.js';
import { reasonOf } from '../lib/errors.js';
import { t, tKnown } from '../lib/i18n.js';
import { getWorkspaceDiff } from '../lib/protocol-agent.js';
import { costText, spentBy } from '../lib/spend.js';
import { useAttempts } from '../lib/use-host.js';
import { workspaceNotice } from '../lib/workspaces.js';
import '../components/attempts.css';

interface AttemptsScreenProps {
  set: string;
  onOpenSession: (threadId: string) => void;
  /** Its folder is gone. */
  onPutAway: (workspace: WorkspaceRecord) => void;
}

export function AttemptsScreen({
  set,
  onOpenSession,
  onPutAway,
}: AttemptsScreenProps): JSX.Element {
  const { compared, error, reload } = useAttempts(set);
  const [keeping, setKeeping] = useState<string | null>(null);
  const [kept, setKept] = useState<AttemptsKeepResult['others'] | null>(null);
  const attempts = compared?.attempts ?? [];
  const there = attempts.filter(({ state }) => state !== 'put-away');
  const chosen = there.find(({ workspace }) => workspace.id === keeping);

  async function keep({ workspace }: Attempt): Promise<void> {
    const others = there.filter((of) => of.workspace.id !== workspace.id);
    try {
      const result = await window.deepcode.attempts.keep({
        set,
        workspaceId: workspace.id,
        others: others.map((of) => of.workspace.id),
      });
      setKept(result.others);
      setKeeping(null);
      for (const { workspaceId, error: problem } of result.others) {
        const gone = others.find((of) => of.workspace.id === workspaceId);
        if (gone && !problem) onPutAway(gone.workspace);
      }
    } finally {
      await reload();
    }
  }

  return (
    <Screen title={t('Attempts')} subtitle={compared?.task.trim().split('\n')[0]}>
      <div className="at-screen">
        {error && (
          <div className="navigation-error" role="alert">
            <strong>{t('Could not read the attempts')}</strong>
            <span>{tKnown(error)}</span>
            <button type="button" onClick={() => void reload()}>
              {t('Retry loading')}
            </button>
          </div>
        )}
        {!compared && !error && <p role="status">{t('Loading…')}</p>}
        {kept && <KeptNotice others={kept} />}
        {chosen && (
          <KeepForm
            key={chosen.workspace.id}
            chosen={chosen}
            others={there.filter((of) => of !== chosen)}
            onKeep={() => keep(chosen)}
            onClose={() => setKeeping(null)}
          />
        )}
        <ul className="at-list" aria-label={t('Attempts')}>
          {attempts.map((attempt) => (
            <AttemptCard
              key={attempt.workspace.id}
              attempt={attempt}
              canKeep={there.length > 1 && !chosen}
              onKeep={() => {
                setKept(null);
                setKeeping(attempt.workspace.id);
              }}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
        <Files attempts={there} />
      </div>
    </Screen>
  );
}

const nameOf = ({ number }: Pick<Attempt, 'number'>): string => t('Attempt {number}', { number });

function AttemptCard({
  attempt,
  canKeep,
  onKeep,
  onOpenSession,
}: {
  attempt: Attempt;
  canKeep: boolean;
  onKeep: () => void;
  onOpenSession: (threadId: string) => void;
}): JSX.Element {
  const { state, threadId, workspace, files, turns, model, answer, error } = attempt;
  const notice = workspaceNotice(workspace);
  const gone = state === 'put-away';
  const spent = threadId ? spentBy(threadId, turns) : null;
  const sum = (key: 'additions' | 'deletions') => files.reduce((all, file) => all + file[key], 0);
  return (
    <li className={`at-card ${state}`} aria-label={nameOf(attempt)}>
      <header>
        <h2>{nameOf(attempt)}</h2>
        {model && <span className="at-model">{model}</span>}
        <span className="at-state" role="status">
          {isGoing(attempt) && <span className="spinner" />}
          {stateText(state)}
        </span>
      </header>
      <p className="at-facts">
        {turns.length > 0 && <span>{duration(workedMs(attempt, Date.now()))}</span>}
        {/* A turn is counted when it ends. */}
        {spent && !isGoing(attempt) && turns.length > 0 && <span>{costText(spent)}</span>}
        {!gone && (
          <span>
            {t('Files: {count}', { count: files.length })}
            {files.length > 0 && (
              <>
                {' '}
                <ins>+{sum('additions')}</ins> <del>−{sum('deletions')}</del>
              </>
            )}
          </span>
        )}
      </p>
      {/* In progress is what the state says already. */}
      {notice && notice.tone !== 'info' && <p className="at-problem">{notice.text}</p>}
      {gone && <p>{t('Everything it did is on branch {branch}.', { branch: workspace.branch })}</p>}
      {error && <p className="at-problem">{tKnown(error)}</p>}
      {answer && (
        <div className="at-answer" tabIndex={0} role="region" aria-label={t('Last message')}>
          <MessageContent text={answer} />
        </div>
      )}
      <div className="ch-actions">
        {threadId && (
          <button type="button" className="ch-btn" onClick={() => onOpenSession(threadId)}>
            {t('Open session')}
          </button>
        )}
        {canKeep && !gone && (
          <button type="button" className="ch-btn primary" onClick={onKeep}>
            {t('Keep this one…')}
          </button>
        )}
      </div>
    </li>
  );
}

function KeepForm({
  chosen,
  others,
  onKeep,
  onClose,
}: {
  chosen: Attempt;
  others: Attempt[];
  onKeep: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { number } = chosen;
  return (
    <ActionForm
      label={t('Keep attempt {number}', { number })}
      submit={t('Keep attempt {number}', { number })}
      working={t('Putting the others away…')}
      disabled={others.length === 0}
      takesFocus
      action={onKeep}
      onClose={onClose}
    >
      <p>
        {t(
          'Attempt {number} stays as it is: go on in its session. What the others changed is committed to their branches, and then their folders are deleted. Their branches and sessions stay.',
          { number },
        )}
      </p>
      <ul>
        {others.map((other) => (
          <li key={other.workspace.id}>
            {nameOf(other)}: <code>{other.workspace.branch}</code>
            {isGoing(other) && ` · ${t('still at work, and stopped first')}`}
          </li>
        ))}
      </ul>
      <p>{t('Files that Git ignores, such as installed packages, go with the folders.')}</p>
    </ActionForm>
  );
}

function KeptNotice({ others }: { others: AttemptsKeepResult['others'] }): JSX.Element {
  return (
    <ul className="at-kept" role="status">
      {others.map(({ workspaceId, number, branch, error }) => (
        <li key={workspaceId} className={error ? 'at-problem' : undefined}>
          {error
            ? t('Attempt {number} was not put away, and nothing of it is lost: {reason}', {
                number,
                reason: tKnown(error),
              })
            : t('Attempt {number} is put away. Everything it did is on branch {branch}.', {
                number,
                branch,
              })}
        </li>
      ))}
    </ul>
  );
}

/** Which files each of them changed, and how. */
function Files({ attempts }: { attempts: Attempt[] }): JSX.Element | null {
  const [open, setOpen] = useState<string | null>(null);
  const files = compareFiles(attempts);
  if (!files.length) return null;
  return (
    <section className="at-files" aria-label={t('Changed files')}>
      <h2>{t('Changed files')}</h2>
      {attempts.some(({ moreFiles }) => moreFiles) && (
        <p>{t('There are more files than are shown here.')}</p>
      )}
      <div className="at-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('File')}</th>
              {attempts.map((attempt) => (
                <th scope="col" key={attempt.workspace.id}>
                  {nameOf(attempt)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {files.map(({ path, changes }) => (
              <tr key={path} className={open === path ? 'open' : undefined}>
                <th scope="row">
                  <button
                    type="button"
                    aria-expanded={open === path}
                    onClick={() => setOpen(open === path ? null : path)}
                  >
                    {path}
                  </button>
                </th>
                {changes.map((change, index) => (
                  <td key={attempts[index]!.workspace.id}>
                    {change ? (
                      <>
                        <ins>+{change.additions}</ins> <del>−{change.deletions}</del>
                      </>
                    ) : (
                      <span title={t('Not changed')}>–</span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open !== null && files.some(({ path }) => path === open) && (
        <div className="at-diffs">
          {attempts.map((attempt) => (
            <FileDiff
              // Read again once it has changed.
              key={`${attempt.workspace.id}:${open}:${JSON.stringify(attempt.files.find(({ path }) => path === open))}`}
              attempt={attempt}
              path={open}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function FileDiff({ attempt, path }: { attempt: Attempt; path: string }): JSX.Element {
  const { threadId, files } = attempt;
  const changed = files.some((file) => file.path === path);
  const [file, setFile] = useState<WorkspaceDiffFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!changed || !threadId) return;
    let shown = true;
    getWorkspaceDiff(threadId, { base: 'start', paths: [path] }).then(
      (diff) => {
        if (!shown) return;
        const [read] = diff.files;
        if (read) setFile(read);
        else setError(t('No lines changed.'));
      },
      (cause) => shown && setError(tKnown(reasonOf(cause))),
    );
    return () => {
      shown = false;
    };
  }, [threadId, path, changed]);
  return (
    <section aria-label={t('{path} in attempt {number}', { path, number: attempt.number })}>
      <h3>{nameOf(attempt)}</h3>
      {!changed ? (
        <p>{t('Not changed')}</p>
      ) : error ? (
        <p className="at-problem">{error}</p>
      ) : !file ? (
        <p role="status">{t('Loading…')}</p>
      ) : file.binary ? (
        <p>{t('Binary file — no textual diff.')}</p>
      ) : (
        <div className="ch-hunks">
          {file.hunks.map((hunk) => (
            <div key={`${hunk.oldStart}/${hunk.newStart}`}>
              {hunk.lines.map((line, index) => (
                <div key={index} className={`ch-line ${line.kind}`}>
                  <span className="ch-no">{line.newLine ?? line.oldLine ?? ''}</span>
                  <span className="ch-sign">
                    {line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '-' : ' '}
                  </span>
                  <span className="ch-text">{line.text}</span>
                </div>
              ))}
            </div>
          ))}
          {file.truncated && <p>{t('File diff truncated.')}</p>}
        </div>
      )}
    </section>
  );
}
