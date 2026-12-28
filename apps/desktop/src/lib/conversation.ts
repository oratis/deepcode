// One conversation's state, and how agent events change it.
//
// The REPL used to hold this in component state, so a turn's output existed
// only while its conversation was on screen. Kept here as plain data, every
// thread has its own transcript, running turn, pending requests and usage, and
// an event for one can only ever touch that one.
//
// Pure: no React, no protocol calls. session-store.ts owns the collection.

import { t, type Phrase } from './i18n.js';
import { readToolLocations } from '@deepcode/core/dist/tools/presentation.js';
import type { AttentionItem } from '@deepcode/protocol';
import type { GoalTurn, MessageOrigin } from '@deepcode/protocol';

import type { PendingInteraction } from './protocol-agent.js';
import {
  compactedNote,
  prunedNote,
  appendReasoningDelta,
  appendTextDelta,
  appendToolUse,
  attachToolResult,
  finalizeStreaming,
  interruptedLine,
  pickTarget,
  type Msg,
} from './repl-stream.js';
import type { AgentMode, Effort } from './slash-commands.js';
import { NO_SPEND, addUsage, type Spend } from './spend.js';
import type { TodoItem } from '../types/inspector.js';

/** The renderer event bus, as the reducer reads it. */
export interface AgentEvt {
  kind: 'event' | 'turn_done';
  threadId: string;
  turnId: string;
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  result?: { content: string; isError?: boolean; data?: Record<string, unknown> };
  error?: string;
  stopReason?: string;
  // usage event — one per request to a model
  model?: string;
  /** Not the conversation's own request, but a summary's or a sub-agent's. */
  aside?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  // permission_request fields
  requestId?: string;
  toolName?: string;
  reason?: string;
  rule?: string;
  // ask_user fields (AskUserQuestion tool)
  question?: string;
  options?: Array<{ label: string; description: string }>;
  multiSelect?: boolean;
  // tool_use carries id; we use it on tool_result to attach output to the right card
  id?: string;
  /** On `turn_started`: the session whose agent began it, with `text`. */
  from?: MessageOrigin;
  /** On `turn_started`: the goal that began it, with `text`. */
  goal?: GoalTurn;
  /** On `steered`: the queued message that the turn has read. */
  messageId?: string;
  // review_finding / review_action
  payload?: Record<string, unknown>;
}

interface InteractionBase {
  requestId: string;
  turnId: string;
  /** A reply is on its way to the server. */
  responding: boolean;
  error: string | null;
}

export interface PendingApproval extends InteractionBase {
  kind: 'approval';
  toolName: string;
  reason: string;
  /** What "always" would store; absent when it is not on offer. */
  rule?: string;
}

export interface PendingQuestion extends InteractionBase {
  kind: 'question';
  question: string;
  options: Array<{ label: string; description: string }>;
  multiSelect?: boolean;
  /** The half-written reply, so leaving the conversation does not lose it. */
  choices: string[];
  answer: string;
}

export type Interaction = PendingApproval | PendingQuestion;

export interface QueuedMessage {
  readonly id: string;
  readonly text: string;
  /** The running turn has it, and reads it once its current step is done. */
  readonly given?: boolean;
}

