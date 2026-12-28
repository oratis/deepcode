// The branch of the session on screen, and what the user can do with it: commit,
// push, open a pull request, and hand failed checks to the agent.
//
// Nothing here happens without a form that shows exactly what is about to
// happen, and the request says the same as the form did.

import { useEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react';
import type {
  ChangesGitHubResult,
  ChangesRemote,
  ChangesStatusResult,
  GitHubCheck,
  UncommittedFile,
} from '@deepcode/protocol';
import { branchTitle, gitHubRemote, unpushed, type Delivery } from '../lib/delivery.js';
import { reasonOf } from '../lib/errors.js';
import { t, type Phrase } from '../lib/i18n.js';
import { checkMessage } from '../lib/review-comments.js';
import { openUrl } from '../lib/tauri-api.js';

interface DeliverySectionProps {
  delivery: Delivery;
  uncommitted: UncommittedFile[];
  /** A turn runs in this session. */
  busy: boolean;
  /** The working tree is another one now. */
  onChanged: () => void;
  onHandOver: (message: string) => void;
}

type Form = 'commit' | 'push' | 'pull-request';

export function DeliverySection({
  delivery,
  uncommitted,
  busy,
  onChanged,
  onHandOver,
}: DeliverySectionProps): JSX.Element | null {
  const { status, github, githubLoading, error, githubError } = useSyncExternalStore(
    delivery.subscribe,
    delivery.getState,
  );
  const [form, setForm] = useState<Form | null>(null);
  const [done, setDone] = useState<string | null>(null);

  if (error && !status)
    return (
      <div className="ch-error" role="alert">
        {error}
      </div>
    );
  if (!status?.repository) return null;

  const { branch, head, start, remotes, refused } = status;
  const [remote] = remotes;
  const onGitHub = gitHubRemote(status);
  const toPush = remote ? unpushed(status, remote) : 0;
  const pullRequest = github?.pullRequest;
  // From a default branch only to the repository this one was forked from.
  const wantsPullRequest =
    onGitHub &&
    (github || onGitHub.host === 'github.com') &&
    (branch !== onGitHub.defaultBranch || (github?.targets.length ?? 0) > 1) &&
    status.ahead > 0 &&
    pullRequest?.state !== 'open';
  const close = (message?: string) => {
    setForm(null);
    setDone(message ?? null);
  };
  const open = (next: Form) => {
    setDone(null);
    setForm(form === next ? null : next);
  };

  return (
    <section className="ch-section ch-delivery" aria-label={t('Branch')}>
      <div className="ch-branch">
        <code>{branch ?? t('No branch')}</code>
        <span>
          {!head
            ? t('No commits yet')
            : start
              ? t('{count} commits since {start}', {
                  count: status.ahead,
                  start: start.ref ?? start.commit.slice(0, 7),
                })
              : head.slice(0, 7)}
        </span>
      </div>

      <div className="ch-actions">
        <button
          type="button"
          className="ch-btn"
          aria-expanded={form === 'commit'}
          disabled={busy || refused.commit !== undefined || uncommitted.length === 0}
          title={
            busy
              ? t('The agent is still changing files. Commit once it is done.')
              : (refused.commit ??
                (uncommitted.length === 0 ? t('Everything is committed.') : undefined))
          }
          onClick={() => open('commit')}
        >
          {t('Commit…')}
        </button>
        <button
          type="button"
          className="ch-btn"
          aria-expanded={form === 'push'}
          disabled={refused.push !== undefined || !head || !remote || toPush === 0}
          title={
            refused.push ??
            (!remote
              ? t('This repository has no remote.')
              : toPush === 0
                ? t('There is nothing to push.')
                : undefined)
          }
          onClick={() => open('push')}
        >
          {t('Push…')}
        </button>
        {wantsPullRequest && (
          <button
            type="button"
            className="ch-btn"
            aria-expanded={form === 'pull-request'}
            disabled={!github || onGitHub.tip !== head}
            title={
              onGitHub.tip !== head
                ? t('Push the branch first.')
                : !github
                  ? (githubError ?? t('Asking GitHub…'))
                  : undefined
            }
            onClick={() => open('pull-request')}
          >
            {t('Open a pull request…')}
          </button>
        )}
      </div>

      {(refused.commit ?? refused.push) && (
        <p className="ch-note warn">{refused.commit ?? refused.push}</p>
      )}
      {done && (
        <p className="ch-note" role="status">
          {done}
        </p>
      )}

      {form === 'commit' && branch && (
        <CommitForm
          key={branch}
          status={status}
          files={uncommitted}
          disabled={busy}
          onCommit={async (request) => {
            try {
              const { commit, warning } = await delivery.commit(request);
              close(warning ?? t('Committed as {commit}.', { commit: commit.slice(0, 7) }));
            } finally {
              onChanged();
            }
          }}
          onClose={() => close()}
        />
      )}
      {form === 'push' && branch && head && remote && (
        <PushForm
          key={`${branch} ${head}`}
          status={status}
          uncommitted={uncommitted.length}
          onPush={async (to) => {
            await delivery.push({ branch, commit: head, remote: to.name, address: to.address! });
            close(t('Pushed {branch} to {address}.', { branch, address: to.address! }));
          }}
          onClose={() => close()}
        />
      )}
      {form === 'pull-request' && branch && head && onGitHub && github && (
        <PullRequestForm
          key={`${branch} ${head}`}
          status={status}
          github={github}
          onOpen={async (draft) => {
            const { number } = await delivery.openPullRequest({
              ...draft,
              remote: onGitHub.name,
              branch,
              commit: head,
            });
            close(t('Opened pull request #{number}.', { number }));
          }}
          onClose={() => close()}
        />
      )}

      {pullRequest && (
        <p className="ch-pull-request">
          <button type="button" className="ch-link" onClick={() => void openUrl(pullRequest.url)}>
            #{pullRequest.number} {pullRequest.title}
          </button>
          <span className={`ch-state ${pullRequest.state}`}>
            {t(
              pullRequest.state === 'open' && pullRequest.draft
                ? 'draft'
                : PULL_REQUEST[pullRequest.state],
            )}
          </span>
        </p>
      )}
      {github && github.checks.length > 0 && (
        <Checks
          checks={github.checks}
          commit={github.commit}
          head={head}
          onHandOver={async (check) => {
            const log = check.log
              ? await delivery.checkLog(github.repository, check.id)
              : undefined;
            onHandOver(checkMessage(check, log));
          }}
        />
      )}
      {onGitHub && (github || githubError || githubLoading || onGitHub.host !== 'github.com') && (
        <p className="ch-note">
          {githubError && <span role="alert">{githubError} </span>}
          <button
            type="button"
            className="ch-link"
            disabled={githubLoading}
            onClick={() => void delivery.refreshGitHub()}
          >
            {githubLoading
              ? t('Asking GitHub…')
              : github || githubError
                ? t('Ask GitHub again')
                : t('Look for a pull request on {host}', { host: onGitHub.host! })}
          </button>
        </p>
      )}
    </section>
  );
}

const PULL_REQUEST = { open: 'open', closed: 'closed', merged: 'merged' } as const;

/** The frame of all three: runs `action` once, and says why it did not work. */
function ActionForm({
  label,
  submit,
  working,
  disabled,
  action,
  onClose,
  children,
}: {
  label: string;
  submit: string;
  working: string;
  disabled: boolean;
  action: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  async function run(): Promise<void> {
    setRunning(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      if (shown.current) setError(reasonOf(cause));
    } finally {
      if (shown.current) setRunning(false);
    }
  }
  return (
    <form
      className="ch-form"
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        if (!running && !disabled) void run();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !running) onClose();
      }}
    >
      <fieldset disabled={running}>{children}</fieldset>
      {error && (
        <p className="ch-note error" role="alert">
          {error}
        </p>
      )}
      <div className="ch-actions">
        <button type="submit" className="ch-btn primary" disabled={running || disabled}>
          {running ? working : submit}
        </button>
        <button type="button" className="ch-btn" disabled={running} onClick={onClose}>
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}

