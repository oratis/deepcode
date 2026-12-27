// Every open conversation, and which one is on screen.
//
// Turns in several threads run at the same time. Each event is applied to the
// conversation whose thread it names, whether or not that conversation is
// visible, so switching away loses nothing and switching back needs no replay.
// Which conversation is active decides only what is drawn: a send, a Stop and
// an approval always go to the conversation they were issued from.
//
// Framework-free so the interleavings can be tested directly; use-sessions.ts
// binds it to React.

import { t } from './i18n.js';
import {
  allTurns,
  undoableRewind,
  type AttentionItem,
  type RewindFile,
  type RewindPlanResult,
  type ThreadSnapshot,
} from '@deepcode/protocol';
import {
  conversationStatus,
  emptyConversation,
  interactionFromAttention,
  interactionFromPending,
  PAYMENT_ACTION,
  type QueuedMessage,
  reduceConversation,
  reopenedMode,
  withInteraction,
  withMessages,
  withNote,
  type AgentEvt,
  type Conversation,
  type ConversationStatus,
  type Interaction,
} from './conversation.js';
import { reasonOf } from './errors.js';
import type { DesktopProtocolAgent, ThreadActivity } from './protocol-agent.js';
import { REVIEW_KEY } from './review-comments.js';
import {
  storedToMsgs,
  threadReviewItems,
  threadToMsgs,
  type Msg,
  type StoredLine,
} from './repl-stream.js';
import { MODES, type AgentMode } from './slash-commands.js';
import { spentBy } from './spend.js';

/** The calls the store makes, in the shape of `window.deepcode`. */
export interface SessionHost {
  agent: {
    createSession(args: { cwd: string }): Promise<{ sessionId: string }>;
    start(args: {
      sessionId: string;
      userMessage: string;
      mode?: string;
      model?: string;
      effort?: string;
    }): Promise<{ turnId: string }>;
    abort(args: { turnId: string }): Promise<boolean>;
    steer(args: { turnId: string; messageId: string; text: string }): Promise<boolean>;
    approve(args: {
      requestId: string;
      decision: 'allow' | 'deny' | 'always';
      rule?: string;
      threadId: string;
      turnId: string;
    }): Promise<void>;
    answer(args: {
      requestId: string;
      answer: string;
      threadId: string;
      turnId: string;
    }): Promise<void>;
  };
  sessions: {
    resume(args: { id: string }): Promise<{
      history: unknown[];
      thread?: unknown;
      activity?: ThreadActivity;
    }>;
    rewind: DesktopProtocolAgent['rewind'];
  };
}

export interface SessionsState {
  readonly conversations: Readonly<Record<string, Conversation>>;
  readonly activeKey: string | null;
  /** Moves when the session index is worth re-reading: a thread appeared, got its name, or a turn ended. */
  readonly revision: number;
}

export type SessionStatuses = Record<string, ConversationStatus>;

/**
 * Idle conversations kept in memory. Beyond this the least recently opened one
 * is dropped and read from the server when next opened; one with a running
 * turn, unsent or queued text or an unread ending never is.
 */
const IDLE_KEPT = 20;
const SETTLED_KEPT = 200;
const MODE_KEY = 'deepcode.session.mode.';

export class SessionStore {
  private state: SessionsState = { conversations: {}, activeKey: null, revision: 0 };
  private readonly listeners = new Set<() => void>();
  private sequence = 0;
  private openRequest = 0;
  /** Most recently opened last. */
  private recency: string[] = [];
  /** Requests answered here, so an older queue reading cannot bring one back. */
  private readonly settled = new Set<string>();
  /** Threads that are being made, by conversation. */
  private readonly binding = new Map<string, Promise<string>>();

  /**
   * `host` is read at call time: `window.deepcode` is installed at startup.
   * `storage` outlives the window, for modes chosen after a session's last turn.
   */
  constructor(
    private readonly host: () => SessionHost,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): SessionsState => this.state;

  active(): Conversation | undefined {
    return this.state.activeKey ? this.state.conversations[this.state.activeKey] : undefined;
  }

  byThread(threadId: string): Conversation | undefined {
    return Object.values(this.state.conversations).find((c) => c.threadId === threadId);
  }

  // ── Events ──────────────────────────────────────────────────────────────