export interface Conversation {
  /** Identity in the renderer. A new conversation has one before it has a thread. */
  readonly key: string;
  readonly threadId: string | null;
  readonly cwd: string;
  readonly messages: Msg[];
  /** Unsent composer text. */
  readonly draft: string;
  /** Sent one at a time, each when the turn before it has completed. */
  readonly queue: readonly QueuedMessage[];
  /** A turn failed or was stopped, or a message could not be sent: the user decides. */
  readonly queuePaused: boolean;
  readonly busy: boolean;
  readonly activeTurnId: string | null;
  readonly cancelling: boolean;
  readonly outcome: Phrase;
  /** Requests the turn is waiting on, oldest first. */
  readonly interactions: Interaction[];
  /** The latest request and its answer, ≈ what the context holds. */
  readonly contextTokens: number;
  readonly spent: Spend;
  readonly recentFiles: string[];
  readonly todos: TodoItem[];
  readonly model: string;
  readonly mode: AgentMode;
  readonly effort: Effort;
  /** The mode a reopened session was left in; the defaults may not loosen it. */
  readonly leftIn: AgentMode | null;
  /** The settings defaults were applied, or the user chose something else. */
  readonly configured: boolean;
  readonly findings: Record<string, unknown>[];
  readonly reviewActions: Record<string, unknown>[];
  /** Turns the transcript accounts for. */
  readonly turnIds: string[];
  /** Joined mid-turn: what the turn said before that is not in the transcript. */
  readonly partial: boolean;
  /** The server is going back to before a message, or undoing that. */
  readonly rewinding: boolean;
  readonly rewound: RewoundHere | null;
  /** How a turn ended while another conversation was on screen. */
  readonly unseen: 'finished' | 'failed' | null;
}

/** The last rewind, as long as it can be undone. */
export interface RewoundHere {
  /** Names it. */
  readonly at: string;
  readonly turns: number;
  readonly files: number;
  /** What left the transcript. Absent if the conversation was opened after the rewind. */
  readonly removed?: Msg[];
}

/** The action name of a payment approval, from `@deepcode/core`. */
export const PAYMENT_ACTION = 'payment.send';

/**
 * What a mode lets through without asking, least first. `auto` ranks above
 * `acceptEdits` because its classifier can also allow commands. `plan` and
 * `dontAsk` differ in kind; `plan` counts as stricter because it never writes.
 */
const LENIENCE: Record<AgentMode, number> = {
  plan: 0,
  dontAsk: 1,
  default: 2,
  acceptEdits: 3,
  auto: 4,
  bypassPermissions: 5,
};

/** The mode a session reopens in: the default, unless it was left in a stricter one. */
export function reopenedMode(fallback: AgentMode, leftIn: AgentMode | null): AgentMode {
  return leftIn && LENIENCE[leftIn] <= LENIENCE[fallback] ? leftIn : fallback;
}

const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const MAX_RECENT_FILES = 8;

export function emptyConversation(key: string, cwd: string): Conversation {
  return {
    key,
    threadId: null,
    cwd,
    messages: [],
    draft: '',
    queue: [],
    queuePaused: false,
    busy: false,
    activeTurnId: null,
    cancelling: false,
    outcome: 'Ready',
    interactions: [],
    contextTokens: 0,
    spent: NO_SPEND,
    recentFiles: [],
    todos: [],
    model: 'deepseek-chat',
    mode: 'default',
    // 'high' (6k output) by default — 'medium' (3k) truncates multi-file writes.
    effort: 'high',
    leftIn: null,
    configured: false,
    findings: [],
    reviewActions: [],
    turnIds: [],
    partial: false,
    rewinding: false,
    rewound: null,
    unseen: null,
  };
}

/** Append a breadcrumb the conversation shows but the model never sees. */
export function withNote(conversation: Conversation, text: string, level?: 'error'): Conversation {
  return {
    ...conversation,
    messages: [...conversation.messages, { role: 'system', text, ...(level ? { level } : {}) }],
  };
}

