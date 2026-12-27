// Shells that stay open between the turns of a session. The registry in core
// keeps one session's; this one knows which session, and when that is over.
// Decision: docs/adr/0010-owned-background-work.md

import { sep } from 'node:path';

import { ShellRegistry } from '@deepcode/core';
import type { ProtocolRequest, ShellsCloseResult, ShellsListResult } from '@deepcode/protocol';

import { requiredId } from './request-params.js';

/** Pass this class to a host to keep shells open there, and to serve `shells/*`. */
export class SessionShells {
  readonly #sessions = new Map<string, ShellRegistry>();

  constructor(private readonly changed: (threadId: string) => void) {}

  /** For a turn of this session. */
  of(threadId: string): ShellRegistry {
    let shells = this.#sessions.get(threadId);
    if (!shells) {
      shells = new ShellRegistry({ onChange: () => this.changed(threadId) });
      this.#sessions.set(threadId, shells);
    }
    return shells;
  }

  async handle({ method, params }: ProtocolRequest): Promise<ShellsListResult | ShellsCloseResult> {
    const shells = this.#sessions.get(requiredId(params, 'threadId'));
    if (method === 'shells/list') return { shells: shells?.list() ?? [] };
    const shellId = requiredId(params, 'shellId');
    return { closed: (await shells?.close(shellId, 'the user closed it')) ?? false };
  }

  /** The session is gone. */
  async forget(threadId: string): Promise<void> {
    await this.#sessions.get(threadId)?.closeAll('the session was closed');
    this.#sessions.delete(threadId);
  }

  /** The conversation went back to before that time, so nobody knows these any more. */
  async takeBack(threadId: string, since: string): Promise<void> {
    await this.#sessions
      .get(threadId)
      ?.closeUsedSince(Date.parse(since), 'the turn that used it was taken back');
  }

  /** Nothing may run in this folder any more, whichever session it belongs to. */
  async leave(folder: string): Promise<void> {
    const inside = (cwd: string): boolean => cwd === folder || cwd.startsWith(folder + sep);
    await Promise.all(
      [...this.#sessions.values()].flatMap((shells) =>
        shells
          .list()
          .filter(({ cwd }) => inside(cwd))
          .map(({ id }) => shells.close(id, 'its workspace was archived')),
      ),
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.#sessions.keys()].map((threadId) => this.forget(threadId)));
  }
}