  receive(event: AgentEvt): void {
    const conversation = this.byThread(event.threadId);
    if (!conversation) return;
    let changed = false;
    this.update(conversation.key, (current) => {
      const next = reduceConversation(current, event);
      changed = next !== current;
      if (event.kind !== 'turn_done' || next === current || this.state.activeKey === next.key) {
        return next;
      }
      return { ...next, unseen: unseenOutcome(event.stopReason) };
    });
    if (event.kind !== 'turn_done') return;
    this.bump();
    // The opening of this turn was missed; now that it is over the server has
    // all of it.
    if (conversation.partial) void this.refresh(conversation.key);
    if (changed) this.sendNext(conversation.key);
  }

  /** The server was replaced: ask the new one what became of the running turns. */
  reconnected(): void {
    for (const { key, busy, threadId } of Object.values(this.state.conversations)) {
      if (busy && threadId) void this.refresh(key);
    }
  }

  /** Show requests this renderer never heard about, e.g. asked before a reload. */
  hydrate(items: readonly AttentionItem[]): void {
    for (const item of items) {
      const interaction = interactionFromAttention(item);
      const conversation = interaction && this.byThread(item.threadId);
      if (!conversation || conversation.activeTurnId !== item.turnId) continue;
      if (this.settled.has(interaction.requestId)) continue;
      this.update(conversation.key, (current) => withInteraction(current, interaction));
    }
  }

  // ── Which conversation is on screen ─────────────────────────────────────

  /**
   * Show an empty conversation in `cwd`. Coming back to an unsent one finds it
   * as it was left, text and all, unless `fresh` asks for a clean slate.
   */
  startDraft({ cwd, draft, fresh }: { cwd: string; draft?: string; fresh?: boolean }): string {
    this.openRequest++; // A session still being read must not take the screen back.
    const current = this.active();
    const unsent = Object.values(this.state.conversations).filter(
      (c) => isUnsent(c) && c.cwd === cwd && (c !== current || c.messages.length === 0),
    );
    const reusable = unsent.find((c) => c === current) ?? unsent[0];
    if (reusable && !fresh) {
      if (draft) this.edit(reusable.key, { draft });
      this.activate(reusable.key);
      return reusable.key;
    }
    const conversation = emptyConversation(`c${++this.sequence}`, cwd);
    this.put({ ...conversation, draft: draft ?? '' });
    this.activate(conversation.key);
    return conversation.key;
  }

  /**
   * Show a thread. One already here appears at once, exactly as it stands. One
   * that is not is read first, and the current conversation stays put if that
   * fails. False when a later `open` overtook this one.
   */
  async open(threadId: string, fallbackCwd = ''): Promise<boolean> {
    const request = ++this.openRequest;
    const known = this.byThread(threadId);
    if (known) {
      this.activate(known.key);
      void this.refresh(known.key);
      return true;
    }
    const snapshot = await this.read(threadId);
    if (request !== this.openRequest) return false;
    const loaded = this.byThread(threadId);
    if (loaded) {
      this.activate(loaded.key);
      return true;
    }
    const base = emptyConversation(`c${++this.sequence}`, fallbackCwd);
    const leftIn = this.modeLeft(threadId, snapshot.thread);
    const conversation = fromSnapshot(
      { ...base, leftIn, mode: reopenedMode(base.mode, leftIn) },
      threadId,
      snapshot,
    );
    this.put(conversation);
    this.activate(conversation.key);
    if (conversation.partial && !conversation.busy) void this.refresh(conversation.key);
    return true;
  }

  /** Forget a thread that was archived or deleted. */
  remove(threadId: string): void {
    this.storage.removeItem(MODE_KEY + threadId);
    this.storage.removeItem(REVIEW_KEY + threadId);
    const conversation = this.byThread(threadId);
    if (conversation) this.drop([conversation.key]);
  }

  // ── What the user does in one ───────────────────────────────────────────

  edit(
    key: string,
    patch: Partial<Pick<Conversation, 'draft' | 'model' | 'mode' | 'effort'>>,
  ): void {
    this.update(key, (current) => ({
      ...current,
      ...patch,
      configured:
        current.configured ||
        patch.model !== undefined ||
        patch.mode !== undefined ||
        patch.effort !== undefined,
    }));
    if (patch.mode) this.recordMode(key);
  }

