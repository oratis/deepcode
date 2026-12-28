import {
  type AgentEvent,
  type Compaction,
  type Pruning,
  type Effort,
  type Mode,
  type ReviewFinding,
  type RuntimeHost,
  type SessionManager,
  type StoredMessage,
  type TranscriptEntry,
  type TurnInbox,
} from '@deepcode/core';
import { applyCompaction, applyPruning, matchRule, ModelCatalog } from '@deepcode/core';
import {
  goalTurn,
  messageOrigin,
  type CompletedItem,
  type ThreadSnapshot,
  type TurnSnapshot,
} from '@deepcode/protocol';

import { approvalReason, approvalRule } from './approval-reason.js';
import { messageForModel } from './session-messages.js';
import type { TurnExecutionArgs, TurnExecutionItem, TurnExecutor } from './server.js';
import type { SessionWork } from './session-jobs.js';

export interface RuntimeHostExecutorOptions {
  createHost: (
    cwd: string,
    mode: Mode,
    context: RuntimeHostCreationContext,
  ) => Promise<RuntimeHost | RuntimeHostLease> | RuntimeHost | RuntimeHostLease;
  systemPrompt?: string;
  model?: string;
  sessionManager?: SessionManager;
  /** What a session keeps between turns. Without it shells and commands end with the turn. */
  work?: (threadId: string) => SessionWork;
}

export interface RuntimeHostCreationContext {
  threadId: string;
  turnId: string;
  /** What the turn began with. */
  input: Record<string, unknown>;
  modeExplicit: boolean;
  signal: AbortSignal;
  requestApproval: (toolName: string, reason: string) => Promise<'allow' | 'deny' | 'always'>;
  reviewAction: { kind: 'apply' | 'revert' } | null;
}

export interface RuntimeHostLease {
  host: RuntimeHost;
  systemPrompt?: string;
  model?: string;
  effort?: Effort;
  parameters?: (model: string, effort: Effort) => ReturnType<ModelCatalog['parameters']>;
  /** Tokens the model can take. Without it long threads are not compacted. */
  contextWindow?: (model: string) => number;
  diagnostics?: Array<{
    source: string;
    code: string;
    severity: 'warning' | 'error';
    message: string;
  }>;
  prepareUserMessage?: (text: string) => Promise<{
    text: string;
    diagnostics: Array<{
      source: string;
      code: string;
      severity: 'warning' | 'error';
      message: string;
    }>;
  }>;
  /** What a call is about, where its input alone does not tell the user. */
  describe?: (toolName: string, input: Record<string, unknown>) => Promise<string | undefined>;
  /** Store a permission rule for this project. Without it "always" is not offered. */
  saveAllowRule?: (rule: string) => Promise<void>;
  /** Runs what the user hooked to the end of a turn. Not called for a stopped one. */
  turnEnded?: (stopReason: string, signal: AbortSignal) => Promise<void>;
  close?: () => Promise<void> | void;
}

const DEFAULT_SYSTEM_PROMPT = 'You are DeepCode, an AI coding assistant. Be concise and accurate.';

export class RuntimeHostExecutor implements TurnExecutor {
  readonly steerable = true;

  constructor(private readonly options: RuntimeHostExecutorOptions) {}

