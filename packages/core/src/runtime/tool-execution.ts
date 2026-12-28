import { captureJournalWriterScope } from '../sessions/journal.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunAgentOptions } from '../agent.js';
import { dispatchToolCall, type DispatchVerdict } from '../harness/tool-dispatcher.js';
import { resolveRuntimePolicy } from './policy.js';
import { fileWriteDenial } from '../sandbox/file-policy.js';
import { applySpillPolicy } from '../spill/index.js';
import { createLocalSpillStore } from '../spill/local.js';
import { buildToolCallRecord, ledgerKindForTool, readPathFor } from '../ledger/record-tool-call.js';
import { ChangeRecorder, type OpenChange, type RecordedChange } from '../changes/recorder.js';
import { deadlineMessage, resolveToolDeadlineMs } from '../guard/tool-deadline.js';
import {
  PAYMENT_ACTION,
  type ModelPayments,
  type PaymentApproval,
  type PaymentPort,
  type ToolPayments,
} from '../payments/port.js';
import type { ToolContext, ToolHandler, ToolResult } from '../types.js';

export type ToolExecutionOptions = Pick<
  RunAgentOptions,
  | 'tools'
  | 'cwd'
  | 'mode'
  | 'permissions'
  | 'contract'
  | 'ledger'
  | 'hooks'
  | 'approval'
  | 'unattended'
  | 'onApprovalRequired'
  | 'autoMode'
  | 'sandboxConfig'
  | 'sandboxDefaultMode'
  | 'signal'
  | 'session'
  | 'enableSnapshots'
  | 'changeOwner'
  | 'actor'
  | 'spillStore'
  | 'spillThresholdChars'
  | 'toolDeadlines'
  | 'onEvent'
  | 'userMessage'
  | 'askUser'
  | 'sessionSearchScope'
  | 'allowedTools'
  | 'payments'
> &
  Partial<Pick<RunAgentOptions, 'provider' | 'model'>> & {
    /** An additional host restriction; it can deny, never grant permission. */
    restrict?: (name: string, input: Record<string, unknown>) => Promise<string | undefined>;
  };

export interface PreparedToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly result?: ToolResult;
}
const PARALLEL_READS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
const stack = new AsyncLocalStorage<ReadonlySet<string>>();
const activeService = new AsyncLocalStorage<{
  service: ToolExecutionService;
  signal: AbortSignal;
  /** Of the tool that runs, if one does. */
  clock?: DeadlineClock;
}>();
const CLEANUP_MS = 2_000;
/** For noting what a stopped command changed. Whoever stopped it is waiting. */
const STOPPED_MS = 1_500;
/**
 * Session budgets for model requests that a person said yes to, and until when.
 * In memory only, so they end with the process at the latest.
 */
const budgets = new Map<string, number>();
const BUDGET_MS = 24 * 60 * 60 * 1000;
/** Starts the id of every tool call that a hook makes. */
const HOOK_CALL_ID = 'hook-mcp-';
let hookSequence = 0;

function freezeInput(input: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(input);
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  };
  freeze(copy);
  return copy;
}

/**
 * The deadline of one tool call. It is there for a tool that hangs, not for a
 * person who takes their time, so it stands still while one is being asked.
 */
class DeadlineClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private asking = 0;
  private closed = false;

  constructor(
    private remaining: number | undefined,
    private readonly expire: () => void,
    /** Of the tool that called this one. It waits for the same person. */
    private readonly outer?: DeadlineClock,
  ) {
    this.start();
  }

  async whileAsking<T>(ask: () => Promise<T>): Promise<T> {
    if (this.asking++ === 0) this.stop();
    try {
      return await (this.outer ? this.outer.whileAsking(ask) : ask());
    } finally {
      if (--this.asking === 0) this.start();
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private start(): void {
    if (this.remaining === undefined || this.closed) return;
    this.startedAt = performance.now();
    this.timer = setTimeout(this.expire, this.remaining);
  }

  private stop(): void {
    clearTimeout(this.timer);
    if (this.remaining !== undefined)
      this.remaining = Math.max(0, this.remaining - (performance.now() - this.startedAt));
  }
}

/** One policy, execution and settlement path for every host and engine. */
export class ToolExecutionService {
  readonly signal: AbortSignal;
  private readonly writerScope = captureJournalWriterScope();
  private readonly controller = new AbortController();
  private readonly policy;
  private readonly admitted = new WeakMap<
    PreparedToolCall,
    { handler: ToolHandler; signal: AbortSignal; onEvent: ToolExecutionOptions['onEvent'] }
  >();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly reads = new Set<string>();
  private readonly changes: ChangeRecorder | undefined;
  private readonly concurrentReads = new Set<Promise<unknown>>();
  private gateQueue: Promise<unknown> = Promise.resolve();
  private writeQueue: Promise<unknown> = Promise.resolve();
  private context: ToolContext;
  private closed = false;
  private failure: Error | undefined;
  private approvalBlocked = false;

  constructor(private readonly options: ToolExecutionOptions) {
    this.policy = resolveRuntimePolicy(options);
    this.signal = options.signal
      ? AbortSignal.any([options.signal, this.controller.signal])
      : this.controller.signal;
    this.context = {
      cwd: options.cwd,
      signal: this.signal,
      sandboxConfig: options.sandboxConfig,
      sandboxDefaultMode: options.sandboxDefaultMode ?? 'workspace-write',
      contract: options.contract,
      askUser: options.askUser,
      sessionId: options.session?.id,
      sessionDir: options.session
        ? `${options.session.manager.resourceRoot}/${options.session.id}`
        : undefined,
      sessionsRoot: options.session?.manager.resourceRoot,
      sessionSearchScope: options.sessionSearchScope,
      turnId: options.session?.turnId,
    };
    const owner = options.session ?? options.changeOwner;
    if (owner && options.enableSnapshots !== false)
      this.changes = new ChangeRecorder(options.cwd, owner);
    // Late-bound to the active service, not a previous turn's context/policy.
    options.hooks?.setMcpToolDispatcher(async (handler) => {
      const current = activeService.getStore();
      if (!current) return { stdout: '', stderr: 'No active tool execution scope', exitCode: 1 };
      const result = await current.service.run(
        `mcp__${handler.server}__${handler.tool}`,
        handler.arguments ?? {},
        `${HOOK_CALL_ID}${++hookSequence}`,
        current.signal,
      );
      if (result.data?.spill)
        return {
          stdout: '',
          stderr: 'MCP hook output was truncated; refusing an incomplete decision',
          exitCode: 1,
        };
      return {
        stdout: result.content,
        stderr: result.isError ? result.content : '',
        exitCode: result.isError ? 1 : 0,
      };
    }, true);
    options.hooks?.setAgentDispatcher(async (handler, payload) => {
      const current = activeService.getStore();
      const ancestors = stack.getStore();
      if (!current?.service.context.runSubAgent || ancestors?.has('hook:agent'))
        return { stdout: '', stderr: 'Agent hook unavailable or recursive', exitCode: 1 };
      return stack.run(new Set([...(ancestors ?? []), 'hook:agent']), async () => {
        const result = await current.service.context.runSubAgent!({
          prompt: `${handler.prompt ?? ''}\n\nHook event payload:\n${JSON.stringify(payload)}`,
          agentType: handler.agent,
          signal: current.signal,
        });
        return result.unfinished
          ? { stdout: result.text, stderr: `Unfinished: ${result.unfinished}`, exitCode: 1 }
          : { stdout: result.text, stderr: '', exitCode: 0 };
      });
    }, true);
  }

  get blocked(): boolean {
    return this.approvalBlocked;
  }

  withScope<T>(work: () => T): T {
    return this.withInvocation(this.signal, work);
  }

  private withInvocation<T>(
    signal: AbortSignal,
    work: () => T,
    clock = activeService.getStore()?.clock,
  ): T {
    return this.writerScope(() => activeService.run({ service: this, signal, clock }, work));
  }

  /** Loop-owned features only: this cannot override policy, cwd or signal. */
  setRuntimeContext(
    context: Pick<ToolContext, 'runSubAgent' | 'tasks' | 'shells' | 'modeSignal'>,
  ): void {
    const { runSubAgent, tasks, shells, modeSignal } = context;
    this.context = { ...this.context, runSubAgent, tasks, shells, modeSignal };
  }
  private check(signal = this.signal): void {
    if (this.failure) throw this.failure;
    signal.throwIfAborted();
    if (this.closed) throw new Error('Tool execution scope is closed');
  }
  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
    return work;
  }

  /** Approvals remain sequential even when admitted read-only calls overlap. */
  prepare(
    name: string,
    input: Record<string, unknown>,
    id: string,
    emitUse = true,
    callerSignal?: AbortSignal,
    onEvent = this.options.onEvent,
  ): Promise<PreparedToolCall> {
    const signal = callerSignal ? AbortSignal.any([this.signal, callerSignal]) : this.signal;
    const ancestors = stack.getStore();
    const work = () =>
      this.withInvocation(signal, () =>
        stack.run(new Set([...(ancestors ?? []), name]), async () => {
          this.check(signal);
          const call = { id, name, input: freezeInput(input) };
          if (emitUse) onEvent?.({ type: 'tool_use', ...call });
          const refused = async (
            reason: string,
            verdict?: DispatchVerdict,
          ): Promise<PreparedToolCall> => {
            const result: ToolResult = {
              content: `Tool call blocked: ${reason}`,
              isError: true,
              ...(verdict
                ? { data: { dispatchSource: verdict.source, decision: verdict.decision } }
                : {}),
            };
            await this.journal('tool.result', id, { name, result, blocked: true });
            onEvent?.({ type: 'tool_result', id, result });
            return Object.freeze({ ...call, result });
          };
          if (ancestors?.has(name) || (ancestors?.size ?? 0) >= 16)
            return refused(`recursive tool/hook invocation: ${name}`);
          const handler = this.options.tools.get(name);
          if (!handler) return refused(`tool not found: ${name}`);
          if (this.options.allowedTools && !this.options.allowedTools.includes(name))
            return refused(`tool not allowed in this turn: ${name}`);
          const restriction = await this.options.restrict?.(name, call.input);
          this.check(signal);
          if (restriction) return refused(restriction);
          const verdict = await dispatchToolCall({
            tool: name,
            input: call.input,
            cwd: this.options.cwd,
            mode: this.policy.mode,
            rules: this.policy.permissions,
            contract: this.options.contract,
            hooks: this.options.hooks,
            autoMode: this.options.autoMode,
            autoModeProvider: this.options.provider,
            autoModeModel: this.options.model,
            sandboxConfig: this.options.sandboxConfig,
            sandboxDefaultMode: this.options.sandboxDefaultMode ?? 'workspace-write',
            signal,
          });
          this.check(signal);
          let allowed = verdict.decision === 'allow';
          let reason = verdict.reason;
          // A person who is asked should know that it is not the model that asks.
          const caller = [...(ancestors ?? [])].at(-1);
          if (caller) verdict.reason = `${reason}, for ${caller}`;
          if (verdict.decision === 'ask' && this.options.unattended) {
            reason = `approval required for ${name}, but this run is unattended (no approver attached)`;
            this.approvalBlocked ||= this.options.onApprovalRequired === 'abort';
          } else if (verdict.decision === 'ask' && this.options.approval) {
            await this.journal('approval.requested', id, { name, input: call.input });
            const ask = () => this.waitApproval(name, call.input, verdict, signal, id);
            const clock = activeService.getStore()?.clock;
            const decision = await (clock ? clock.whileAsking(ask) : ask());
            await this.journal('approval.decided', id, { name, decision });
            allowed = decision === true || decision === 'always';
          }
          this.check(signal);
          if (!allowed) return refused(reason, verdict);
          const prepared = Object.freeze(call);
          this.admitted.set(prepared, { handler, signal, onEvent });
          return prepared;
        }),
      );
    // Nested hook calls must not wait on their own parent's gate queue.
    const next = ancestors?.size ? work() : this.gateQueue.then(work);
    if (!ancestors?.size) this.gateQueue = next.catch(() => undefined);
    return this.track(next);
  }

  private waitApproval(
    name: string,
    input: Record<string, unknown>,
    verdict: DispatchVerdict,
    signal: AbortSignal,
    id: string,
  ) {
    return new Promise<boolean | 'always'>((resolve, reject) => {
      const abort = () => finish(false);
      const finish = (value: boolean | 'always') => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return finish(false);
      Promise.resolve()
        .then(() => {
          this.check(signal);
          const { mode } = this.policy;
          return this.options.approval!(name, input, { ...verdict, mode }, id);
        })
        .then(finish, (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        });
    });
  }

  /**
   * The payment port for one tool call, or for model requests. A hook is not the
   * user asking for something: it made the call if `stack` holds more than the
   * call itself or, outside any other call, if the id is one we gave to a hook.
   *
   * The host decides how a payment is made, but not whether: `approve` is ours,
   * and a payment that comes back without having asked goes no further.
   */
  private paymentsFor(
    id: string,
    clock?: DeadlineClock,
    forModel = false,
  ): (PaymentPort & ToolPayments) | undefined {
    const { payments, session } = this.options;
    if (!payments) return undefined;
    const nested = (stack.getStore()?.size ?? 0) > 1 || id.startsWith(HOOK_CALL_ID);
    let approved = 0;
    const broker = payments.open({
      sessionId: session?.id,
      approve: async (request, signal) => {
        const ask = () => this.approvePayment(id, request, signal ?? this.signal);
        const refusal = nested
          ? 'a tool started by a hook cannot pay'
          : await (clock ? clock.whileAsking(ask) : ask());
        if (refusal === undefined) approved++;
        return refusal;
      },
    });
    const port: PaymentPort = {
      openPaymentWarning: () => broker.openPaymentWarning(),
      authorize: async (request, signal) => {
        // Only model requests may use a session budget, and no tool makes those.
        if (request.channel === 'model' && !forModel)
          return { paid: false, message: 'Payment required, not paid: a tool asked for a budget.' };
        const decision = await broker.authorize(request, signal);
        return decision.paid && approved-- < 1
          ? { paid: false, message: 'Payment required, not paid: nobody approved it.' }
          : decision;
      },
    };
    // Ours come last: what the host adds must not replace the check above.
    return { ...payments.forTools(port), ...port };
  }

  /** For the model requests of the main loop, and never handed to a sub-agent. */
  get modelPayments(): ModelPayments | undefined {
    const port = this.paymentsFor('model', undefined, true);
    return port && ((run, fetch) => this.options.payments!.payForModel(port, run, fetch));
  }

  /**
   * Ask a person about one payment, or once about a session budget for model
   * requests. Undefined means yes. Every payment inside a budget comes through
   * here too, so whatever refuses payments refuses those as well.
   *
   * The dispatcher is consulted only for its refusals: a deny rule, a hook and
   * plan mode all stop a payment, and nothing it can answer grants one.
   * Its `allow` — from an allow rule or a hook — still ends at the prompt. Every
   * mode but plan is treated as the default one, so that bypassPermissions does
   * not skip a deny rule and auto mode does not ask a model.
   */
  private approvePayment(
    id: string,
    request: PaymentApproval,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const { approval, unattended } = this.options;
    const ask = async (): Promise<string | undefined> => {
      this.check(signal);
      const { mode } = this.policy;
      if (mode === 'dontAsk') return 'every payment needs an approval, and dontAsk mode never asks';
      const gate = await dispatchToolCall({
        tool: PAYMENT_ACTION,
        input: request.input,
        cwd: this.options.cwd,
        mode: mode === 'plan' ? mode : 'default',
        rules: this.policy.permissions,
        contract: this.options.contract,
        hooks: this.options.hooks,
        sandboxConfig: this.options.sandboxConfig,
        sandboxDefaultMode: this.options.sandboxDefaultMode ?? 'workspace-write',
        signal,
      });
      this.check(signal);
      if (gate.decision !== 'allow' && gate.decision !== 'ask')
        return `${PAYMENT_ACTION} was refused (${gate.reason})`;
      if (unattended || !approval) {
        this.approvalBlocked ||= this.options.onApprovalRequired === 'abort';
        return 'a person has to approve every payment, and nobody is attached to this run';
      }
      const { session } = this.options;
      const budget = request.budget && session && JSON.stringify([session.id, request.budget]);
      if (budget && Date.now() < (budgets.get(budget) ?? 0)) return undefined;
      await this.journal('approval.requested', id, { name: PAYMENT_ACTION, input: request.input });
      const decision = await this.waitApproval(
        PAYMENT_ACTION,
        request.input,
        { decision: 'ask', source: 'permission', reason: request.reason },
        signal,
        id,
      );
      await this.journal('approval.decided', id, { name: PAYMENT_ACTION, decision });
      this.check(signal);
      if (decision !== true && decision !== 'always') return 'you did not approve it';
      if (budget) budgets.set(budget, Date.now() + BUDGET_MS);
      return undefined;
    };
    // Behind the same queue as tool approvals, so two prompts never overlap. A tool
    // that a hook runs for this must not queue up behind it, hence the stack.
    const ancestors = new Set([...(stack.getStore() ?? []), PAYMENT_ACTION]);
    const turn = this.gateQueue.then(() => stack.run(ancestors, ask));
    this.gateQueue = turn.catch(() => undefined);
    // The prompt ahead of this one may stay open for hours; a cancelled tool must
    // not wait for it.
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error('the request was cancelled'));
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort, { once: true });
      void turn.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  execute(call: PreparedToolCall): Promise<ToolResult> {
    if (call.result) return Promise.resolve(call.result);
    const admission = this.admitted.get(call);
    if (!admission) return Promise.reject(new Error('Invalid or already consumed tool admission'));
    this.admitted.delete(call);
    const ancestors = stack.getStore();
    const work = () =>
      this.withInvocation(admission.signal, () =>
        stack.run(new Set([...(ancestors ?? []), call.name]), () =>
          this.options.session
            ? this.options.session.manager.withWriter(this.options.session.id, () =>
                this.executeAdmitted(call, admission.handler, admission.signal, admission.onEvent),
              )
            : this.executeAdmitted(call, admission.handler, admission.signal, admission.onEvent),
        ),
      );
    let next: Promise<ToolResult>;
    if (ancestors?.size) next = work();
    else if (PARALLEL_READS.has(call.name)) {
      next = this.writeQueue.then(work);
      this.concurrentReads.add(next);
      void next.then(
        () => this.concurrentReads.delete(next),
        () => this.concurrentReads.delete(next),
      );
    } else {
      next = Promise.all([this.writeQueue, ...this.concurrentReads]).then(work);
      this.writeQueue = next.catch(() => undefined);
    }
    return this.track(next);
  }
  async run(
    name: string,
    input: Record<string, unknown>,
    id: string,
    signal?: AbortSignal,
    onEvent = this.options.onEvent,
  ): Promise<ToolResult> {
    return this.withScope(async () => {
      const run = async () =>
        this.execute(await this.prepare(name, input, id, true, signal, onEvent));
      return this.options.session
        ? this.options.session.manager.withWriter(this.options.session.id, run)
        : run();
    });
  }

  private async executeAdmitted(
    call: PreparedToolCall,
    handler: ToolHandler,
    signal: AbortSignal,
    onEvent: ToolExecutionOptions['onEvent'],
  ): Promise<ToolResult> {
    this.check(signal);
    const { name, input, id } = call;
    const options = this.options;
    const checkPath = async () => {
      const denial = await fileWriteDenial(
        name,
        input,
        options.cwd,
        options.sandboxConfig,
        options.sandboxDefaultMode ?? 'workspace-write',
      );
      this.check(signal);
      if (denial) throw new Error(denial);
    };
    let change: OpenChange | undefined;
    // Whatever becomes of the call, what it changed is noted, once.
    const settle = async (limitMs?: number): Promise<RecordedChange | undefined> => {
      const open = change;
      change = undefined;
      return open?.finish(limitMs);
    };
    await this.journal('tool.intent', id, { name, input });
    try {
      let result: ToolResult;
      try {
        await checkPath();
        change = await this.changes?.start(name, input, signal);
        this.check(signal);
        await checkPath();
        result = await this.withDeadline(call, handler, signal);
      } catch (error) {
        this.check(signal);
        result = { content: `Error: ${(error as Error).message}`, isError: true };
      }
      this.check(signal);
      result = await applySpillPolicy(result, {
        source: { toolName: name, callId: id, label: 'result' },
        store:
          options.spillStore ??
          (this.context.sessionDir ? createLocalSpillStore(this.context.sessionDir) : undefined),
        thresholdChars: options.spillThresholdChars,
      });
      this.check(signal);
      await options.hooks?.dispatch({
        event: 'PostToolUse',
        cwd: options.cwd,
        signal,
        triggeredAt: new Date().toISOString(),
        payload: {
          tool: name,
          input,
          result_content: result.content.slice(0, 1000),
          is_error: result.isError ?? false,
        },
      });
      this.check(signal);
      // The tool did its work; a full disk must not turn that into a failure.
      const recorded = await settle().catch(() => undefined);
      if (!result.isError) {
        const path = readPathFor(name, input);
        if (path) this.reads.add(path);
      }
      await this.recordChange(call, recorded, !result.isError);
      this.check(signal);
      await this.journal('tool.result', id, { name, result });
      this.check(signal);
      onEvent?.({ type: 'tool_result', id, result });
      return result;
    } finally {
      // Only on the way out with an error: the turn was stopped, most of the time.
      if (change && this.failure) await change.abandon('it could not be stopped').catch(() => {});
      else if (change) {
        const recorded = await settle(STOPPED_MS).catch(() => undefined);
        await this.recordChange(call, recorded, false);
      }
    }
  }

  /**
   * The ledger lists what changed. A call that failed or was stopped is there only
   * if it did change something; one that worked, if it was meant to.
   */
  private async recordChange(
    { name, input }: PreparedToolCall,
    change: RecordedChange | undefined,
    worked: boolean,
  ): Promise<void> {
    const { ledger, cwd, userMessage, actor } = this.options;
    if (!ledger || !(change?.paths.length || (worked && ledgerKindForTool(name)))) return;
    const owner = this.options.session ?? this.options.changeOwner;
    const record = buildToolCallRecord({
      tool: name,
      input,
      cwd,
      actor,
      intent: userMessage,
      threadId: owner?.id,
      turnId: owner?.turnId,
      change,
      readPaths: [...this.reads],
    });
    await ledger.append('changes', record).catch(() => undefined);
  }

  private async journal(
    type: string,
    callId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const session = this.options.session;
    if (session)
      await session.manager.record(session.id, [{ type, callId, turnId: session.turnId, payload }]);
  }

  private async withDeadline(
    call: PreparedToolCall,
    handler: ToolHandler,
    callerSignal: AbortSignal,
  ): Promise<ToolResult> {
    const ms = resolveToolDeadlineMs(call.name, call.input, this.options.toolDeadlines);
    const controller = new AbortController();
    const signal = AbortSignal.any([callerSignal, controller.signal]);
    let clock!: DeadlineClock;
    let abort!: () => void;
    const interrupted = new Promise<'deadline' | 'aborted'>((resolve) => {
      abort = () => resolve('aborted');
      callerSignal.addEventListener('abort', abort, { once: true });
      const outer = activeService.getStore()?.clock;
      clock = new DeadlineClock(
        ms,
        () => {
          resolve('deadline');
          controller.abort();
        },
        outer,
      );
    });
    const payments = this.paymentsFor(call.id, clock);
    const { askUser } = this.context;
    const context: ToolContext = {
      ...this.context,
      signal,
      payments,
      askUser: askUser && ((request) => clock.whileAsking(() => askUser(request))),
    };
    const execution = Promise.resolve().then(() => {
      this.check(signal);
      return this.withInvocation(signal, () => handler.execute(call.input, context), clock);
    });
    try {
      const result = await Promise.race([execution, interrupted]);
      if (result === 'deadline' || result === 'aborted') {
        controller.abort();
        // Process supervisors escalate on abort concurrently with this bounded drain.
        const warning = payments?.openPaymentWarning();
        // A cancelled turn returns no tool result, so this is the only notice.
        if (warning && result === 'aborted')
          this.options.onEvent?.({ type: 'error', error: warning });
        await this.boundedDrain([execution]);
        if (result === 'aborted') this.check(callerSignal);
        const message = deadlineMessage(call.name, ms!);
        return { content: warning ? `${warning}\n${message}` : message, isError: true };
      }
      return result;
    } finally {
      clock.close();
      callerSignal.removeEventListener('abort', abort);
    }
  }
  private async boundedDrain(work: Promise<unknown>[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(work),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.failure = new Error(
              'cleanup_incomplete: tool did not stop; execution scope revoked',
            );
            this.controller.abort();
            reject(this.failure);
          }, CLEANUP_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async drain(): Promise<void> {
    await this.boundedDrain([...this.pending]);
    if (this.failure) throw this.failure;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.controller.abort();
    await this.drain();
  }
}

/** No ambient plugin filesystem authority during startup or between turns. */
export class ToolExecutionBinding {
  private readonly scopes = new Set<ToolExecutionService>();
  bind(service: ToolExecutionService): () => void {
    this.scopes.add(service);
    return () => {
      this.scopes.delete(service);
    };
  }
  async run(
    name: string,
    input: Record<string, unknown>,
    id: string,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    signal?.throwIfAborted();
    // What a tool asks for while it runs belongs to its own turn, or sub-agent.
    const within = activeService.getStore()?.service;
    if (within) return within.run(name, input, id, signal);
    if (this.scopes.size > 1)
      throw new Error('Plugin capability unavailable: ambiguous concurrent turns');
    const current = this.scopes.values().next().value;
    if (!current) throw new Error('Plugin capability unavailable outside an active turn');
    return current.run(name, input, id, signal);
  }
}