  /** Apply the settings defaults, unless this conversation already has a choice. */
  configure(key: string, defaults: Partial<Pick<Conversation, 'model' | 'mode' | 'effort'>>): void {
    this.update(key, (current) =>
      current.configured
        ? current
        : {
            ...current,
            ...defaults,
            mode: reopenedMode(defaults.mode ?? current.mode, current.leftIn),
            configured: true,
          },
    );
  }

  /** A turn stores the mode it ran in; this is for one chosen since. */
  private recordMode(key: string): void {
    const { threadId, mode, turnIds } = this.state.conversations[key] ?? {};
    if (!threadId) return;
    try {
      this.storage.setItem(MODE_KEY + threadId, JSON.stringify({ mode, after: turnIds!.at(-1) }));
    } catch {
      // Full. The session itself goes on in the mode it shows.
    }
  }

  /** The mode last chosen in a thread or, if a later turn ran elsewhere, that turn's. */
  private modeLeft(threadId: string, thread?: ThreadSnapshot): AgentMode | null {
    let chosen = null as { mode?: unknown; after?: string } | null;
    try {
      chosen = JSON.parse(this.storage.getItem(MODE_KEY + threadId) ?? 'null') as typeof chosen;
    } catch {
      // Damaged. The turns still say which mode was used.
    }
    let left = chosen?.mode;
    for (const turn of [...(thread?.turns ?? [])].reverse()) {
      if (turn.id === chosen?.after) break;
      const input = turn.items.find(({ type }) => type === 'user_message')?.payload;
      // A review action carries none. What another session sent, or a goal, says
      // nothing about the messages of the user.
      if (!input?.mode || input.from || input.goal) continue;
      left = input.mode;
      break;
    }
    return MODES.find((mode) => mode === left) ?? null;
  }

  /** Half-written reply to a question. */
  editAnswer(key: string, requestId: string, patch: { choices?: string[]; answer?: string }): void {
    this.updateInteraction(key, requestId, (interaction) =>
      interaction.kind === 'question' ? { ...interaction, ...patch } : interaction,
    );
  }

  note(key: string, text: string, level?: 'error'): void {
    this.update(key, (current) => withNote(current, text, level));
  }

  /** Echo a composer line that is handled here rather than sent to the model. */
  echo(key: string, text: string): void {
    this.update(key, (current) => ({
      ...current,
      messages: [...current.messages, { role: 'user', text }],
    }));
  }

  /** Send now or, while a turn runs, once it has completed; or into it, if `steer`. */
  async submit(key: string, text: string, { steer = false } = {}): Promise<boolean> {
    const conversation = this.state.conversations[key];
    if (!conversation) return false;
    if (isFree(conversation)) return this.send(key, text);
    const message = { id: `q${++this.sequence}`, text };
    this.update(key, (current) => ({ ...current, draft: '', queue: [...current.queue, message] }));
    if (steer) await this.steer(key, message.id);
    return true;
  }

  /**
   * Give a queued message to the turn under way. It stays in the queue until the
   * turn has read it: one that ends before leaves it to a turn of its own.
   */
  async steer(key: string, id: string): Promise<void> {
    const conversation = this.state.conversations[key];
    const message = conversation?.queue.find((queued) => queued.id === id);
    const turnId = conversation?.activeTurnId;
    if (!message || message.given || !turnId || conversation.cancelling) return;
    const mark = (given: boolean): void =>
      this.update(key, (current) => ({
        ...current,
        queue: current.queue.map((queued) => (queued.id === id ? { ...queued, given } : queued)),
      }));
    mark(true);
    try {
      const { text } = message;
      if (await this.host().agent.steer({ turnId, messageId: id, text })) return;
      mark(false);
      // Unless it is just over, and the message on its way as the next one.
      if (this.state.conversations[key]?.activeTurnId === turnId)
        this.update(key, (current) =>
          withNote(current, t('This turn takes no messages. Yours is sent after it.')),
        );
    } catch (error) {
      mark(false);
      this.update(key, (current) =>
        withNote(
          current,
          `✕ ${t('This turn did not take the message: {reason}', { reason: reasonOf(error) })}`,
          'error',
        ),
      );
    }
  }

