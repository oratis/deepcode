// What a session has running next to its conversation: open shells, commands in
// the background, sub-agents. Core keeps those of one session; this knows which
// session, and when that is over.
// Decisions: docs/adr/0010-owned-background-work.md, docs/adr/0024-background-jobs.md

import { sep } from 'node:path';

import { ShellRegistry, TaskManager } from '@deepcode/core';
import type {
  Job,
  JobsListResult,
  JobsOutputResult,
  JobsStopResult,
  ProtocolRequest,
} from '@deepcode/protocol';

import { requiredId } from './request-params.js';

/** What the turns of one session share. */
export interface SessionWork {
  shells: ShellRegistry;
  tasks: TaskManager;
}

/** Pass this class to a host to keep shells and commands there between turns, and to serve `jobs/*`. */
export class SessionJobs {
  readonly #sessions = new Map<string, SessionWork>();

  constructor(private readonly changed: (threadId: string) => void) {}

  /** For a turn of this session. */
  of(threadId: string): SessionWork {
    let work = this.#sessions.get(threadId);
    if (!work) {
      const onChange = (): void => this.changed(threadId);
      const noTurn = (): never => {
        throw new Error('A sub-agent belongs to a turn.');
      };
      work = {
        shells: new ShellRegistry({ onChange }),
        tasks: new TaskManager(noTurn, { onChange }),
      };
      this.#sessions.set(threadId, work);
    }
    return work;
  }

  async handle({
    method,
    params,
  }: ProtocolRequest): Promise<JobsListResult | JobsOutputResult | JobsStopResult> {
    if (method === 'jobs/list') {
      const only = params?.threadId === undefined ? undefined : requiredId(params, 'threadId');
      const jobs = [...this.#sessions]
        .filter(([threadId]) => only === undefined || threadId === only)
        .flatMap(([threadId, work]) => jobsOf(threadId, work))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      return { jobs };
    }
    const work = this.#sessions.get(requiredId(params, 'threadId'));
    const id = requiredId(params, 'jobId');
    if (method === 'jobs/output') {
      const output = work?.tasks.progress(id) ?? (await work?.shells.output(id));
      return output ? { output } : {};
    }
    const stopped =
      ((await work?.tasks.stopRun(id)) || (await work?.shells.close(id, 'the user closed it'))) ??
      false;
    return { stopped };
  }

  /** The session is gone. */
  async forget(threadId: string): Promise<void> {
    await this.#sessions.get(threadId)?.shells.closeAll('the session was closed');
    this.#sessions.delete(threadId);
  }

  /** The conversation went back to before that time, so nobody knows these any more. */
  async takeBack(threadId: string, since: string): Promise<void> {
    await this.#sessions
      .get(threadId)
      ?.shells.closeUsedSince(Date.parse(since), 'the turn that used it was taken back');
  }

  /** Nothing may run in this folder any more, whichever session it belongs to. */
  async leave(folder: string): Promise<void> {
    const inside = ({ cwd }: { cwd: string }): boolean =>
      cwd === folder || cwd.startsWith(folder + sep);
    await Promise.all(
      [...this.#sessions.values()].flatMap(({ shells }) =>
        [...shells.list(), ...shells.commands()]
          .filter(inside)
          .map(({ id }) => shells.close(id, 'its workspace was archived')),
      ),
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.#sessions.keys()].map((threadId) => this.forget(threadId)));
  }
}

function jobsOf(threadId: string, { shells, tasks }: SessionWork): Job[] {
  return [
    ...shells.list().map((shell): Job => ({
      ...{ threadId, id: shell.id, kind: 'shell', cwd: shell.cwd },
      state: shell.busy ? 'running' : 'idle',
      ...(shell.lastCommand !== undefined && { title: shell.lastCommand }),
      startedAt: shell.lastStartedAt ?? shell.openedAt,
      ...(!shell.busy && { endedAt: shell.lastUsedAt }),
    })),
    ...shells.commands().map(({ id, command, cwd, startedAt, ...run }): Job => ({
      ...{ threadId, id, kind: 'command', title: command, cwd, startedAt },
      state: !run.endedAt ? 'running' : run.stopped ? 'stopped' : run.exitCode ? 'failed' : 'done',
      ...(run.endedAt && { endedAt: run.endedAt }),
      ...(run.url && { url: run.url }),
      ...(!run.stopped && typeof run.exitCode === 'number' && { exitCode: run.exitCode }),
    })),
    ...tasks.runs().map(({ id, description, status, background, ...run }): Job => ({
      ...{ threadId, id, kind: 'agent', title: description },
      state: status === 'completed' ? 'done' : status,
      startedAt: run.startedAt,
      ...(run.endedAt && { endedAt: run.endedAt }),
      ...(!background && { awaited: true }),
    })),
  ];
}