  async execute(args: TurnExecutionArgs) {
    const requestedMode = args.input.mode;
    const modeExplicit = isMode(requestedMode);
    const mode: Mode = modeExplicit ? requestedMode : 'default';
    const reviewAction = readReviewAction(args.input.reviewAction);
    const interactionItems: TurnExecutionItem[] = [];
    const requestApproval = async (
      toolName: string,
      reason: string,
      rule?: string,
      callId?: string,
      mode?: Mode,
    ) => {
      const decision = await args.requestApproval(toolName, reason, rule, callId, mode);
      interactionItems.push({
        type: 'approval',
        payload: { toolName, decision, reason },
      });
      return decision;
    };
    const created = await this.options.createHost(args.thread.cwd, mode, {
      threadId: args.thread.id,
      turnId: args.turn.id,
      input: args.input,
      modeExplicit,
      signal: args.signal,
      requestApproval,
      reviewAction,
    });
    const lease: RuntimeHostLease = 'host' in created ? created : { host: created };
    try {
      const history = historyFromThread(args.thread);
      const baselineLength = history.length;
      const input =
        typeof args.input.text === 'string' ? args.input.text : JSON.stringify(args.input);
      const from = messageOrigin(args.input);
      for (const diagnostic of lease.diagnostics ?? []) {
        interactionItems.push({ type: 'error', payload: diagnostic });
      }
      const prepare = async (message: string): Promise<string> => {
        if (!lease.prepareUserMessage) return message;
        const prepared = await lease.prepareUserMessage(message);
        for (const diagnostic of prepared.diagnostics) {
          interactionItems.push({ type: 'error', payload: diagnostic });
        }
        return prepared.text;
      };
      // Only the user can point at a file or a resource and have it read. The
      // agent may have written a goal.
      const text = from
        ? messageForModel(input, from)
        : goalTurn(args.input)
          ? input
          : await prepare(input);
      // The runtime read its rules when the turn began, so rules added since are kept here.
      const granted: string[] = [];
      const streamingItemId = `${args.turn.id}-assistant`;
      const events: AgentEvent[] = [];
      const effort = parseEffort(args.input.effort ?? lease.effort);
      const model =
        typeof args.input.model === 'string'
          ? args.input.model
          : (lease.model ?? this.options.model ?? 'deepseek-chat');
      const effortParams =
        lease.parameters?.(model, effort) ?? new ModelCatalog().parameters(model, effort);
      const work = this.options.work?.(args.thread.id);
      const result = await lease.host.run({
        cwd: args.thread.cwd,
        systemPrompt: lease.systemPrompt ?? this.options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        userMessage: text,
        history,
        inbox: args.inbox && preparedInbox(args.inbox, prepare),
        model,
        maxTokens: effortParams.maxTokens,
        temperature: effortParams.temperature,
        reasoning: effortParams.reasoning,
        autoCompact: lease.contextWindow && { contextWindow: lease.contextWindow(model) },
        ...(reviewAction?.kind === 'revert' ? { allowedTools: ['RestoreReviewAction'] } : {}),
        signal: args.signal,
        session: this.options.sessionManager
          ? { manager: this.options.sessionManager, id: args.thread.id, turnId: args.turn.id }
          : undefined,
        persistSessionMessages: false,
        ...(work && { shells: work.shells, taskManager: work.tasks }),
        approval: async (toolName, input, verdict, callId) => {
          // An allow rule only answers the question the mode asks. One from an
          // ask rule, the file contract or a hook would come back every time.
          const rule =
            lease.saveAllowRule &&
            verdict.source === 'mode' &&
            verdict.permissionVerdict === 'no-match'
              ? approvalRule(toolName, input)
              : undefined;
          if (rule && granted.some((known) => matchRule(known, { tool: toolName, input })))
            return 'always';
          const decision = await requestApproval(
            toolName,
            approvalReason(
              toolName,
              input,
              verdict.reason,
              await lease.describe?.(toolName, input).catch(() => undefined),
            ),
            rule,
            callId,
            verdict.mode,
          );
          if (decision === 'always' && rule) {
            granted.push(rule);
            try {
              await lease.saveAllowRule!(rule);
            } catch (error) {
              interactionItems.push({
                type: 'error',
                payload: {
                  source: 'config',
                  code: 'allow_rule_not_saved',
                  severity: 'warning',
                  message: `Allowed for this turn, but the rule ${rule} could not be saved: ${(error as Error).message}`,
                },
              });
            }
          }
          return decision === 'always' ? 'always' : decision === 'allow';
        },
        askUser: async (request) => {
          const answer = await args.requestUserInput(request);
          interactionItems.push({ type: 'ask_user', payload: { ...request, answer } });
          return answer;
        },
        onEvent: (event) => {
          events.push(event);
          switch (event.type) {
            case 'text_delta':
              args.publishDelta(streamingItemId, event.text);
              break;
            case 'thinking_delta':
              // Reasoning went nowhere: the protocol carried only
              // reasoningTokens, so DeepSeek's reasoner produced its most
              // useful output and every client dropped it.
              args.publishReasoning(`${streamingItemId}-reasoning`, event.text);
              break;
            case 'user_message':
              args.publishSteered?.(event.id, event.text);
              break;
            case 'tool_use':
              args.publishToolStarted(event.id, event.name, event.input);
              break;
            case 'tool_result':
              args.publishToolCompleted(event.id, event.result);
              break;
            case 'usage':
              args.publishUsage({
                model: event.model ?? model,
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                reasoningTokens: event.reasoningTokens,
                cacheReadTokens: event.cacheReadTokens,
                ...(event.aside ? { aside: true } : {}),
              });
              break;
          }
        },
      });

      if (lease.turnEnded && !args.signal.aborted) {
        try {
          await lease.turnEnded(result.stopReason, args.signal);
        } catch {
          // A failing hook does not change how the turn went.
        }
      }

      const added =
        result.transcript ??
        result.history.slice(baselineLength).map((message) => ({ message }) as const);
      const items = [
        ...interactionItems,
        ...reviewFindingsFromEvents(events),
        ...completedItemsFrom(added),
      ];
      const successful = result.stopReason === 'end_turn' || result.stopReason === 'stop_sequence';
      if (!successful) {
        items.push({
          type: 'error',
          payload: {
            code: result.stopReason,
            message:
              result.stopReason === 'budget'
                ? 'This turn used up its token budget. Send a message to go on, or change the budget in Settings.'
                : `Run stopped: ${result.stopReason}. Continue the task when ready.`,
          },
        });
        const error = [...events].reverse().find((event) => event.type === 'error');
        if (error?.type === 'error') {
          items.push({ type: 'error', payload: { message: error.error } });
        }
      }
      return {
        items,
        status: successful ? ('completed' as const) : ('failed' as const),
      };
    } finally {
      await lease.close?.();
    }
  }
}