  /**
   * Send a message that was not written in the composer, whose text stays. It
   * takes its turn behind messages that are waiting already.
   */
  handOver(key: string, text: string): boolean {
    if (!this.state.conversations[key]) return false;
    const message = { id: `q${++this.sequence}`, text };
    this.update(key, (current) => ({ ...current, queue: [...current.queue, message] }));
    if (this.state.conversations[key]!.interactions.length === 0) this.sendNext(key);
    return true;
  }

  /** Go on with a paused queue: now, or once the running turn has completed. */
  resumeQueue(key: string): void {
    this.update(key, (current) => ({ ...current, queuePaused: false }));
    this.sendNext(key);
  }

  /** Take a message out of the queue, back into the composer if `edit`. */
  unqueue(key: string, id: string, { edit = false } = {}): void {
    this.update(key, (current) => {
      const message = current.queue.find((queued) => queued.id === id);
      if (!message || message.given) return current; // Sent just now, or with the turn.
      const queue = current.queue.filter((queued) => queued !== message);
      return {
        ...current,
        queue,
        queuePaused: current.queuePaused && queue.length > 0,
        draft: edit ? [message.text, current.draft].filter(Boolean).join('\n') : current.draft,
      };
    });
  }

  private sendNext(key: string): void {
    const conversation = this.state.conversations[key];
    const next = conversation?.queue[0];
    if (!next || conversation.queuePaused || conversation.busy || conversation.rewinding) return;
    this.update(key, (current) => ({ ...current, queue: current.queue.slice(1) }));
    void this.send(key, next.text, next);
  }

  /** Its thread on the server, which it may not have yet. */
  threadOf(key: string): Promise<string> {
    const known = this.binding.get(key);
    if (known) return known;
    const { threadId, cwd } = this.state.conversations[key]!;
    if (threadId) return Promise.resolve(threadId);
    const bound = this.host()
      .agent.createSession({ cwd })
      .then(({ sessionId }) => {
        this.update(key, (current) => ({ ...current, threadId: sessionId }));
        this.recordMode(key);
        this.bump();
        return sessionId;
      })
      .finally(() => this.binding.delete(key));
    this.binding.set(key, bound);
    return bound;
  }

  /**
   * Start a turn. False when this conversation cannot take one now. A message
   * from the queue leaves the composer alone, and returns to the queue if the
   * turn does not start.
   */
  async send(
    key: string,
    text: string,
    queued?: QueuedMessage,
    /** For this turn only. The conversation keeps its own. */
    inMode?: AgentMode,
  ): Promise<boolean> {
    const conversation = this.state.conversations[key];
    if (!conversation || !isFree(conversation)) return false;
    const sent: Msg = { role: 'user', text };
    this.update(key, (current) => ({
      ...current,
      messages: [...current.messages, sent],
      // Unless it was not written there.
      draft: queued || (inMode && current.draft.trim() !== text) ? current.draft : '',
      busy: true,
      activeTurnId: null,
      outcome: 'Starting',
    }));
    try {
      // Bound before the turn starts, so its first event finds its way here,
      // and kept if the start fails, so a retry continues the same thread.
      const threadId = await this.threadOf(key);
      const { model, effort } = conversation;
      const mode = inMode ?? conversation.mode;
      const { turnId } = await this.host().agent.start({
        sessionId: threadId,
        userMessage: text,
        model,
        mode,
        effort,
      });
      this.update(key, (current) => {
        const messages = current.messages.map((m) => (m === sent ? { ...sent, turnId } : m));
        // The turn's own events may have been here already, even its ending.
        return !current.busy || current.turnIds.includes(turnId)
          ? { ...current, messages }
          : { ...current, messages, activeTurnId: turnId, turnIds: [...current.turnIds, turnId] };
      });
      if (inMode) this.recordMode(key);
      return true;
    } catch (error) {
      this.update(key, (current) =>
        // A lost response is not a lost turn: if it did start, its events rule.
        current.activeTurnId !== null
          ? current
          : withNote(
              {
                ...current,
                busy: false,
                outcome: 'Failed',
                ...(queued
                  ? {
                      queue: [queued, ...current.queue],
                      queuePaused: true,
                      unseen: this.state.activeKey === key ? current.unseen : 'failed',
                    }
                  : { draft: current.draft || text }),
              },
              `✕ ${t('Failed to start: {reason}', { reason: reasonOf(error) })}`,
              'error',
            ),
      );
      return false;
    }
  }

