// One task done several times over, each time in a workspace of its own.
// Decision: docs/adr/0022-attempts.md

import { randomBytes } from 'node:crypto';

import {
  MAX_ATTEMPTS,
  MIN_ATTEMPTS,
  type Attempt,
  type AttemptsKeepResult,
  type AttemptsReadResult,
  type AttemptsStartResult,
  type ProtocolRequest,
  type ThreadListEntry,
  type ThreadSnapshot,
  type TurnInput,
  type TurnSnapshot,
  type WorkspaceCreateParams,
  type WorkspaceDiffResult,
  type WorkspaceRecord,
} from '@deepcode/protocol';

import type { ChangeService } from './change-requests.js';
import {
  optionalString,
  requiredId,
  requiredString,
  RequestValidationError,
} from './request-params.js';
import type { SessionsPort } from './session-messages.js';
import { lastWords } from './turn-text.js';
import type { WorkspaceService } from './workspace-requests.js';

const MAX_TASK_CHARS = 100_000;
const MAX_FILES = 300;
const MAX_ANSWER_CHARS = 2_000;
/** A commit takes up to 2,000 files. More than this many commits is no attempt. */
const MAX_COMMITS = 10;

/** What this needs from the server. */
export interface AttemptsPort {
  threads(): Promise<ThreadListEntry[]>;
  read(threadId: string): Promise<ThreadSnapshot>;
  state: SessionsPort['state'];
  /** A new session in that folder. */
  open(cwd: string, title: string): Promise<string>;
  begin(threadId: string, input: TurnInput): Promise<void>;
  /** Stops the turns in that folder, and resolves when they are over. */
  stop(cwd: string): Promise<void>;
  /** Closes what sessions keep open there. */
  leave(cwd: string): Promise<void>;
}

/** Core's workspace manager. */
export interface AttemptWorkspaces extends Pick<WorkspaceService, 'list' | 'archive'> {
  create(
    params: WorkspaceCreateParams & Required<Pick<WorkspaceRecord, 'attempt'>>,
  ): Promise<WorkspaceRecord>;
  /** Resolves when no setup script runs there any more. */
  settled(workspaceId: string): Promise<WorkspaceRecord>;
}

/** Answers `attempts/*`. Like the others, passed in by the host that serves it. */
export class Attempts {
  private host?: AttemptsPort;
  /** Those whose turn has not begun yet. */
  private readonly preparing = new Map<string, Promise<void>>();
  /** Why a turn did not begin. */
  private readonly problems = new Map<string, string>();
  /** Sets that are being decided. */
  private readonly deciding = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(
    private readonly workspaces: AttemptWorkspaces,
    private readonly changes: Pick<ChangeService, 'status' | 'commit'>,
    /** `start`: from where the work on the branch began. */
    private readonly diff: (cwd: string, base: 'HEAD' | 'start') => Promise<WorkspaceDiffResult>,
  ) {}

  connect(host: AttemptsPort): void {
    this.host = host;
  }

  handle({ method, params }: ProtocolRequest): Promise<unknown> {
    if (method === 'attempts/start') return this.start(params);
    if (method === 'attempts/read') return this.read(requiredId(params, 'set'));
    return this.keep(params);
  }

