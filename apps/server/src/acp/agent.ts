// The Agent Client Protocol, version 1, in front of an app-server. An editor
// starts the program, and each of its sessions is a thread like any other.
// What one side has and the other lacks is refused or said, never made up.
// Decision: docs/adr/0017-agent-client-protocol.md

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { McpServerConfig } from '@deepcode/core/config';
import type { Effort, Mode } from '@deepcode/core';
import type {
  ApprovalRequestedEvent,
  CompletedItem,
  ProtocolEvent,
  ProtocolMethod,
  ThreadListResult,
  ThreadSnapshot,
  TurnSnapshot,
  UserInputRequestedEvent,
} from '@deepcode/protocol';

import {
  isRecord,
  RPC,
  RpcError,
  type Params,
  type RpcConnection,
  type RpcHandler,
} from './rpc.js';
import {
  callUpdate,
  content,
  fenced,
  finished,
  kindOf,
  message,
  openCall,
  planOf,
  remark,
  replay,
  textBlock,
  thought,
  type Call,
  type Update,
} from './updates.js';

/** What the settings say about a folder, for the menus of the editor. */
export interface AcpDefaults {
  mode: Mode;
  model: string;
  effort: Effort;
  models: Array<{ id: string; provider: string }>;
  contextWindow(model: string): number;
}

/** What the agent needs from the program around it. */
export interface AcpHost {
  version: string;
  /** To the app-server. */
  request<T>(method: ProtocolMethod, params: Record<string, unknown>): Promise<T>;
  defaults(cwd: string): Promise<AcpDefaults>;
  /** Throws, and says what to do, if there is no key for the model of this folder. */
  assertSignedIn(cwd: string): Promise<void>;
  /** The servers that this session has besides those in the settings. */
  offerMcp(threadId: string, servers: Record<string, McpServerConfig>): void;
  /** The client is done with the session, for now. */
  leave(threadId: string): Promise<void>;
}

interface Session {
  id: string;
  cwd: string;
  defaults: AcpDefaults;
  mode: Mode;
  model: string;
  effort: Effort;
  running?: Running;
  /** Warnings that every turn repeats. */
  told: Set<string>;
}

interface Running {
  turnId?: string;
  cancelled: boolean;
  calls: Map<string, Call>;
  /** The mode that a tool of this turn asked for. */
  nextMode?: Mode;
  end: (reason: string) => void;
  fail: (error: Error) => void;
}

const PAGE = 50;
const NO_ANSWER = 'The user did not answer this question.';

const MODES: Partial<Record<Mode, { name: string; description: string }>> = {
  default: { name: 'Ask before changes', description: 'Asks before it edits or runs commands' },
  acceptEdits: { name: 'Accept edits', description: 'Edits without asking, asks for commands' },
  plan: { name: 'Plan only', description: 'Reads and plans, changes nothing' },
};
const EFFORTS: Record<Effort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};
const SETUP = {
  id: 'deepcode-setup',
  name: 'Set up DeepCode in a terminal',
  description: 'Run `deepcode` in a terminal and enter your API key there, then come back.',
};

export class AcpAgent implements RpcHandler {
  private readonly sessions = new Map<string, Session>();
  private client: { elicitation: boolean; notices: boolean } | undefined;

  constructor(
    private readonly host: AcpHost,
    private readonly connection: Pick<RpcConnection, 'notify' | 'request'>,
  ) {}

  /** Without a way to ask the user, the model is better off without the tool. */
  get deniedTools(): string[] {
    return this.client?.elicitation ? [] : ['AskUserQuestion'];
  }