  async stop(key: string): Promise<void> {
    const conversation = this.state.conversations[key];
    const turnId = conversation?.activeTurnId;
    if (!turnId || conversation.cancelling) return;
    this.update(key, (current) => ({ ...current, cancelling: true }));
    const running = () => this.state.conversations[key]?.activeTurnId === turnId;
    try {
      const accepted = await this.host().agent.abort({ turnId });
      if (!accepted && running())
        throw new Error(t('The runtime did not accept the stop request.'));
    } catch (error) {
      if (!running()) return;
      this.update(key, (current) =>
        withNote(
          { ...current, cancelling: false },
          t('Could not stop: {reason}. Try Stop again.', { reason: String(error) }),
          'error',
        ),
      );
    }
  }

  async approve(
    key: string,
    requestId: string,
    decision: 'allow' | 'deny' | 'always',
  ): Promise<void> {
    await this.respond(key, requestId, (pending, threadId) => {
      if (pending.kind !== 'approval') return null;
      const { rule, toolName, turnId } = pending;
      return {
        send: () =>
          this.host().agent.approve({
            requestId,
            decision,
            ...(decision === 'always' ? { rule } : {}),
            threadId,
            turnId,
          }),
        note:
          decision === 'always'
            ? t('Always allowed in this project · {rule}', { rule: rule ?? '' })
            : `${toolName} · ${
                decision === 'deny'
                  ? t('Rejected')
                  : toolName === PAYMENT_ACTION
                    ? t('Allowed')
                    : t('Allowed once')
              }`,
        failure: t('Could not send decision'),
      };
    });
  }

  async answer(key: string, requestId: string, answer: string): Promise<void> {
    if (!answer.trim()) return;
    await this.respond(key, requestId, (pending, threadId) => {
      if (pending.kind !== 'question') return null;
      return {
        send: () =>
          this.host().agent.answer({ requestId, answer, threadId, turnId: pending.turnId }),
        note: `❯ ${pending.question} → ${answer}`,
        failure: t('Could not send answer'),
      };
    });
  }

  /** Reply from the queue. Returns why it failed, or null. */
  async resolve(
    item: Extract<AttentionItem, { requestId: string }>,
    reply: { decision: 'allow' | 'deny' | 'always' } | { answer: string },
  ): Promise<string | null> {
    const { requestId, threadId, turnId } = item;
    const pending = () => {
      const conversation = this.byThread(threadId);
      const interaction = conversation?.interactions.find((i) => i.requestId === requestId);
      return interaction && { key: conversation!.key, interaction };
    };
    const open = pending();
    if (open) {
      // One path for both places a request is shown, so they cannot both send.
      if (open.interaction.responding) return t('A reply is already on its way.');
      if (this.byThread(threadId)?.cancelling) return t('This session is stopping.');
      if ('decision' in reply) await this.approve(open.key, requestId, reply.decision);
      else await this.answer(open.key, requestId, reply.answer);
      return pending()?.interaction.error ?? null;
    }
    try {
      if ('decision' in reply) {
        const rule = item.kind === 'approval' ? item.rule : undefined;
        await this.host().agent.approve({
          ...reply,
          ...(reply.decision === 'always' ? { rule } : {}),
          requestId,
          threadId,
          turnId,
        });
      } else {
        await this.host().agent.answer({ ...reply, requestId, threadId, turnId });
      }
      this.settle(requestId);
      return null;
    } catch (error) {
      return reasonOf(error);
    }
  }

  private settle(requestId: string): void {
    this.settled.add(requestId);
    if (this.settled.size > SETTLED_KEPT) {
      this.settled.delete(this.settled.values().next().value!);
    }
  }