  /**
   * Resolves when nothing goes on here any more. What it may wait for, the
   * setup scripts and commits, has to be closed at the same time.
   */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.preparing.values(), ...this.deciding.values()]);
  }

  private get port(): AttemptsPort {
    if (!this.host) throw new Error('Attempts have no server');
    return this.host;
  }

  private async start(params: Record<string, unknown>): Promise<AttemptsStartResult> {
    const source = requiredString(params, 'source');
    const baseRef = optionalString(params, 'baseRef');
    const { choices, input } = requested(params);
    const set = `set-${randomBytes(6).toString('hex')}`;
    const task = [...input.text.trim().split('\n')[0]!.trim()].slice(0, 60).join('');
    const create = (index: number, from = baseRef) =>
      this.workspaces.create({
        source,
        ...(from !== undefined && { baseRef: from }),
        name: `${task} (${index + 1})`,
        attempt: { set, number: index + 1, of: choices.length },
      });
    const first = await create(0);
    // A comparison needs one starting point, whatever is committed meanwhile.
    const others = await Promise.allSettled(
      choices.slice(1).map((_, index) => create(index + 1, first.baseCommit)),
    );
    const made = [first, ...others.flatMap((of) => (of.status === 'fulfilled' ? of.value : []))];
    const failed = others.find((of) => of.status === 'rejected');
    if (failed) {
      // They are empty. All or none: two of three is not what was asked for.
      await Promise.allSettled(made.map(({ id }) => this.workspaces.archive(id)));
      throw failed.reason;
    }
    for (const [index, { id, path, name }] of made.entries()) {
      const threadId = await this.port.open(path, name);
      this.prepare(id, threadId, { ...input, ...choices[index] });
    }
    return { set };
  }

  /** The turn begins when the setup script is done, whether or not that went well. */
  private prepare(id: string, threadId: string, input: TurnInput): void {
    const done = this.workspaces
      .settled(id)
      .then(() => this.port.begin(threadId, input))
      .catch((error: unknown) => void this.problems.set(id, (error as Error).message))
      .finally(() => this.preparing.delete(id));
    this.preparing.set(id, done);
  }

  private async members(set: string): Promise<WorkspaceRecord[]> {
    const found = (await this.workspaces.list()).filter(({ attempt }) => attempt?.set === set);
    if (!found.length) throw new RequestValidationError('There are no such attempts');
    return found.sort((a, b) => a.attempt!.number - b.attempt!.number);
  }

  private async read(set: string): Promise<AttemptsReadResult> {
    const [members, threads] = await Promise.all([this.members(set), this.port.threads()]);
    let asked = '';
    const attempts = await Promise.all(
      members.map(async (workspace): Promise<Attempt> => {
        const { id, path, attempt } = workspace;
        // The first one in the folder. The user may have begun others there since.
        const entry = threads
          .filter(({ cwd }) => cwd === path)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        const thread = entry && (await this.port.read(entry.id));
        const input = thread?.turns[0]?.items.find(({ type }) => type === 'user_message')?.payload;
        asked ||= String(input?.text ?? '');
        const last = thread?.turns.at(-1);
        const gone = workspace.state === 'archived' || workspace.state === 'missing';
        let files: Attempt['files'] = [];
        let error = this.problems.get(id) ?? problemOf(last);
        if (!gone && workspace.state !== 'creating')
          try {
            files = (await this.diff(path, 'start')).files.map(
              ({ path, status, additions, deletions }) => ({ path, status, additions, deletions }),
            );
          } catch (cause) {
            error ??= (cause as Error).message;
          }
        const doing = entry ? this.port.state(entry.id) : 'idle';
        return {
          ...{ number: attempt!.number, workspace },
          state: gone
            ? 'put-away'
            : this.preparing.has(id)
              ? 'preparing'
              : doing === 'waiting for the user'
                ? 'waiting-for-user'
                : doing === 'working'
                  ? 'working'
                  : last?.status === 'in_progress'
                    ? // DeepCode was closed in the middle of it.
                      'interrupted'
                    : (last?.status ?? 'idle'),
          ...(entry && { threadId: entry.id }),
          ...(typeof input?.model === 'string' && { model: input.model }),
          turns: (thread?.turns ?? []).map(({ items: _items, ...turn }) => turn),
          answer: last ? shortened(lastWords(last)) : '',
          files: files.slice(0, MAX_FILES),
          moreFiles: files.length > MAX_FILES,
          ...(error && { error }),
        };
      }),
    );
    return { set, task: asked, attempts };
  }

  /**
   * One stays as it is. What the others did is committed to their branches, and
   * their folders go. Nothing is lost, and one that can't be put away stays.
   */
  private async keep(params: Record<string, unknown>): Promise<AttemptsKeepResult> {
    const set = requiredId(params, 'set');
    const kept = requiredId(params, 'workspaceId');
    const { others } = params;
    if (!Array.isArray(others)) throw new RequestValidationError('others is required');
    if (this.deciding.has(set))
      throw new RequestValidationError('This is being done already. Wait until it is over.');
    const work = this.putOthersAway(set, kept, others);
    this.deciding.set(set, work);
    try {
      return { others: await work };
    } finally {
      this.deciding.delete(set);
    }
  }

  private async putOthersAway(
    set: string,
    kept: string,
    seen: unknown[],
  ): Promise<AttemptsKeepResult['others']> {
    const members = await this.members(set);
    const chosen = members.find(({ id }) => id === kept);
    if (!chosen || chosen.state === 'archived' || chosen.state === 'missing')
      throw new RequestValidationError('That attempt is not there any more');
    const others = members.filter(({ id, state }) => id !== kept && state !== 'archived');
    if (seen.length !== others.length || !others.every(({ id }) => seen.includes(id)))
      throw new RequestValidationError('The attempts have changed since. Nothing was done.');
    return Promise.all(
      others.map(async (workspace) => {
        const { id: workspaceId, attempt, branch } = workspace;
        const result = { workspaceId, number: attempt!.number, branch };
        try {
          return { ...result, branch: await this.putAway(workspace, chosen) };
        } catch (error) {
          return { ...result, error: (error as Error).message };
        }
      }),
    );
  }

  private async putAway(workspace: WorkspaceRecord, chosen: WorkspaceRecord): Promise<string> {
    const { id, path, state } = workspace;
    if (state !== 'missing') {
      // It would begin in a folder that is about to go.
      if (this.preparing.has(id))
        throw new Error('Its setup script still runs. Try again when that is over.');
      await this.port.stop(path);
      for (let commits = 0; commits < MAX_COMMITS && !this.closed; commits++) {
        const files = (await this.diff(path, 'HEAD')).uncommitted ?? [];
        // Another repository in there has no version. Archiving says so, and refuses.
        const own = files.flatMap(({ path, version }) => (version ? [{ path, version }] : []));
        if (!own.length) break;
        const { branch = '', head = '' } = await this.changes.status(path);
        await this.changes.commit(path, {
          ...{ branch, head, files: own },
          message: `Attempt ${workspace.attempt!.number}: ${workspace.name}\n\nPut away in DeepCode, where attempt ${chosen.attempt!.number} was chosen.`,
        });
      }
    }
    if (this.closed) throw new Error('DeepCode is closing');
    const { keptBranch } = await this.workspaces.archive(id, (folder) => this.port.leave(folder));
    return keptBranch;
  }
}