  async request(method: string, params: Params): Promise<unknown> {
    if (method === 'initialize') return this.initialize(params);
    if (!this.client) throw new RpcError(RPC.invalidRequest, 'The first request is `initialize`');
    switch (method) {
      case 'authenticate':
        if (params.methodId !== SETUP.id) throw invalid('Unknown methodId');
        await this.assertSignedIn(process.cwd());
        return {};
      case 'session/new':
        return this.start(params);
      case 'session/load':
      case 'session/resume':
        return this.open(params, method === 'session/load');
      case 'session/list':
        return this.list(params);
      case 'session/close':
        return this.close(params);
      case 'session/set_title':
        return this.rename(params);
      case 'session/prompt':
        return this.prompt(params);
      case 'session/set_mode': {
        const session = this.session(params);
        this.choose(session, 'mode', params.modeId);
        this.update(session, { ...CONFIG_CHANGED, configOptions: configOptions(session) });
        return {};
      }
      case 'session/set_config_option': {
        const session = this.session(params);
        this.choose(session, params.configId, params.value);
        if (params.configId === 'mode') this.update(session, modeUpdate(session));
        return { configOptions: configOptions(session) };
      }
      default:
        throw new RpcError(RPC.unknownMethod, `Unknown method: ${method}`);
    }
  }

  notify(method: string, params: Params): void {
    if (method === 'session/cancel') this.cancel(this.sessions.get(String(params.sessionId)));
  }

  /** What the app-server reports. */
  receive(event: ProtocolEvent): void {
    if (!('threadId' in event)) return;
    const session = this.sessions.get(event.threadId);
    const running = session?.running;
    if (!running) return;
    switch (event.type) {
      case 'item.delta':
        return this.update(session, message(event.delta));
      case 'reasoning.delta':
        return this.update(session, thought(event.delta));
      case 'turn.steered':
        return this.update(session, {
          ...{ sessionUpdate: 'user_message_chunk', content: textBlock(event.text) },
        });
      case 'tool.started': {
        const call = openCall(session.cwd, event.itemId, event.name, event.input);
        running.calls.set(call.id, call);
        if (!planOf(call)) this.update(session, callUpdate(session.cwd, call));
        return;
      }
      case 'tool.completed': {
        const call = running.calls.get(event.itemId);
        if (!call) return;
        running.calls.delete(call.id);
        this.update(session, finished(call, event.result));
        if (event.result.isError) return;
        if (event.result.data?.enterPlanMode) running.nextMode = 'plan';
        if (event.result.data?.exitPlanMode) running.nextMode = 'default';
        return;
      }
      case 'usage.updated': {
        const { aside, model = session.model, inputTokens, outputTokens } = event.usage;
        if (aside) return;
        return this.update(session, {
          ...{ sessionUpdate: 'usage_update', used: inputTokens + outputTokens },
          size: session.defaults.contextWindow(model),
        });
      }
      case 'approval.requested':
        return void this.askPermission(session, running, event);
      case 'user-input.requested':
        return void this.askQuestion(session, event);
      case 'turn.completed':
      case 'turn.interrupted':
      case 'turn.failed':
        return this.ended(session, running, event.type, event.turn);
    }
  }