  private async respond(
    key: string,
    requestId: string,
    reply: (
      pending: Interaction,
      threadId: string,
    ) => { send: () => Promise<void>; note: string; failure: string } | null,
  ): Promise<void> {
    const conversation = this.state.conversations[key];
    const pending = conversation?.interactions.find((i) => i.requestId === requestId);
    if (!pending || pending.responding || conversation.cancelling || !conversation.threadId) return;
    const action = reply(pending, conversation.threadId);
    if (!action) return;
    this.updateInteraction(key, requestId, (i) => ({ ...i, responding: true, error: null }));
    try {
      await action.send();
      this.settle(requestId);
      this.update(key, (current) =>
        // Gone already means the turn ended meanwhile; there is nothing to note.
        current.interactions.some((i) => i.requestId === requestId)
          ? withNote(
              {
                ...current,
                interactions: current.interactions.filter((i) => i.requestId !== requestId),
              },
              action.note,
            )
          : current,
      );
    } catch (error) {
      this.updateInteraction(key, requestId, (i) => ({
        ...i,
        responding: false,
        error: `${action.failure}: ${String(error)}`,
      }));
    }
  }

  // ── Going back to before a message ──────────────────────────────────────

  /** What that would change. */
  planRewind(key: string, turnId: string): Promise<RewindPlanResult> {
    const threadId = this.state.conversations[key]!.threadId!;
    return this.host().sessions.rewind('rewind/plan', { threadId, turnId });
  }

  /** Do what the user confirmed: `turns` leave the conversation, `files` are put back. */
  async rewind(
    key: string,
    request: { turnId: string; turns: string[]; files: string[] },
  ): Promise<void> {
    await this.exclusively(key, async (threadId) => {
      const { thread } = await this.host().sessions.rewind('rewind/apply', {
        ...request,
        threadId,
      });
      this.update(key, (current) => withoutTurns(current, thread));
    });
    // The mode was chosen after a turn that may be gone.
    this.recordMode(key);
  }

  /** Empty once it is undone. Otherwise the files that stopped it. */
  async undoRewind(key: string, { skipConflicts = false } = {}): Promise<RewindFile[]> {
    let conflicts: RewindFile[] = [];
    await this.exclusively(key, async (threadId, { rewound }) => {
      const result = await this.host().sessions.rewind('rewind/undo', {
        ...{ threadId, at: rewound!.at, skipConflicts },
      });
      if ('conflicts' in result) conflicts = result.conflicts;
      else this.update(key, (current) => withTurnsAgain(current, result.thread));
    });
    return conflicts;
  }

  /** What is written meanwhile waits in the queue. */
  private async exclusively(
    key: string,
    work: (threadId: string, conversation: Conversation) => Promise<void>,
  ): Promise<void> {
    const conversation = this.state.conversations[key];
    if (!conversation?.threadId || !isFree(conversation))
      throw new Error(t('{command} works once this turn has ended.', { command: t('Rewind') }));
    this.update(key, (current) => ({ ...current, rewinding: true }));
    let failed = true;
    try {
      await work(conversation.threadId, conversation);
      failed = false;
    } finally {
      this.update(key, (current) => ({ ...current, rewinding: false }));
      // It may have been done all the same.
      if (failed) await this.refresh(key);
      this.bump();
      this.sendNext(key);
    }
  }

  // ── Internals ───────────────────────────────────────────────────────────

  /**
   * Compare a conversation with its thread. The one held here is richer than
   * what the server stores (reasoning, breadcrumbs, spend), so it is replaced
   * only when they don't have the same turns, because one was run or taken out
   * elsewhere, or when the opening of one is missing here.
   */
  private async refresh(key: string): Promise<void> {
    const before = this.state.conversations[key];
    if (!before?.threadId) return;
    const { threadId } = before;
    let snapshot: Awaited<ReturnType<SessionStore['read']>>;
    try {
      snapshot = await this.read(threadId);
    } catch {
      return; // What is on screen is still true; opening it again retries.
    }
    const current = this.state.conversations[key];
    if (!current) return;
    if (current.busy) {
      const turn = snapshot.thread?.turns.find(({ id }) => id === current.activeTurnId);
      // Over, by the server's account, and nobody told us.
      if (turn && turn.status !== 'in_progress' && current.activeTurnId === before.activeTurnId) {
        this.receive({
          kind: 'turn_done',
          threadId,
          turnId: turn.id,
          stopReason:
            turn.status === 'interrupted'
              ? 'aborted'
              : turn.status === 'failed'
                ? 'error'
                : 'end_turn',
        });
      }
      return;
    }
    // Something ran here while we were asking; that is newer than the answer.
    if (current.turnIds.length !== before.turnIds.length || before.busy) return;
    if (current.rewinding || current.rewound !== before.rewound) return;
    const turns = snapshot.thread?.turns.map(({ id }) => id) ?? current.turnIds;
    const same =
      turns.length === current.turnIds.length && turns.every((id) => current.turnIds.includes(id));
    if (!same || current.partial) this.update(key, (now) => fromSnapshot(now, threadId, snapshot));
    else if (snapshot.thread) {
      const rewound = rewoundOf(snapshot.thread);
      if (rewound?.at !== current.rewound?.at) this.update(key, (now) => ({ ...now, rewound }));
    }
  }

