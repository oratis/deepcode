// DeepCode for a program of your own: sessions, turns, and who says yes.
// Published as `@oratis/deepcode/sdk`, so its types may only need the protocol's.
// Decision: docs/adr/0018-client-sdk.md

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  ProtocolClient,
  turnIdOf,
  type ApprovalDecision,
  type ApprovalRequestedEvent,
  type InitializeResult,
  type ProtocolClientConnection,
  type ProtocolEvent,
  type ThreadListEntry,
  type ThreadSnapshot,
  type TurnSnapshot,
  type UserInputRequestedEvent,
} from '@deepcode/protocol';

import { SpawnedAppServerConnection } from './client.js';

// Made by `DeepCode` only.
export type { Session, Turn };
export { ProtocolClient, WebConnection } from '@deepcode/protocol';
export type * from '@deepcode/protocol';

export interface DeepCodeOptions {
  /** DeepCode's data directory, with the settings and sessions. Default: `~/.deepcode`. */
  home?: string;
  /** Added to the environment of this program, for DeepCode and the commands it runs. */
  env?: Record<string, string>;
  /** Instead of a server of its own: another way to one, such as `WebConnection`. */
  connection?: ProtocolClientConnection;
}

export interface SendOptions {
  /** These three win over the settings, for this turn. */
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  mode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';
  /**
   * Called for what DeepCode may not do without asking. `always` also stores
   * `request.rule` for the project, if there is one. Without this the answer is no.
   */
  approve?: (request: ApprovalRequestedEvent) => ApprovalDecision | Promise<ApprovalDecision>;
  /** Called for a question of the model. Without this it is told that nobody answers. */
  answer?: (question: UserInputRequestedEvent) => string | Promise<string>;
  /** Stops the turn. */
  signal?: AbortSignal;
}

export interface TurnResult {
  status: 'completed' | 'interrupted' | 'failed';
  /** The last thing the model said. */
  text: string;
  /** Why it failed. */
  error?: string;
  /** All that is on record of the turn. */
  turn: TurnSnapshot;
}

const NO_ANSWER = 'Nobody can answer questions here. Decide, and say what you assumed.';

export class DeepCode {
  private constructor(
    /** For everything that has no method here. */
    readonly client: ProtocolClient,
    readonly capabilities: InitializeResult['capabilities'],
  ) {}

  /** Starts a server for this program. It ends with `close()`, or with the program. */
  static async start(options: DeepCodeOptions = {}): Promise<DeepCode> {
    const { home, env } = options;
    const entry = fileURLToPath(new URL('./cli.js', import.meta.url));
    const args = [entry, 'app-server', '--profile', 'sdk'];
    const client = new ProtocolClient(
      options.connection ?? new SpawnedAppServerConnection({ args, home, env }),
    );
    try {
      return new DeepCode(client, (await client.connect()).capabilities);
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  async newSession({ cwd }: { cwd: string }): Promise<Session> {
    return new Session(this.client, await this.client.request('thread/start', { cwd }));
  }

  /** Go on with a session, wherever it was begun. */
  async openSession(id: string): Promise<Session> {
    return new Session(this.client, await this.client.request('thread/resume', { threadId: id }));
  }

  /** The newest first. */
  async sessions({ cwd }: { cwd?: string } = {}): Promise<ThreadListEntry[]> {
    const { threads } = await this.client.request('thread/list');
    return cwd === undefined ? threads : threads.filter((thread) => thread.cwd === cwd);
  }

  /** Stops the turns that run, and the server. */
  close(): Promise<void> {
    return this.client.close();
  }
}

class Session {
  readonly id: string;
  readonly cwd: string;

  /** @internal */
  constructor(
    private readonly client: ProtocolClient,
    { id, cwd }: ThreadSnapshot,
  ) {
    this.id = id;
    this.cwd = cwd;
  }

  /** Everything that was said and done so far. */
  read(): Promise<ThreadSnapshot> {
    return this.client.request('thread/resume', { threadId: this.id });
  }

  /** Begins a turn. One at a time: another one before it ends is refused. */
  send(text: string, options: SendOptions = {}): Turn {
    return new Turn(this.client, this.id, text, options);
  }
}

/** Iterate over it for what happens, await `result` for the end, or do both. */
class Turn implements AsyncIterable<ProtocolEvent> {
  readonly result: Promise<TurnResult>;
  private readonly events: ProtocolEvent[] = [];
  private over = false;
  private waiting: Array<() => void> = [];
  private readonly started: Promise<TurnSnapshot>;

  /** @internal */
  constructor(
    private readonly client: ProtocolClient,
    private readonly threadId: string,
    text: string,
    private readonly options: SendOptions,
  ) {
    const { model, effort, mode, signal } = options;
    this.started = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      const input = { text, ...(model && { model }), ...(effort && { effort }) };
      return client.request('turn/start', { threadId, input: { ...input, ...(mode && { mode }) } });
    });
    this.result = this.follow();
    // Whoever only iterates gets the error there.
    this.result.catch(() => undefined);
  }