function requested(params: Record<string, unknown>): {
  choices: Array<Pick<TurnInput, 'model'>>;
  input: TurnInput;
} {
  const given = (params.input ?? {}) as Record<string, unknown>;
  const text = requiredString(given, 'text');
  if (!text.trim() || text.length > MAX_TASK_CHARS)
    throw new RequestValidationError(`text must have 1 to ${MAX_TASK_CHARS} characters`);
  const { attempts } = params;
  if (!Array.isArray(attempts) || attempts.length < MIN_ATTEMPTS || attempts.length > MAX_ATTEMPTS)
    throw new RequestValidationError(`attempts must be ${MIN_ATTEMPTS} to ${MAX_ATTEMPTS}`);
  const model = (value: unknown): Pick<TurnInput, 'model'> => {
    const chosen = optionalString((value ?? {}) as Record<string, unknown>, 'model');
    return chosen ? { model: chosen } : {};
  };
  const [effort, mode] = [optionalString(given, 'effort'), optionalString(given, 'mode')];
  return {
    choices: attempts.map(model),
    // Named one by one: a client can't put anything else into a turn this way.
    input: { text, ...model(given), ...(effort && { effort }), ...(mode && { mode }) },
  };
}

function problemOf(turn: TurnSnapshot | undefined): string | undefined {
  if (turn?.status !== 'failed') return undefined;
  const message = [...turn.items].reverse().find(({ type }) => type === 'error')?.payload.message;
  return typeof message === 'string' ? shortened(message) : undefined;
}

function shortened(text: string): string {
  return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…` : text;
}