  private async read(threadId: string) {
    const { history, thread, activity } = await this.host().sessions.resume({ id: threadId });
    return {
      history: history as StoredLine[],
      thread: thread as ThreadSnapshot | undefined,
      activity,
    };
  }

  private activate(key: string): void {
    this.recency = [...this.recency.filter((k) => k !== key), key];
    const conversations = { ...this.state.conversations };
    const opened = conversations[key]!;
    if (opened.unseen) conversations[key] = { ...opened, unseen: null };
    this.set({ ...this.state, conversations, activeKey: key });
    this.drop(this.expendable());
  }

  private expendable(): string[] {
    const others = this.recency
      .filter((key) => key !== this.state.activeKey)
      .map((key) => this.state.conversations[key]!);
    // Never sent and nothing typed: no list leads back to it.
    const abandoned = others.filter((c) => isUnsent(c) && !c.draft);
    const idle = others.filter(
      (c) => c.threadId && !c.busy && !c.draft && !c.unseen && c.queue.length === 0,
    );
    return [...abandoned, ...idle.slice(0, Math.max(0, idle.length - IDLE_KEPT))].map((c) => c.key);
  }

  private drop(keys: string[]): void {
    if (keys.length === 0) return;
    this.recency = this.recency.filter((key) => !keys.includes(key));
    this.set({
      ...this.state,
      conversations: Object.fromEntries(
        Object.entries(this.state.conversations).filter(([key]) => !keys.includes(key)),
      ),
      activeKey: keys.includes(this.state.activeKey ?? '') ? null : this.state.activeKey,
    });
  }

  private put(conversation: Conversation): void {
    this.set({
      ...this.state,
      conversations: { ...this.state.conversations, [conversation.key]: conversation },
    });
  }

  private update(key: string, change: (current: Conversation) => Conversation): void {
    const current = this.state.conversations[key];
    if (!current) return;
    const next = change(current);
    if (next === current) return;
    this.put(next);
    // Its first turn names a session.
    if (!current.turnIds.length && next.activeTurnId) this.bump();
  }

  private updateInteraction(
    key: string,
    requestId: string,
    change: (interaction: Interaction) => Interaction,
  ): void {
    this.update(key, (current) =>
      current.interactions.some((i) => i.requestId === requestId)
        ? {
            ...current,
            interactions: current.interactions.map((i) =>
              i.requestId === requestId ? change(i) : i,
            ),
          }
        : current,
    );
  }

  private bump(): void {
    this.set({ ...this.state, revision: this.state.revision + 1 });
  }