  private initialize({ clientCapabilities, protocolVersion }: Params): unknown {
    if (!Number.isInteger(protocolVersion)) throw invalid('protocolVersion is required');
    const { elicitation, session } = isRecord(clientCapabilities) ? clientCapabilities : {};
    this.client = {
      elicitation: isRecord(elicitation) && isRecord(elicitation.form),
      notices: isRecord(session) && isRecord(session.notices),
    };
    return {
      // The only version there is here. A client that wants another one leaves.
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, title: {} },
      },
      agentInfo: { name: 'deepcode', title: 'DeepCode', version: this.host.version },
      authMethods: [SETUP],
    };
  }

  private async start(params: Params): Promise<unknown> {
    const cwd = await folder(params);
    const servers = mcpServers(params.mcpServers);
    const defaults = await this.host.defaults(cwd);
    await this.assertSignedIn(cwd);
    const { id } = await this.host.request<ThreadSnapshot>('thread/start', { cwd });
    return { sessionId: id, ...choices(this.keep(id, cwd, defaults, servers)) };
  }

  private async open(params: Params, withHistory: boolean): Promise<unknown> {
    const cwd = await folder(params);
    const servers = mcpServers(params.mcpServers ?? []);
    const id = text(params, 'sessionId');
    if (this.sessions.get(id)?.running)
      throw new RpcError(RPC.invalidRequest, 'This session is in the middle of a turn');
    const known = await this.host.request<ThreadSnapshot | null>('thread/read', { threadId: id });
    if (!known) throw notFound(id);
    if ((await real(known.cwd)) !== (await real(cwd)))
      throw invalid(`This session belongs to another folder: ${known.cwd}`);
    const defaults = await this.host.defaults(cwd);
    await this.assertSignedIn(cwd);
    const thread = await this.host.request<ThreadSnapshot>('thread/resume', { threadId: id });
    const session = this.keep(id, thread.cwd, defaults, servers);
    if (withHistory) for (const update of replay(thread)) this.update(session, update);
    return choices(session);
  }

  private keep(
    id: string,
    cwd: string,
    defaults: AcpDefaults,
    servers: Record<string, McpServerConfig>,
  ): Session {
    this.host.offerMcp(id, servers);
    const { mode, model, effort } = defaults;
    const session: Session = { id, cwd, defaults, mode, model, effort, told: new Set() };
    this.sessions.set(id, session);
    return session;
  }

  private async list({ cwd, cursor }: Params): Promise<unknown> {
    const from = cursor === undefined || cursor === null ? 0 : Number(cursor);
    if (!Number.isSafeInteger(from) || from < 0) throw invalid('Unknown cursor');
    const { threads } = await this.host.request<ThreadListResult>('thread/list', {});
    const wanted = typeof cwd === 'string' ? await real(cwd) : undefined;
    const here: typeof threads = [];
    for (const thread of threads)
      if (wanted === undefined || (await real(thread.cwd)) === wanted) here.push(thread);
    return {
      sessions: here.slice(from, from + PAGE).map(({ id, cwd, title, updatedAt }) => ({
        ...{ sessionId: id, cwd, updatedAt },
        ...(title && { title }),
      })),
      ...(here.length > from + PAGE && { nextCursor: String(from + PAGE) }),
    };
  }

  private async close(params: Params): Promise<unknown> {
    const session = this.sessions.get(text(params, 'sessionId'));
    if (!session) return {};
    const { running } = session;
    this.cancel(session);
    this.sessions.delete(session.id);
    if (running?.turnId) await this.interrupt(session, running.turnId);
    running?.end('cancelled');
    await this.host.leave(session.id);
    return {};
  }

  private async rename(params: Params): Promise<unknown> {
    const title = text(params, 'title').trim();
    if (!title || title.length > 240) throw invalid('A title has 1 to 240 characters');
    const threadId = text(params, 'sessionId');
    if (!(await this.host.request('thread/read', { threadId }))) throw notFound(threadId);
    await this.host.request('thread/rename', { threadId, title });
    return { title };
  }

  private async prompt(params: Params): Promise<unknown> {
    const session = this.session(params);
    const input = promptText(params.prompt);
    if (session.running)
      throw new RpcError(RPC.invalidRequest, 'This session is in the middle of a turn');
    const { mode, model, effort } = session;
    let running!: Running;
    const ended = new Promise<string>((end, fail) => {
      running = { cancelled: false, calls: new Map(), end, fail };
    });
    // It can fail before anybody waits for it.
    ended.catch(() => undefined);
    session.running = running;
    try {
      const { id } = await this.host.request<TurnSnapshot>('turn/start', {
        threadId: session.id,
        input: { text: input, mode, model, effort },
      });
      running.turnId = id;
      if (running.cancelled) void this.interrupt(session, id);
      return { stopReason: await ended };
    } catch (error) {
      // An error would tell the client that the cancelling went wrong.
      if (running.cancelled) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      session.running = undefined;
    }
  }

  private cancel(session: Session | undefined): void {
    const running = session?.running;
    if (!running || running.cancelled) return;
    running.cancelled = true;
    if (running.turnId) void this.interrupt(session, running.turnId);
  }

  private async interrupt({ id }: Session, turnId: string): Promise<void> {
    await this.host
      .request('turn/interrupt', { threadId: id, turnId })
      // It has ended by itself.
      .catch(() => undefined);
  }

  private ended(
    session: Session,
    running: Running,
    type: 'turn.completed' | 'turn.interrupted' | 'turn.failed',
    turn: TurnSnapshot,
  ): void {
    const errors = turn.items.filter((item) => item.type === 'error');
    const warnings = errors.filter(isWarning);
    for (const { payload } of warnings) this.warn(session, String(payload.message));
    if (running.nextMode && running.nextMode !== session.mode) {
      session.mode = running.nextMode;
      this.update(session, modeUpdate(session));
      this.update(session, { ...CONFIG_CHANGED, configOptions: configOptions(session) });
    }
    if (running.cancelled || type === 'turn.interrupted') return running.end('cancelled');
    if (type === 'turn.completed') return running.end('end_turn');
    const failures = errors.filter((item) => !isWarning(item)).map(({ payload }) => payload);
    const limit = failures.map(({ code }) => LIMITS[String(code)]).find(Boolean);
    const reasons = failures.map(({ message }) => String(message)).join('\n');
    if (!limit) return running.fail(new Error(reasons || 'The turn failed.'));
    this.update(session, message(remark(reasons)));
    running.end(limit);
  }

  private warn(session: Session, warning: string): void {
    if (session.told.has(warning)) return;
    session.told.add(warning);
    const [title = '', ...more] = warning.split('\n');
    this.update(
      session,
      this.client?.notices
        ? {
            ...{ sessionUpdate: 'notice', severity: 'warning', title },
            ...(more.length > 0 && { description: more.join('\n') }),
          }
        : message(remark(warning)),
    );
  }

  /** Only the options we offered can allow anything. */
  private async askPermission(
    session: Session,
    running: Running,
    { requestId, turnId, toolName, reason, rule, itemId }: ApprovalRequestedEvent,
  ): Promise<void> {
    const call = itemId === undefined ? undefined : running.calls.get(itemId);
    const toolCall = {
      toolCallId: call?.id ?? `approval-${requestId}`,
      title: call?.title ?? toolName,
      ...{ kind: kindOf(toolName), status: 'pending' },
      content: [content(fenced(reason)), ...(call?.content ?? [])],
    };
    // A sub-agent wants something, and nobody has told the client of its call.
    if (!call) this.update(session, { sessionUpdate: 'tool_call', ...toolCall });
    const options = [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      ...(rule === undefined
        ? []
        : [{ optionId: 'always', name: `Always allow ${rule} here`, kind: 'allow_always' }]),
      { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
    ];
    let decision = 'deny';
    try {
      const answer = await this.connection.request('session/request_permission', {
        sessionId: session.id,
        ...{ toolCall, options },
      });
      const outcome = isRecord(answer) && isRecord(answer.outcome) ? answer.outcome : {};
      const chosen = options.find(({ optionId }) => optionId === outcome.optionId);
      if (outcome.outcome === 'selected' && chosen) decision = chosen.optionId;
    } catch {
      // A client that can't ask has not said yes.
    }
    const allowed = decision !== 'deny' && session.running === running && !running.cancelled;
    const { toolCallId } = toolCall;
    const status = call ? 'in_progress' : allowed ? 'completed' : 'failed';
    // Of a call that is refused the result says so.
    if (session.running === running && (allowed || !call))
      this.update(session, {
        ...{ sessionUpdate: 'tool_call_update', toolCallId, status },
        ...(call && { content: call.content }),
      });
    await this.host
      .request('approval/respond', {
        ...{ threadId: session.id, turnId, requestId, rule },
        decision: allowed ? decision : 'deny',
      })
      // The turn has ended, and the question with it.
      .catch(() => undefined);
  }

  private async askQuestion(session: Session, event: UserInputRequestedEvent): Promise<void> {
    const { requestId, turnId } = event;
    const answer = this.client?.elicitation ? await this.elicit(session, event) : NO_ANSWER;
    await this.host
      .request('user-input/respond', { threadId: session.id, turnId, requestId, answer })
      .catch(() => undefined);
  }

  private async elicit(
    { id }: Session,
    { question, options, multiSelect }: UserInputRequestedEvent,
  ): Promise<string> {
    const titled = options.map(({ label }) => ({ const: label, title: label }));
    const explained = options.flatMap(({ label, description }) =>
      description ? [`- ${label}: ${description}`] : [],
    );
    const choice = multiSelect
      ? { type: 'array', title: 'Choices', items: { anyOf: titled } }
      : { type: 'string', title: 'Choice', oneOf: titled };
    const answer = await this.connection
      .request('elicitation/create', {
        ...{ sessionId: id, mode: 'form' },
        message: [question, ...explained].join('\n'),
        requestedSchema: {
          type: 'object',
          properties: {
            ...(options.length > 0 && { choice }),
            other: { type: 'string', title: options.length > 0 ? 'Something else' : 'Answer' },
          },
        },
      })
      .catch(() => undefined);
    if (!isRecord(answer) || answer.action !== 'accept' || !isRecord(answer.content))
      return NO_ANSWER;
    const { choice: chosen, other } = answer.content;
    const said = [chosen, other]
      .flat()
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '');
    return said.join(', ') || NO_ANSWER;
  }

  private choose(session: Session, option: unknown, value: unknown): void {
    const known = configOptions(session).find(({ id }) => id === option);
    if (!known) throw invalid('Unknown configId');
    if (!known.options.some((one) => one.value === value)) throw invalid(`Unknown ${known.id}`);
    Object.assign(session, { [known.id]: value });
  }

  private async assertSignedIn(cwd: string): Promise<void> {
    try {
      await this.host.assertSignedIn(cwd);
    } catch (error) {
      throw new RpcError(RPC.authRequired, (error as Error).message);
    }
  }

  private session(params: Params): Session {
    const id = text(params, 'sessionId');
    const session = this.sessions.get(id);
    if (!session) throw notFound(id);
    return session;
  }

  private update({ id }: Session, update: Update): void {
    this.connection.notify('session/update', { sessionId: id, update });
  }
}

