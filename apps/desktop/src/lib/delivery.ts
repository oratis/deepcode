// Commits, pushes and pull requests of the thread on screen: what was last read
// about them, and the requests. Framework-free, so that late answers and
// changes of thread can be tested; use-delivery.ts binds it to React.
//
// Every request names what the user was looking at when confirming it. The
// server compares that with what is there and refuses if it is something else.

import type {
  ChangesCommitParams,
  ChangesCommitResult,
  ChangesGitHubResult,
  ChangesPullRequestParams,
  ChangesPushParams,
  ChangesRemote,
  ChangesStatusResult,
} from '@deepcode/protocol';
import { reasonOf } from './errors.js';
import type { ChangesCalls, DesktopProtocolAgent } from './protocol-agent.js';

type Request = DesktopProtocolAgent['changes'];

export interface DeliveryState {
  /** `null` until read, or where the server does not serve it. */
  status: ChangesStatusResult | null;
  github: ChangesGitHubResult | null;
  githubLoading: boolean;
  error: string | null;
  githubError: string | null;
}

const EMPTY: DeliveryState = {
  status: null,
  github: null,
  githubLoading: false,
  error: null,
  githubError: null,
};

export class Delivery {
  private state = EMPTY;
  private readonly listeners = new Set<() => void>();
  private threadId: string | null = null;
  private readings = { status: 0, github: 0 };

  constructor(private readonly request: Request) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): DeliveryState => this.state;

  /** Answers for the thread before are ignored from here on. */
  show(threadId: string | null): void {
    if (threadId === this.threadId) return;
    this.threadId = threadId;
    this.readings.status++;
    this.readings.github++;
    this.set(EMPTY);
  }

  async refresh(): Promise<void> {
    const { threadId } = this;
    if (!threadId) return;
    const reading = ++this.readings.status;
    const current = () => reading === this.readings.status;
    try {
      const status = await this.request('changes/status', threadId, {});
      if (current()) this.set({ ...this.state, status, error: null });
    } catch (error) {
      if (current()) this.set({ ...this.state, error: reasonOf(error) });
    }
  }

  async refreshGitHub(): Promise<void> {
    const { threadId } = this;
    const remote = gitHubRemote(this.state.status);
    if (!threadId || !remote) return;
    const reading = ++this.readings.github;
    const current = () => reading === this.readings.github;
    this.set({ ...this.state, githubLoading: true });
    try {
      const github = await this.request('changes/github', threadId, { remote: remote.name });
      if (current()) this.set({ ...this.state, github, githubLoading: false, githubError: null });
    } catch (error) {
      if (current())
        this.set({ ...this.state, githubLoading: false, githubError: reasonOf(error) });
    }
  }

  commit(request: Omit<ChangesCommitParams, 'threadId'>): Promise<ChangesCommitResult> {
    return this.act('changes/commit', request);
  }

  async push(request: Omit<ChangesPushParams, 'threadId'>): Promise<void> {
    await this.act('changes/push', request);
    void this.refreshGitHub();
  }

  async openPullRequest(
    request: Omit<ChangesPullRequestParams, 'threadId'>,
  ): Promise<{ number: number; url: string }> {
    const opened = await this.act('changes/pull-request', request);
    void this.refreshGitHub();
    return opened;
  }

  checkLog(repository: string, checkId: string) {
    const remote = gitHubRemote(this.state.status);
    if (!this.threadId || !remote) return Promise.reject(new Error('No remote'));
    return this.request('changes/check-log', this.threadId, {
      remote: remote.name,
      repository,
      checkId,
    });
  }

  private async act<M extends keyof ChangesCalls>(
    method: M,
    params: ChangesCalls[M][0],
  ): Promise<ChangesCalls[M][1]> {
    if (!this.threadId) throw new Error('No session');
    try {
      return await this.request(method, this.threadId, params);
    } finally {
      // Whatever came of it, what is there now may be different.
      await this.refresh();
    }
  }

  private set(state: DeliveryState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

/** Where the branch is, or would be, on GitHub. */
export function gitHubRemote(status: ChangesStatusResult | null): ChangesRemote | undefined {
  const candidates = status?.remotes.filter(({ repository }) => repository !== undefined) ?? [];
  return candidates.find(({ tip }) => tip !== undefined) ?? candidates[0];
}

/** Whether to ask GitHub unasked: only about a branch that has been pushed there. */
export function isOnGitHub(status: ChangesStatusResult | null): boolean {
  const remote = gitHubRemote(status);
  return remote?.host === 'github.com' && remote.tip !== undefined;
}

/** How many commits a push to `remote` would add there. */
export function unpushed(status: ChangesStatusResult, remote: ChangesRemote): number {
  return remote.tip === undefined ? status.ahead : remote.ahead;
}

export function branchTitle(status: ChangesStatusResult): string {
  // One commit says it itself. For several, the first one is the closest.
  const subject = status.ahead <= 50 ? status.commits.at(-1)?.subject : undefined;
  return subject || (status.branch ?? '').replace(/^.*\//, '').replace(/[-_]+/g, ' ');
}