  private set(state: SessionsState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

/**
 * Status by thread, for the lists that show conversations not on screen. The
 * queue speaks for threads that are not open here, and only for those: an open
 * one knows of a reply or a reading before the queue does.
 */
export function sessionStatuses(
  state: SessionsState,
  queue: readonly AttentionItem[] = [],
): SessionStatuses {
  const statuses: SessionStatuses = {};
  for (const { threadId, kind } of queue) statuses[threadId] ??= kind;
  for (const conversation of Object.values(state.conversations)) {
    if (!conversation.threadId) continue;
    const status = conversationStatus(conversation);
    if (status) statuses[conversation.threadId] = status;
    else delete statuses[conversation.threadId];
  }
  return statuses;
}

/** Nothing was typed or sent, and nothing else opened, since `before` was on screen. */
export function isUntouched(before?: Conversation, now?: Conversation): boolean {
  const sent = (c?: Conversation) => c?.messages.filter(({ role }) => role === 'user').length;
  return before?.key === now?.key && before?.draft === now?.draft && sent(before) === sent(now);
}

/** A turn can start. */
function isFree({ busy, interactions, rewinding }: Conversation): boolean {
  return !busy && !rewinding && interactions.length === 0;
}

/** No thread and none on the way: it exists only in this window. */
function isUnsent(conversation: Conversation): boolean {
  return conversation.threadId === null && !conversation.busy;
}

function unseenOutcome(stopReason: string | undefined): Conversation['unseen'] {
  if (stopReason === 'aborted') return null; // Someone stopped it; that is not news.
  return stopReason === 'error' ? 'failed' : 'finished';
}

function rewoundOf(thread: ThreadSnapshot, removed?: Msg[]): Conversation['rewound'] {
  const rewound = undoableRewind(thread);
  if (!rewound) return null;
  const { at, turns, files } = rewound;
  return { at, turns: turns.length, files, ...(removed && { removed }) };
}

/** What a conversation has from its thread, apart from the transcript. */
function factsOf(thread: ThreadSnapshot) {
  const { findings, actions } = threadReviewItems(thread);
  const measured = [...thread.turns].reverse().find((turn) => turn.usage)?.usage;
  return {
    findings,
    reviewActions: actions,
    turnIds: thread.turns.map(({ id }) => id),
    contextTokens: measured?.contextTokens ?? 0,
  };
}

/** After a rewind. The message it went back to is in the composer again. */
function withoutTurns(current: Conversation, thread: ThreadSnapshot): Conversation {
  const left = new Set(thread.turns.map(({ id }) => id));
  const cut = current.messages.findIndex(
    (m) => m.role === 'user' && m.turnId !== undefined && !left.has(m.turnId),
  );
  const removed = cut < 0 ? [] : current.messages.slice(cut);
  const kept = cut < 0 ? current.messages : current.messages.slice(0, cut);
  const [first] = removed;
  return {
    // Notes alone are no conversation.
    ...withMessages(current, kept.some(({ role }) => role !== 'system') ? kept : []),
    ...factsOf(thread),
    outcome: 'Ready',
    // What somebody else wrote does not become the user's words.
    draft: [first?.role === 'user' && !first.from && !first.goal ? first.text : '', current.draft]
      .filter(Boolean)
      .join('\n'),
    rewound: rewoundOf(thread, removed),
  };
}

/** After that was undone. */
function withTurnsAgain(current: Conversation, thread: ThreadSnapshot): Conversation {
  const { removed } = current.rewound ?? {};
  if (!removed) return fromSnapshot(current, thread.id, { history: [], thread });
  const [first] = removed;
  const returned = first?.role === 'user' && !first.from && !first.goal ? first.text : '';
  const draft =
    returned && current.draft.startsWith(returned)
      ? current.draft.slice(returned.length).replace(/^\n/, '')
      : current.draft;
  return {
    ...withMessages(current, [...current.messages, ...removed]),
    ...factsOf(thread),
    draft,
    rewound: null,
  };
}

function fromSnapshot(
  base: Conversation,
  threadId: string,
  {
    history,
    thread,
    activity,
  }: { history: StoredLine[]; thread?: ThreadSnapshot; activity?: ThreadActivity },
): Conversation {
  const turns = thread?.turns ?? [];
  const messages = turns.some((turn) => turn.items.length > 0)
    ? threadToMsgs(thread!)
    : storedToMsgs(history);
  const { findings, actions } = threadReviewItems({ turns });
  const measured = [...turns].reverse().find((turn) => turn.usage)?.usage;
  return {
    ...base,
    contextTokens: measured?.contextTokens ?? base.contextTokens,
    spent: spentBy(threadId, thread ? allTurns(thread) : []),
    rewound: thread ? rewoundOf(thread) : null,
    threadId,
    cwd: thread?.cwd || base.cwd,
    messages:
      messages.length > 0
        ? [
            { role: 'system', text: t('Resumed session — earlier conversation loaded below.') },
            ...messages,
          ]
        : [],
    findings,
    reviewActions: actions,
    turnIds: turns.map((turn) => turn.id),
    busy: activity !== undefined,
    activeTurnId: activity?.turnId ?? null,
    interactions: activity?.interactions.map(interactionFromPending) ?? [],
    // The server stores a turn's output when it ends, so one still running, or
    // caught ending, is missing what it has said so far.
    partial: turns.some((turn) => turn.status === 'in_progress'),
  };
}