function CommitForm({
  status,
  files,
  disabled,
  onCommit,
  onClose,
}: {
  status: ChangesStatusResult;
  files: UncommittedFile[];
  disabled: boolean;
  onCommit: (request: {
    branch: string;
    head: string;
    message: string;
    files: Array<{ path: string; version: string }>;
  }) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [message, setMessage] = useState('');
  // By path, the version that was ticked. A file that changes while this is open
  // is no longer the one the user agreed to, and loses its tick.
  const [ticked, setTicked] = useState(() => versions(files));
  const chosen = files.flatMap(({ path, version }) =>
    version && ticked.get(path) === version ? [{ path, version }] : [],
  );
  const possible = files.filter(({ version }) => version);
  const tick = (file: UncommittedFile, on: boolean) => {
    const next = new Map(ticked);
    if (on) next.set(file.path, file.version!);
    else next.delete(file.path);
    setTicked(next);
  };

  return (
    <ActionForm
      label={t('Commit')}
      submit={
        chosen.length === 1
          ? t('Commit 1 file')
          : t('Commit {count} files', { count: chosen.length })
      }
      working={t('Committing…')}
      disabled={disabled || chosen.length === 0 || !message.trim()}
      action={() =>
        onCommit({ branch: status.branch!, head: status.head ?? '', message, files: chosen })
      }
      onClose={onClose}
    >
      <label>
        {t('Message')}
        <textarea autoFocus rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="ch-files" role="group" aria-label={t('Files to commit')}>
        <label>
          <input
            type="checkbox"
            checked={chosen.length === possible.length}
            ref={(box) => {
              if (box) box.indeterminate = chosen.length > 0 && chosen.length < possible.length;
            }}
            onChange={(e) => setTicked(e.target.checked ? versions(files) : new Map())}
          />
          {t('All files')}
        </label>
        {files.map((file) => {
          const before = ticked.get(file.path);
          return (
            <label key={file.path}>
              <input
                type="checkbox"
                disabled={!file.version}
                checked={before !== undefined && before === file.version}
                onChange={(e) => tick(file, e.target.checked)}
              />
              <code>{file.path}</code>
              {!file.version ? (
                <span>{t('another repository')}</span>
              ) : (
                before !== undefined &&
                before !== file.version && <span>{t('changed just now')}</span>
              )}
            </label>
          );
        })}
      </div>
      {status.skippedHooks.length > 0 && (
        <p className="ch-note warn">
          {t("DeepCode does not run this repository's hooks: {hooks}.", {
            hooks: status.skippedHooks.join(', '),
          })}
        </p>
      )}
    </ActionForm>
  );
}

function versions(files: UncommittedFile[]): Map<string, string> {
  return new Map(files.flatMap(({ path, version }) => (version ? [[path, version]] : [])));
}

function PushForm({
  status,
  uncommitted,
  onPush,
  onClose,
}: {
  status: ChangesStatusResult;
  uncommitted: number;
  onPush: (remote: ChangesRemote) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [name, setName] = useState(status.remotes[0]!.name);
  const remote = status.remotes.find((known) => known.name === name) ?? status.remotes[0]!;
  const { address, behind, defaultBranch } = remote;
  const count = unpushed(status, remote);
  const listed = status.commits.slice(0, Math.min(count, 10));

  return (
    <ActionForm
      label={t('Push')}
      submit={t('Push')}
      working={t('Pushing…')}
      disabled={!address || count === 0}
      action={() => onPush(remote)}
      onClose={onClose}
    >
      {status.remotes.length > 1 && (
        <label>
          {t('Remote')}
          <select value={remote.name} onChange={(e) => setName(e.target.value)}>
            {status.remotes.map((known) => (
              <option key={known.name}>{known.name}</option>
            ))}
          </select>
        </label>
      )}
      <dl>
        <dt>{t('To')}</dt>
        <dd>
          <code>{address ?? t('An address DeepCode does not push to')}</code>
        </dd>
        <dt>{t('Branch')}</dt>
        <dd>
          <code>{status.branch}</code>
          {remote.tip === undefined && ` · ${t('new there')}`}
        </dd>
        <dt>{t('Commits')}</dt>
        <dd>
          <ul>
            {listed.map(({ id, subject }) => (
              <li key={id}>
                <code>{id.slice(0, 7)}</code> {subject}
              </li>
            ))}
            {count > listed.length && (
              <li>{t('and {count} more', { count: count - listed.length })}</li>
            )}
          </ul>
        </dd>
      </dl>
      {status.branch === defaultBranch && (
        <p className="ch-note warn">
          {t('{branch} is the default branch. Others get these commits right away.', {
            branch: status.branch!,
          })}
        </p>
      )}
      {behind > 0 && (
        <p className="ch-note warn">
          {t(
            'The remote has {count} commits that are not here. DeepCode never forces a push, so it will be refused until they are merged.',
            { count: behind },
          )}
        </p>
      )}
      {uncommitted > 0 && (
        <p className="ch-note">
          {t('{count} files are not committed and stay here.', { count: uncommitted })}
        </p>
      )}
    </ActionForm>
  );
}

function PullRequestForm({
  status,
  github,
  onOpen,
  onClose,
}: {
  status: ChangesStatusResult;
  github: ChangesGitHubResult;
  onOpen: (draft: {
    repository: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { targets } = github;
  const [fields, setFields] = useState(() => ({
    repository: targets[0]!.repository,
    base: targets[0]!.defaultBranch,
    title: branchTitle(status),
    body: github.template ?? '',
    draft: false,
  }));
  const set = (patch: Partial<typeof fields>) => setFields({ ...fields, ...patch });

  return (
    <ActionForm
      label={t('Open a pull request')}
      submit={fields.draft ? t('Open as a draft') : t('Open pull request')}
      working={t('Opening the pull request…')}
      disabled={!fields.title.trim() || !fields.base.trim()}
      action={() => onOpen({ ...fields, base: fields.base.trim(), title: fields.title.trim() })}
      onClose={onClose}
    >
      <label>
        {t('Title')}
        <input
          autoFocus
          value={fields.title}
          maxLength={256}
          onChange={(e) => set({ title: e.target.value })}
        />
      </label>
      <label>
        {t('Description')}
        <textarea rows={8} value={fields.body} onChange={(e) => set({ body: e.target.value })} />
      </label>
      <label>
        {t('Repository')}
        <select
          value={fields.repository}
          onChange={(e) =>
            set({
              repository: e.target.value,
              base: targets.find((target) => target.repository === e.target.value)!.defaultBranch,
            })
          }
        >
          {targets.map(({ repository }) => (
            <option key={repository}>{repository}</option>
          ))}
        </select>
      </label>
      <label>
        {t('Into branch')}
        <input
          value={fields.base}
          spellCheck={false}
          onChange={(e) => set({ base: e.target.value })}
        />
      </label>
      <label className="ch-check">
        <input
          type="checkbox"
          checked={fields.draft}
          onChange={(e) => set({ draft: e.target.checked })}
        />
        {t('As a draft')}
      </label>
      <p className="ch-note">
        {t('Everyone who can see {repository} can read it.', { repository: fields.repository })}
      </p>
    </ActionForm>
  );
}

const CHECK: Record<GitHubCheck['state'], { sign: string; label: Phrase }> = {
  failed: { sign: '✕', label: 'failed' },
  pending: { sign: '…', label: 'running' },
  passed: { sign: '✓', label: 'passed' },
  skipped: { sign: '–', label: 'skipped' },
};

function Checks({
  checks,
  commit,
  head,
  onHandOver,
}: {
  checks: GitHubCheck[];
  commit?: string;
  head?: string;
  onHandOver: (check: GitHubCheck) => Promise<void>;
}): JSX.Element {
  const [reading, setReading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const count = (state: GitHubCheck['state']) =>
    checks.filter((check) => check.state === state).length;
  // Failures are what somebody has to do something about.
  const [all, setAll] = useState(false);
  const shown = all ? checks : checks.filter(({ state }) => state === 'failed');

  async function handOver(check: GitHubCheck): Promise<void> {
    setReading(check.id);
    setError(null);
    try {
      await onHandOver(check);
    } catch (cause) {
      setError(reasonOf(cause));
    } finally {
      setReading(null);
    }
  }

  return (
    <div className="ch-checks" role="group" aria-label={t('Checks')}>
      <div className="ch-section-head">
        <span role="status">
          {t('Checks: {failed} failed, {pending} running, {passed} passed', {
            failed: count('failed'),
            pending: count('pending'),
            passed: count('passed'),
          })}
        </span>
        <button type="button" className="ch-link" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('Only failed') : t('Show all')}
        </button>
      </div>
      {commit && head && commit !== head && (
        <p className="ch-note">
          {t('For {commit}, not for the last commit here.', { commit: commit.slice(0, 7) })}
        </p>
      )}
      <ul>
        {shown.map((check) => (
          <li key={check.id} className={check.state}>
            <span className="ch-check-sign" role="img" aria-label={t(CHECK[check.state].label)}>
              {CHECK[check.state].sign}
            </span>
            {check.url ? (
              <button
                type="button"
                className="ch-link"
                title={check.summary}
                onClick={() => void openUrl(check.url!)}
              >
                {check.name}
              </button>
            ) : (
              <span title={check.summary}>{check.name}</span>
            )}
            {check.state === 'failed' && (
              <button
                type="button"
                className="ch-btn"
                aria-label={t('Hand {check} to the agent', { check: check.name })}
                disabled={reading !== null}
                onClick={() => void handOver(check)}
              >
                {reading === check.id ? t('Reading its log…') : t('Hand to the agent')}
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p className="ch-note error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