export function reduceConversation(state: Conversation, event: AgentEvt): Conversation {
  if (event.kind === 'turn_done') return finishTurn(state, event);
  switch (event.type) {
    case 'turn_started':
      return {
        ...state,
        busy: true,
        activeTurnId: event.turnId,
        turnIds: withTurn(state.turnIds, event.turnId),
        rewound: null,
        unseen: null,
        // What the user wrote is there already.
        ...((event.from || event.goal) && {
          messages: [
            ...finalizeStreaming(state.messages),
            {
              ...{ role: 'user', text: event.text ?? '', turnId: event.turnId },
              ...(event.from && { from: event.from }),
              ...(event.goal && { goal: event.goal }),
            },
          ],
        }),
      };
    case 'steered': {
      const { messageId, text = '' } = event;
      return {
        ...state,
        queue: state.queue.filter((queued) => queued.id !== messageId || queued.text !== text),
        messages: [...finalizeStreaming(state.messages), { role: 'user', text }],
      };
    }
    case 'text_delta':
      return { ...state, messages: appendTextDelta(state.messages, event.text ?? '') };
    case 'thinking_delta':
      return { ...state, messages: appendReasoningDelta(state.messages, event.text ?? '') };
    case 'tool_use':
      return startTool(state, event);
    case 'tool_result':
      return {
        ...state,
        messages: attachToolResult(
          state.messages,
          event.id ?? '',
          event.result?.content ?? '',
          event.result?.isError ? 'err' : 'ok',
          { locations: readToolLocations(event.result?.data), card: event.result?.data?.card },
        ),
      };
    case 'usage':
      return bill(state, event);
    case 'error':
      return withNote(state, `✕ ${event.error ?? t('unknown error')}`, 'error');
    case 'permission_request':
      if (!event.requestId || !event.toolName) return state;
      return withInteraction(state, {
        ...interactionBase(event.requestId, event.turnId),
        kind: 'approval',
        toolName: event.toolName,
        reason: event.reason ?? t('Approve {tool}?', { tool: event.toolName ?? '' }),
        rule: event.rule,
      });
    case 'ask_user':
      if (!event.requestId || !event.question) return state;
      return withInteraction(state, {
        ...interactionBase(event.requestId, event.turnId),
        kind: 'question',
        question: event.question,
        options: event.options ?? [],
        multiSelect: event.multiSelect,
        choices: [],
        answer: '',
      });
    case 'compaction':
      return withNote(state, compactedNote());
    case 'pruning':
      return withNote(state, prunedNote());
    case 'review_finding':
      return { ...state, findings: withPayload(state.findings, event.payload, 'findingId') };
    case 'review_action':
      return {
        ...state,
        reviewActions: withPayload(state.reviewActions, event.payload, 'actionId'),
      };
    default:
      return state;
  }
}

function finishTurn(state: Conversation, event: AgentEvt): Conversation {
  // An ending for a turn this conversation has moved on from changes nothing.
  if (state.activeTurnId !== null && state.activeTurnId !== event.turnId) return state;
  const interrupted = event.stopReason === 'aborted';
  const messages = finalizeStreaming(state.messages, interrupted);
  return {
    ...state,
    busy: false,
    activeTurnId: null,
    cancelling: false,
    interactions: [],
    // It did not read them, so each waits for a turn of its own again.
    queue: state.queue.map(({ id, text }) => ({ id, text })),
    // What was queued counted on this turn doing its work.
    queuePaused: state.queuePaused || (state.queue.length > 0 && event.stopReason !== 'end_turn'),
    outcome: interrupted ? 'Interrupted' : event.stopReason === 'error' ? 'Failed' : 'Completed',
    messages: interrupted && state.busy ? [...messages, interruptedLine()] : messages,
    turnIds: withTurn(state.turnIds, event.turnId),
  };
}

function startTool(state: Conversation, event: AgentEvt): Conversation {
  const name = event.name ?? '?';
  const input = event.input ?? {};
  return {
    ...state,
    messages: appendToolUse(state.messages, {
      toolId: event.id ?? `tu-${Date.now()}`,
      name,
      input,
      target: pickTarget(input),
      status: 'running',
    }),
    ...inspected(state, name, input),
  };
}

/** What the inspector shows, after one more tool call. */
function inspected(
  { recentFiles, todos }: Pick<Conversation, 'recentFiles' | 'todos'>,
  name: string,
  input: Record<string, unknown>,
): Pick<Conversation, 'recentFiles' | 'todos'> {
  const file = input.file_path;
  return {
    // Dedupe, most-recent-first, capped.
    recentFiles:
      FILE_WRITE_TOOLS.has(name) && typeof file === 'string'
        ? [file, ...recentFiles.filter((f) => f !== file)].slice(0, MAX_RECENT_FILES)
        : recentFiles,
    // TodoWrite carries the full list in its input.
    todos: name === 'TodoWrite' && Array.isArray(input.todos) ? (input.todos as TodoItem[]) : todos,
  };
}