const CONFIG_CHANGED = { sessionUpdate: 'config_option_update' };

/** Why a turn stopped, where the protocol has a word for it. */
const LIMITS: Record<string, string> = {
  max_tokens: 'max_tokens',
  budget: 'max_tokens',
  max_turns: 'max_turn_requests',
};

const isWarning = ({ payload }: CompletedItem): boolean => payload.severity === 'warning';

/** The three that every client of DeepCode has, and the one in the settings. */
function modesOf({ defaults }: Session) {
  const own = defaults.mode in MODES ? [] : [defaults.mode];
  return [...(Object.keys(MODES) as Mode[]), ...own].map((id) => ({
    ...{ id, name: MODES[id]?.name ?? id },
    description: MODES[id]?.description ?? 'As in your settings',
  }));
}

const modeUpdate = ({ mode }: Session): Update => ({
  ...{ sessionUpdate: 'current_mode_update', currentModeId: mode },
});

function configOptions(session: Session) {
  const { defaults, mode, model, effort } = session;
  const models = defaults.models.map(({ id, provider }) => ({
    ...{ value: id, name: id, description: provider },
  }));
  if (!models.some(({ value }) => value === defaults.model))
    models.unshift({
      value: defaults.model,
      name: defaults.model,
      description: 'In your settings',
    });
  return [
    {
      ...{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode },
      options: modesOf(session).map(({ id, name, description }) => ({
        ...{ value: id as string, name, description },
      })),
    },
    {
      ...{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model },
      options: models,
    },
    {
      ...{ id: 'effort', name: 'Effort', category: 'thought_level' },
      ...{ type: 'select', currentValue: effort },
      options: Object.entries(EFFORTS).map(([value, name]) => ({ value, name })),
    },
  ];
}