/** An inbox whose messages get what the first message of a turn gets. */
function preparedInbox(inbox: TurnInbox, prepare: (text: string) => Promise<string>): TurnInbox {
  return {
    arrival: (signal) => inbox.arrival(signal),
    close: () => inbox.close(),
    take: async () => {
      const messages = await inbox.take();
      return Promise.all(
        messages.map(async (message) => ({
          ...message,
          prompt: await prepare(message.text).catch(() => message.text),
        })),
      );
    },
  };
}

function readReviewAction(value: unknown): { kind: 'apply' | 'revert' } | null {
  if (!value || typeof value !== 'object') return null;
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'apply' || kind === 'revert' ? { kind } : null;
}

export function reviewFindingsFromEvents(events: AgentEvent[]): TurnExecutionItem[] {
  const calls = new Map<string, Record<string, unknown>>();
  const items: TurnExecutionItem[] = [];
  for (const event of events) {
    if (event.type === 'tool_use' && event.name === 'SubmitReviewFinding') {
      calls.set(event.id, event.input);
    } else if (event.type === 'tool_result' && calls.has(event.id) && !event.result.isError) {
      const finding = event.result.data?.finding;
      if (isReviewFinding(finding)) {
        items.push({
          type: 'review_finding',
          payload: { findingId: event.id, ...finding },
        });
      }
      calls.delete(event.id);
    }
  }
  return items;
}

function isReviewFinding(value: unknown): value is ReviewFinding {
  if (!value || typeof value !== 'object') return false;
  const finding = value as Partial<ReviewFinding>;
  return (
    typeof finding.title === 'string' &&
    typeof finding.body === 'string' &&
    typeof finding.path === 'string' &&
    Number.isInteger(finding.startLine) &&
    Number.isInteger(finding.endLine) &&
    Number.isInteger(finding.priority)
  );
}

const MODES = new Set<Mode>([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
]);
const EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max']);

function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && MODES.has(value as Mode);
}

function parseEffort(value: unknown): Effort {
  return typeof value === 'string' && EFFORTS.has(value as Effort) ? (value as Effort) : 'high';
}

/** What the model gets: the thread's messages, as its compactions left them. */
export function historyFromThread(thread: ThreadSnapshot): StoredMessage[] {
  let history: StoredMessage[] = [];
  for (const { items } of thread.turns) {
    for (const item of items) {
      const message = messageFromItem(item);
      if (message) history.push(message);
      else if (item.type === 'compaction' && isCompaction(item.payload))
        history = applyCompaction(history, item.payload);
      else if (item.type === 'pruning' && isPruning(item.payload))
        history = applyPruning(history, item.payload);
    }
  }
  return history;
}

/** Every message of one turn, whatever was compacted. */
export function messagesOfTurn(turn: TurnSnapshot): StoredMessage[] {
  return turn.items.flatMap((item) => messageFromItem(item) ?? []);
}

const count = (n: unknown): boolean => Number.isInteger(n) && (n as number) >= 0;

function isPruning(value: Record<string, unknown>): value is Pruning & typeof value {
  return count(value.keepLast) && count(value.maxChars);
}

function isCompaction(value: Record<string, unknown>): value is Compaction & typeof value {
  return isStoredMessage(value.summary) && count(value.keepFirst) && count(value.keepLast);
}

function messageFromItem(item: CompletedItem): StoredMessage | null {
  const message = item.payload.message;
  // One written during a turn comes with all that the model got.
  if (isStoredMessage(message)) return message;
  if (item.type === 'user_message' && typeof item.payload.text === 'string') {
    const { text } = item.payload;
    const from = messageOrigin(item.payload);
    return {
      role: 'user',
      content: [{ type: 'text', text: from ? messageForModel(text, from) : text }],
    };
  }
  return null;
}

function completedItemsFrom(entries: readonly TranscriptEntry[]): TurnExecutionItem[] {
  const items: TurnExecutionItem[] = [];
  for (const [index, entry] of entries.entries()) {
    if ('compaction' in entry) {
      items.push({ type: 'compaction', payload: { ...entry.compaction } });
      continue;
    }
    if ('pruning' in entry) {
      items.push({ type: 'pruning', payload: { ...entry.pruning } });
      continue;
    }
    const { message, input } = entry;
    if (input !== undefined) {
      items.push({ type: 'user_message', payload: { text: input, message } });
      continue;
    }
    // The turn began with it. The store adds what the model got with it.
    if (index === 0 && message.role === 'user') continue;
    items.push({
      type: message.role === 'assistant' ? 'assistant_message' : 'tool_result',
      payload: { message },
    });
  }
  return items;
}

function isStoredMessage(value: unknown): value is StoredMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<StoredMessage>;
  return (
    (candidate.role === 'user' || candidate.role === 'assistant') &&
    Array.isArray(candidate.content)
  );
}