  /** Say something while it runs. False if it was too late for the model to read it. */
  async steer(text: string): Promise<boolean> {
    const { id: turnId } = await this.started;
    const params = { threadId: this.threadId, turnId, messageId: randomUUID(), text };
    return (await this.client.request('turn/steer', params)).accepted;
  }

  /** Done when nothing of it runs any more. */
  async stop(): Promise<void> {
    const { id: turnId } = await this.started;
    await this.client.request('turn/interrupt', { threadId: this.threadId, turnId });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ProtocolEvent> {
    for (let next = 0; ; next++) {
      while (next >= this.events.length) {
        if (this.over) return void (await this.result);
        await new Promise<void>((resolve) => this.waiting.push(resolve));
      }
      yield this.events[next]!;
    }
  }

  private wake(): void {
    for (const resume of this.waiting.splice(0)) resume();
  }

  private async follow(): Promise<TurnResult> {
    const { client, threadId } = this;
    const { signal } = this.options;
    let turnId: string | undefined;
    // What comes before we know the name of the turn.
    const early: ProtocolEvent[] = [];
    let end!: (turn: TurnSnapshot) => void;
    let fail!: (error: unknown) => void;
    const ended = new Promise<TurnSnapshot>((resolve, reject) => {
      end = resolve;
      fail = reject;
    });
    ended.catch(() => undefined);
    const take = (event: ProtocolEvent): void => {
      if (turnIdOf(event) !== turnId) return;
      this.events.push(event);
      this.wake();
      if (event.type === 'approval.requested' || event.type === 'user-input.requested')
        this.respond(event).catch(fail);
      if (
        event.type === 'turn.completed' ||
        event.type === 'turn.interrupted' ||
        event.type === 'turn.failed'
      )
        end(event.turn);
    };
    const stopListening = client.subscribe((event) => {
      if (turnId === undefined) early.push(event);
      else take(event);
    });
    const stopWatching = client.subscribeDisconnect(fail);
    // The turn says itself how it ended, also if stopping takes longer than a request may.
    const abort = (): void => void this.stop().catch(() => undefined);
    try {
      turnId = (await this.started).id;
      early.forEach(take);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      return resultOf(await ended);
    } catch (error) {
      // Our side went wrong, so nobody is there to answer what it asks next.
      if (turnId !== undefined)
        await client.request('turn/interrupt', { threadId, turnId }).catch(() => undefined);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      stopListening();
      stopWatching();
      this.over = true;
      this.wake();
    }
  }

  private async respond(event: ApprovalRequestedEvent | UserInputRequestedEvent): Promise<void> {
    const { threadId, turnId, requestId } = event;
    const { approve, answer } = this.options;
    if (event.type === 'approval.requested') {
      const { rule } = event;
      const said = (await approve?.(event)) ?? 'deny';
      // What is not one of the three words is not a yes either.
      const decision = said === 'allow' || said === 'always' ? said : 'deny';
      await this.client
        .request('approval/respond', { threadId, turnId, requestId, decision, rule })
        .catch(tooLate);
    } else {
      const said = (await answer?.(event)) || NO_ANSWER;
      await this.client
        .request('user-input/respond', { threadId, turnId, requestId, answer: said })
        .catch(tooLate);
    }
  }
}

/** The turn can have ended while somebody was thinking. */
const tooLate = (): void => undefined;

function resultOf(turn: TurnSnapshot): TurnResult {
  const said = turn.items.flatMap(({ type, payload }) => {
    if (type !== 'assistant_message') return [];
    const { content } = payload.message as { content: Array<{ type: string; text?: string }> };
    const text = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
    return text ? [text] : [];
  });
  const failure = turn.items
    .filter(({ type, payload }) => type === 'error' && payload.severity !== 'warning')
    .at(-1);
  return {
    status: turn.status as TurnResult['status'],
    text: said.at(-1) ?? '',
    ...(turn.status === 'failed' && {
      error: String(failure?.payload.message ?? 'The turn failed.'),
    }),
    turn,
  };
}