const choices = (session: Session) => ({
  modes: { currentModeId: session.mode, availableModes: modesOf(session) },
  configOptions: configOptions(session),
});

const invalid = (reason: string): RpcError => new RpcError(RPC.invalidParams, reason);
const notFound = (sessionId: string): RpcError =>
  new RpcError(RPC.notFound, 'Unknown session', { sessionId });

function text(params: Params, name: string): string {
  const value = params[name];
  if (typeof value !== 'string' || !value) throw invalid(`${name} is required`);
  return value;
}

async function folder(params: Params): Promise<string> {
  const cwd = text(params, 'cwd');
  if (!isAbsolute(cwd)) throw invalid('cwd is not an absolute path');
  const found = await stat(cwd).catch(() => undefined);
  if (!found?.isDirectory()) throw invalid(`There is no folder ${cwd}`);
  // We did not say that we can, and dropping them silently would hide it.
  if (Array.isArray(params.additionalDirectories) && params.additionalDirectories.length > 0)
    throw invalid('A session has one folder here');
  return cwd;
}

const real = (path: string): Promise<string> => realpath(path).catch(() => path);

/** The parts of a prompt as one text. We asked for text, links and files only. */
export function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) throw invalid('prompt is required');
  const parts = prompt.map((block: unknown): string => {
    if (!isRecord(block)) throw invalid('prompt has something that is not a content block');
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
    if (block.type === 'resource_link' && typeof block.uri === 'string')
      return `[${String(block.name ?? block.uri)}](${local(block.uri)})`;
    const { resource } = block;
    if (block.type === 'resource' && isRecord(resource) && typeof resource.text === 'string')
      return `\n\n${local(String(resource.uri))}:\n${fenced(resource.text)}\n\n`;
    throw invalid(`DeepCode does not read ${String(block.type)} content`);
  });
  const joined = parts.join('').trim();
  if (!joined) throw invalid('prompt is empty');
  return joined;
}