/** The transcript is another one now, and so are the tool calls in it. */
export function withMessages(state: Conversation, messages: Msg[]): Conversation {
  const tools = messages.flatMap((m) => (m.role === 'assistant' ? m.turn.tools : []));
  return {
    ...state,
    messages,
    ...tools.reduce((shown, { name, input }) => inspected(shown, name, input), {
      recentFiles: [] as string[],
      todos: [] as TodoItem[],
    }),
  };
}

function bill(state: Conversation, event: AgentEvt): Conversation {
  const inputTokens = event.inputTokens ?? 0;
  const outputTokens = event.outputTokens ?? 0;
  const usage = {
    model: event.model ?? state.model,
    inputTokens,
    outputTokens,
    reasoningTokens: event.reasoningTokens ?? 0,
    cacheReadTokens: event.cacheReadTokens ?? 0,
  };
  return {
    ...state,
    contextTokens: event.aside ? state.contextTokens : inputTokens + outputTokens,
    spent: addUsage(state.spent, usage, new Date()),
  };
}

function withTurn(turnIds: string[], turnId: string): string[] {
  return turnIds.includes(turnId) ? turnIds : [...turnIds, turnId];
}

/** Findings and actions can be replayed when a thread is re-read; keep one. */
function withPayload(
  list: Record<string, unknown>[],
  payload: Record<string, unknown> | undefined,
  id: string,
): Record<string, unknown>[] {
  if (!payload || list.some((entry) => entry[id] === payload[id])) return list;
  return [...list, payload];
}

// ── Requests waiting on the user ─────────────────────────────────────────

function interactionBase(requestId: string, turnId: string): InteractionBase {
  return { requestId, turnId, responding: false, error: null };
}

export function withInteraction(state: Conversation, interaction: Interaction): Conversation {
  if (state.interactions.some((known) => known.requestId === interaction.requestId)) return state;
  return { ...state, interactions: [...state.interactions, interaction] };
}

/** A request the agent layer kept while no conversation was loaded for it. */
export function interactionFromPending(pending: PendingInteraction): Interaction {
  const base = interactionBase(pending.requestId, pending.turnId);
  return pending.kind === 'approval'
    ? {
        ...base,
        kind: 'approval',
        toolName: pending.toolName,
        reason: pending.reason,
        rule: pending.rule,
      }
    : {
        ...base,
        kind: 'question',
        question: pending.question,
        options: pending.options,
        multiSelect: pending.multiSelect,
        choices: [],
        answer: '',
      };
}

/** The same request as the queue describes it; null when nothing is asked. */
export function interactionFromAttention(item: AttentionItem): Interaction | null {
  if (item.kind === 'approval') return interactionFromPending(item);
  if (item.kind === 'question') return interactionFromPending({ ...item, kind: 'user-input' });
  return null;
}

/**
 * The request to show. The newest one still needing an answer: while a reply is
 * in flight the agent may already be asking the next thing. Earlier requests
 * stay queued behind it and come back once it settles.
 */
export function currentInteraction(state: Conversation): Interaction | null {
  const open = state.interactions.filter((interaction) => !interaction.responding);
  return open.at(-1) ?? state.interactions.at(-1) ?? null;
}

// ── What a conversation looks like from outside ──────────────────────────

export type ConversationStatus = 'approval' | 'question' | 'running' | 'failed' | 'finished';

/** Null when there is nothing to say about a conversation that is not open. */
export function conversationStatus(state: Conversation): ConversationStatus | null {
  const waiting = currentInteraction(state);
  if (waiting) return waiting.kind;
  return state.busy ? 'running' : state.unseen;
}

export function conversationActivity(state: Conversation): string {
  if (state.cancelling) return t('Cancelling');
  const waiting = currentInteraction(state);
  if (waiting) return waiting.kind === 'approval' ? t('Awaiting approval') : t('Awaiting input');
  if (state.busy) return state.activeTurnId ? t('Working') : t('Starting');
  return t(state.outcome);
}
