// The jobs panel: shells, commands in the background and sub-agents of the
// session on screen, and what still runs in the others. Each can be read and
// ended alone, without stopping the agent.
// Decision: docs/adr/0024-background-jobs.md

import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { Job, JobKind } from '@deepcode/protocol';

import { reasonOf } from '../lib/errors.js';
import { t, type Phrase } from '../lib/i18n.js';
import { addressOf, groupJobs, isOn, jobStatus, plainOutput } from '../lib/jobs.js';
import { sessionTitle } from '../lib/session-navigation.js';
import type { Jobs } from '../lib/use-host.js';
import { useSessionList } from '../lib/use-session-list.js';
import { AddressLink } from './AddressLink.js';
import './jobs.css';

const OUTPUT_POLL_MS = 1_500;

const KINDS: Record<JobKind, Phrase> = {
  shell: 'Shell',
  command: 'Command',
  agent: 'Sub-agent',
};

interface JobsPanelProps {
  jobs: Jobs;
  threadId: string | null;
  onOpen: (threadId: string) => void;
  onCollapse: () => void;
}

export function JobsPanel({ jobs, threadId, onOpen, onCollapse }: JobsPanelProps): JSX.Element {
  const { here, elsewhere, ended } = groupJobs(jobs.list, threadId);
  const now = useNow([...here, ...elsewhere].some(({ state }) => state === 'running'));
  const row = (job: Job): JSX.Element => (
    <JobRow key={`${job.threadId} ${job.id}`} job={job} now={now} onStop={jobs.stop} />
  );
  return (
    <aside className="inspector jobs-panel" aria-label={t('Jobs')} data-testid="jobs-panel">
      <div className="inspector-head">
        <span className="inspector-title">{t('Jobs')}</span>
        <button
          type="button"
          className="rail-btn"
          aria-label={t('Collapse jobs')}
          title={t('Collapse')}
          onClick={onCollapse}
        >
          ›
        </button>
      </div>
      {jobs.error && (
        <div className="ch-error" role="alert">
          {t('Could not refresh: {error}', { error: jobs.error })}
        </div>
      )}
      {here.length + elsewhere.length + ended.length === 0 && !jobs.error && (
        <p className="jobs-note">
          {t(
            'Nothing runs in the background. Shells, commands and sub-agents that the agent starts are shown here, with what they write.',
          )}
        </p>
      )}
      {here.length > 0 && (
        <section aria-label={t('This session')}>
          <h3 className="jobs-heading">{t('This session')}</h3>
          <ul className="jobs-list">{here.map(row)}</ul>
          {here.some(({ kind }) => kind !== 'agent') && (
            <p className="jobs-note">
              {t(
                'Shells and commands go on between turns. They end when you end them, stop a turn that used them, delete the session or quit DeepCode. A shell also closes after half an hour without a command.',
              )}
            </p>
          )}
        </section>
      )}
      {elsewhere.length > 0 && <Elsewhere jobs={elsewhere} row={row} onOpen={onOpen} />}
      {ended.length > 0 && (
        <section aria-label={t('Ended')}>
          <h3 className="jobs-heading">{t('Ended')}</h3>
          <ul className="jobs-list">{ended.map(row)}</ul>
        </section>
      )}
    </aside>
  );
}

/** By session, with a way to go there. */
function Elsewhere({
  jobs,
  row,
  onOpen,
}: {
  jobs: readonly Job[];
  row: (job: Job) => JSX.Element;
  onOpen: (threadId: string) => void;
}): JSX.Element {
  const threads = [...new Set(jobs.map(({ threadId }) => threadId))];
  const { sessions } = useSessionList(threads.join(' '));
  return (
    <section aria-label={t('Other sessions')}>
      <h3 className="jobs-heading">{t('Other sessions')}</h3>
      {threads.map((id) => {
        const session = sessions.find((one) => one.id === id);
        return (
          <div key={id} className="jobs-session">
            <button type="button" className="ch-link" onClick={() => onOpen(id)}>
              {session ? sessionTitle(session) : t('Open session')}
            </button>
            <ul className="jobs-list">{jobs.filter((job) => job.threadId === id).map(row)}</ul>
          </div>
        );
      })}
    </section>
  );
}

function JobRow({
  job,
  now,
  onStop,
}: {
  job: Job;
  now: number;
  onStop: Jobs['stop'];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const output = useId();
  const on = isOn(job);
  const name = job.title || job.cwd || job.id;
  const address = addressOf(job);

  async function stop(): Promise<void> {
    setStopping(true);
    setError(null);
    try {
      await onStop(job);
    } catch (cause) {
      setError(reasonOf(cause));
    } finally {
      setStopping(false);
    }
  }

  return (
    <li className={`job ${job.state}`}>
      <div className="job-title" title={job.cwd ? `${job.cwd}\n${job.title ?? ''}` : job.title}>
        {job.kind === 'agent' ? name : <code>{name}</code>}
      </div>
      <div className="job-meta">
        {t(KINDS[job.kind])} · {jobStatus(job, now)}
        {job.awaited && on && ` · ${t('the agent waits for it')}`}
      </div>
      {address && (
        <div className="job-address">
          <AddressLink address={address} />
        </div>
      )}
      <div className="job-actions">
        <button
          type="button"
          className="ch-btn"
          aria-expanded={open}
          aria-controls={open ? output : undefined}
          aria-label={t('Output of {name}', { name })}
          onClick={() => setOpen(!open)}
        >
          {open ? t('Hide output') : t('Output')}
        </button>
        {on && (
          <button
            type="button"
            className="ch-btn"
            disabled={stopping}
            aria-label={
              job.kind === 'shell' ? t('Close {name}', { name }) : t('Stop {name}', { name })
            }
            title={job.kind === 'shell' ? t('Ends everything that runs in this shell') : undefined}
            onClick={() => void stop()}
          >
            {job.kind === 'shell' ? t('Close') : t('Stop')}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {open && <Output id={output} job={job} />}
    </li>
  );
}

/** Follows what is written, unless the user scrolled up to read. */
function Output({ id, job }: { id: string; job: Job }): JSX.Element {
  const { threadId, id: jobId } = job;
  const on = isOn(job);
  const [read, setRead] = useState<{ text: string; cut: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const follows = useRef(true);
  useEffect(() => {
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async (): Promise<void> => {
      try {
        const { output } = await window.deepcode.jobs.output({ threadId, jobId });
        if (over) return;
        setRead(output ? { text: plainOutput(output.text), cut: output.cut } : null);
        setError(output ? null : t('It is not kept any more.'));
      } catch (cause) {
        if (over) return;
        setError(reasonOf(cause));
      }
      if (on) timer = setTimeout(() => void next(), OUTPUT_POLL_MS);
    };
    void next();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [threadId, jobId, on, job.startedAt]);
  useLayoutEffect(() => {
    if (box.current && follows.current) box.current.scrollTop = box.current.scrollHeight;
  }, [read?.text]);
  return (
    <div id={id} className="job-output">
      {read?.cut && <p className="jobs-note">{t('Only the end is shown.')}</p>}
      {read && (
        <pre
          ref={box}
          tabIndex={0}
          aria-label={t('Output')}
          onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
            follows.current = scrollHeight - scrollTop - clientHeight < 24;
          }}
        >
          {read.text.replace(/^\s*\n/, '').trimEnd() || t('Nothing written yet.')}
        </pre>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/** Every second while something runs. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