/** The tools of the model take paths and not addresses. */
function local(uri: string): string {
  if (!uri.startsWith('file:')) return uri;
  try {
    // An editor adds the lines it means.
    const { hash } = new URL(uri);
    return fileURLToPath(uri) + hash;
  } catch {
    return uri;
  }
}

/** The names become part of tool names, which only have these characters. */
export function mcpServers(value: unknown): Record<string, McpServerConfig> {
  if (!Array.isArray(value)) throw invalid('mcpServers is required');
  const servers: Record<string, McpServerConfig> = {};
  for (const server of value as unknown[]) {
    if (!isRecord(server) || typeof server.name !== 'string' || !server.name)
      throw invalid('An MCP server has no name');
    const base = server.name.replace(/[^\w-]+/g, '_');
    let name = base;
    for (let n = 2; Object.hasOwn(servers, name); n++) name = `${base}_${n}`;
    servers[name] = mcpServer(server);
  }
  return servers;
}

function mcpServer(server: Record<string, unknown>): McpServerConfig {
  const { name, type, command, args = [], env = [], url, headers = [] } = server;
  if (type === undefined || type === 'stdio') {
    if (typeof command !== 'string' || !command || !isStrings(args))
      throw invalid(`The MCP server ${String(name)} has no command`);
    return { transport: 'stdio', command, args, env: pairs(env) };
  }
  if ((type === 'http' || type === 'sse') && typeof url === 'string')
    return { transport: type, url, headers: pairs(headers) };
  throw invalid(`The MCP server ${String(name)} is of a kind that DeepCode doesn't know`);
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === 'string');

function pairs(value: unknown): Record<string, string> {
  const all: Record<string, string> = {};
  for (const pair of Array.isArray(value) ? (value as unknown[]) : [])
    if (isRecord(pair) && typeof pair.name === 'string') all[pair.name] = String(pair.value ?? '');
  return all;
}
