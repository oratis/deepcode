import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readFile, open, rename, readdir, lstat, rm } from 'node:fs/promises';
import type { SessionMeta } from './storage.js';
import type { StoredMessage } from '../types.js';
import {
  acquireSessionLease,
  assertSessionId,
  durableFile,
  privateDirectory,
  syncDirectory,
} from './lease.js';
import { superseded } from './compaction.js';
import {
  THREAD_ITEMS,
  THREAD_SNAPSHOT,
  isItemsPayload,
  withItems,
  type RecordedThread,
} from './thread-record.js';

export interface JournalEvent {
  schemaVersion: 2;
  seq: number;
  eventId: string;
  sessionId: string;
  turnId?: string;
  stepId?: string;
  callId?: string;
  runEpoch: number;
  timestamp: string;
  type: string;
  payloadVersion: number;
  payload: Record<string, unknown>;
}
export type JournalInput = Pick<JournalEvent, 'type' | 'payload'> &
  Partial<Pick<JournalEvent, 'turnId' | 'stepId' | 'callId'>>;
interface Manifest {
  schemaVersion: 2;
  sessionId: string;
  generation: string;
  bytes: number;
  cursor: number;
  sha256: string;
}
export interface SessionProjection {
  cursor: number;
  meta: SessionMeta | null;
  messages: StoredMessage[];
  timeline: JournalEvent[];
  resources: Record<string, unknown>[];
  thread?: Record<string, unknown>;
  deleted: boolean;
  archived: boolean;
}
const known = new Set([
  'session.created',
  'session.meta',
  'session.imported',
  'session.deleted',
  'session.quarantined',
  'session.archived',
  'message.appended',
  'message.observed',
  'context.checkpoint',
  'thread.snapshot',
  'turn.started',
  'turn.finished',
  'model.selected',
  'input.accepted',
  'tool.intent',
  'tool.result',
  'approval.requested',
  'approval.decided',
  'engine.bound',
  'artifact.registered',
]);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function message(value: unknown): value is StoredMessage {
  if (
    !record(value) ||
    !['user', 'assistant'].includes(String(value.role)) ||
    !Array.isArray(value.content)
  )
    return false;
  return value.content.every((block) => {
    if (!record(block)) return false;
    if (block.type === 'text' || block.type === 'thinking') return typeof block.text === 'string';
    if (block.type === 'tool_use')
      return typeof block.id === 'string' && typeof block.name === 'string' && record(block.input);
    if (block.type === 'tool_result')
      return typeof block.tool_use_id === 'string' && typeof block.content === 'string';
    return false;
  });
}
export function validateJournalEvent(event: JournalEvent): void {
  if (
    event.schemaVersion !== 2 ||
    !Number.isSafeInteger(event.seq) ||
    event.seq < 1 ||
    !Number.isSafeInteger(event.runEpoch) ||
    event.runEpoch < 1 ||
    !event.eventId ||
    !event.timestamp ||
    !record(event.payload) ||
    typeof event.type !== 'string'
  )
    throw new Error('Invalid or future journal envelope');
  if (
    event.payloadVersion !== 1 ||
    (!known.has(event.type) && !event.type.startsWith('extension.'))
  )
    throw new Error(`Unsupported required journal event: ${event.type}`);
  const p = event.payload;
  if (
    ['session.created', 'session.meta'].includes(event.type) &&
    (!record(p.meta) ||
      p.meta.id !== event.sessionId ||
      typeof p.meta.cwd !== 'string' ||
      typeof p.meta.createdAt !== 'string' ||
      typeof p.meta.updatedAt !== 'string')
  )
    throw new Error('Invalid journal metadata');
  if (['message.appended', 'message.observed'].includes(event.type) && !message(p.message))
    throw new Error('Invalid journal message');
  if (
    event.type === 'context.checkpoint' &&
    (!Array.isArray(p.messages) || !p.messages.every(message))
  )
    throw new Error('Invalid context checkpoint');
  if (
    event.type === 'thread.snapshot' &&
    (!record(p.thread) || p.thread.id !== event.sessionId || !Array.isArray(p.thread.turns))
  )
    throw new Error('Invalid thread projection');
  if (event.type === THREAD_ITEMS && !isItemsPayload(p))
    throw new Error('Invalid thread projection');
  if (event.type.startsWith('tool.') && (!event.callId || typeof p.name !== 'string'))
    throw new Error('Invalid tool journal identity');
  if (event.type === 'engine.bound' && !['native', 'claude-sdk'].includes(String(p.engine)))
    throw new Error('Unknown session engine');
}
/** Something that has to be understood by whoever goes on with this session. */
function assertWritable({ type, payload }: JournalEvent): void {
  if (type.startsWith('extension.') && payload.required === true)
    throw new Error('Unknown required extension semantics');
}
/** Pure, rebuildable projections. Model checkpoints never erase the audit timeline. */
export function projectJournal(events: readonly JournalEvent[]): SessionProjection {
  for (const event of events) validateJournalEvent(event);
  return project(events);
}
function project(events: readonly JournalEvent[]): SessionProjection {
  const projection: SessionProjection = {
    cursor: 0,
    meta: null,
    messages: [],
    timeline: [],
    resources: [],
    deleted: false,
    archived: false,
  };
  for (const event of events) {
    projection.cursor = event.seq;
    if (event.type === 'session.created' || event.type === 'session.meta')
      projection.meta = event.payload.meta as unknown as SessionMeta;
    if (event.type === 'message.appended')
      projection.messages.push(event.payload.message as unknown as StoredMessage);
    if (event.type === 'context.checkpoint')
      projection.messages = [...(event.payload.messages as StoredMessage[])];
    if (event.type === THREAD_SNAPSHOT)
      projection.thread = event.payload.thread as Record<string, unknown>;
    if (event.type === THREAD_ITEMS)
      projection.thread = withItems(projection.thread as RecordedThread, event.payload);
    if (event.type === 'artifact.registered') projection.resources.push(event.payload);
    if (event.type === 'session.archived') projection.archived = true;
    if (event.type === 'session.deleted') projection.deleted = true;
    projection.timeline.push(event);
  }
  return projection;
}
/** A journal as its writer has it, so that a write does not begin with reading it all. */
interface Loaded {
  manifest: Manifest;
  events: JournalEvent[];
  /** Of each line, in characters. */
  sizes: number[];
  /** Of all bytes so far, to go on with. */
  hash: Hash;
}
interface Scope {
  key: string;
  epoch: number;
  active: boolean;
  tail: Promise<unknown>;
  /** Nobody else writes while the lease is held. Before that everything is read and checked. */
  loaded?: Loaded;
  /** From this size on it is worth a look at what the journal can do without. */
  compactAt: number;
  compacted?: true;
}
const ownership = new AsyncLocalStorage<Scope>();
/** Below this nobody notices, and a new session has a short life of small files. */
const COMPACT_FROM = 256 * 1024;
/** Re-enter only the writer context for callbacks arriving from SDK/plugin transports. */
export function captureJournalWriterScope(): <T>(run: () => T) => T {
  const scope = ownership.getStore();
  return (run) => {
    if (!scope) return run();
    if (!scope.active) throw new Error('Session writer scope has ended');
    return ownership.run(scope, run);
  };
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Committed manifest is the sole visibility boundary. JSONL tails are never guessed. */
export class SessionJournal {
  readonly directory: string;
  constructor(
    readonly root: string,
    readonly id: string,
  ) {
    assertSessionId(id);
    this.directory = join(root, id);
  }
  /** Whether the caller is part of what `withWriter` runs, and that isn't over. */
  held(): boolean {
    const scope = ownership.getStore();
    return scope?.active === true && scope.key === resolve(this.directory);
  }
  async withWriter<T>(operation: () => Promise<T>): Promise<T> {
    const key = resolve(this.directory);
    const held = ownership.getStore();
    if (held?.key === key) {
      if (!held.active) throw new Error('Session writer scope has ended');
      return operation();
    }
    await privateDirectory(this.root);
    await privateDirectory(this.directory);
    const lease = await acquireSessionLease(this.directory, this.id);
    const scope: Scope = {
      key,
      epoch: lease.epoch,
      active: true,
      tail: Promise.resolve(),
      compactAt: COMPACT_FROM,
    };
    try {
      return await ownership.run(scope, operation);
    } finally {
      scope.active = false;
      await scope.tail;
      // A connection or a timer that began in here can keep the scope for long.
      scope.loaded = undefined;
      try {
        if (scope.compacted) await this.dropOldGenerations();
      } finally {
        await lease.release();
      }
    }
  }
  private async manifest(): Promise<Manifest | null> {
    let raw: string;
    try {
      if (!(await lstat(join(this.directory, 'manifest.json'))).isFile())
        throw new Error('Manifest must be a regular file');
      raw = await readFile(join(this.directory, 'manifest.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const m = JSON.parse(raw) as Manifest;
    if (
      m.schemaVersion !== 2 ||
      m.sessionId !== this.id ||
      !/^[a-f0-9-]{36}$/.test(m.generation) ||
      !Number.isSafeInteger(m.bytes) ||
      m.bytes < 0 ||
      !Number.isSafeInteger(m.cursor) ||
      m.cursor < 0 ||
      !/^[a-f0-9]{64}$/.test(m.sha256)
    )
      throw new Error('Invalid or future session manifest');
    return m;
  }
  private async committed(m: Manifest): Promise<{ bytes: Buffer; hash: Hash }> {
    const path = join(this.directory, `journal-${m.generation}.jsonl`);
    if (!(await lstat(path)).isFile()) throw new Error('Journal must be a regular private file');
    const handle = await open(path, 'r');
    try {
      if ((await handle.stat()).size < m.bytes) throw new Error('Committed journal is truncated');
      const bytes = Buffer.alloc(m.bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('Committed journal is truncated');
        offset += bytesRead;
      }
      const hash = createHash('sha256').update(bytes);
      if (hash.copy().digest('hex') !== m.sha256)
        throw new Error('Committed journal checksum mismatch');
      return { bytes, hash };
    } finally {
      await handle.close();
    }
  }
  private parse(m: Manifest, bytes: Buffer): Pick<Loaded, 'events' | 'sizes'> {
    if (bytes.length && bytes[bytes.length - 1] !== 10)
      throw new Error('Committed journal has an incomplete record');
    const lines = bytes.length ? bytes.toString('utf8').trimEnd().split('\n') : [];
    const events = lines.map((line) => JSON.parse(line) as JournalEvent);
    if (events.length !== m.cursor) throw new Error('Journal cursor mismatch');
    const ids = new Set<string>();
    for (const [i, event] of events.entries()) {
      validateJournalEvent(event);
      if (event.seq !== i + 1 || event.sessionId !== this.id || ids.has(event.eventId))
        throw new Error('Journal identity or sequence mismatch');
      ids.add(event.eventId);
    }
    return { events, sizes: lines.map((line) => line.length + 1) };
  }
  private async load(): Promise<Loaded | null> {
    const scope = this.held() ? ownership.getStore() : undefined;
    let manifest = await this.manifest();
    for (;;) {
      if (!manifest) return null;
      const known = scope?.loaded;
      if (known && isDeepStrictEqual(known.manifest, manifest)) return known;
      try {
        const { bytes, hash } = await this.committed(manifest);
        const loaded = { manifest, ...this.parse(manifest, bytes), hash };
        if (scope) scope.loaded = loaded;
        return loaded;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Its writer may have moved on to a compact copy since the manifest was read.
        const { generation }: Manifest = manifest;
        manifest = await this.manifest();
        if (manifest?.generation === generation) throw error;
      }
    }
  }
  /** Everything on record. The events are shared: copy what you want to change. */
  async read(): Promise<JournalEvent[] | null> {
    const loaded = await this.load();
    return loaded && [...loaded.events];
  }
  async projection(): Promise<SessionProjection | null> {
    const loaded = await this.load();
    if (!loaded) return null;
    const projection = project(loaded.events);
    // Callers go on with these two, and a writer reads the same events again.
    if (this.held())
      ({ thread: projection.thread, messages: projection.messages } = structuredClone({
        thread: projection.thread,
        messages: projection.messages,
      }));
    return projection;
  }
  async append(inputs: readonly JournalInput[]): Promise<void> {
    // Snapshot before waiting; a caller cannot change an approved fact during fsync.
    const immutable = structuredClone(inputs);
    return this.withWriter(async () => {
      const scope = ownership.getStore()!;
      const operation = scope.tail.then(async () => {
        if (!scope.active) throw new Error('Session writer scope has ended');
        const existing = await this.load();
        const prior = existing?.events ?? [];
        for (const event of prior) assertWritable(event);
        if (prior.some((event) => event.type === 'session.deleted'))
          throw new Error('Session is deleted');
        if (!immutable.length) return;
        const events: JournalEvent[] = immutable.map((input, i) => ({
          ...input,
          schemaVersion: 2,
          seq: prior.length + i + 1,
          eventId: randomUUID(),
          sessionId: this.id,
          runEpoch: scope.epoch,
          timestamp: new Date().toISOString(),
          payloadVersion: 1,
        }));
        for (const event of events) {
          validateJournalEvent(event);
          assertWritable(event);
        }
        if (!existing && events[0]?.type !== 'session.created')
          throw new Error('A new journal must start with session.created');
        scope.loaded = await this.commit(scope, existing, events);
      });
      scope.tail = operation.catch(() => undefined);
      return operation;
    });
  }
  /** Writes `events` after what there is, or all that is needed to a new file. */
  private async commit(
    scope: Scope,
    existing: Loaded | null,
    events: JournalEvent[],
  ): Promise<Loaded> {
    const lines = events.map((event) => JSON.stringify(event) + '\n');
    // As a reader gets them, which is without what JSON has no words for.
    const added = lines.map((line) => JSON.parse(line) as JournalEvent);
    const all = [...(existing?.events ?? []), ...added];
    const sizes = [...(existing?.sizes ?? []), ...lines.map((line) => line.length)];
    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (total > scope.compactAt) {
      const drop = superseded(all);
      const kept = all.filter((event) => !drop.has(event));
      const left = sizes.reduce((sum, size, i) => (drop.has(all[i]!) ? sum : sum + size), 0);
      // Each time twice as much as is needed may gather, so that the copies cost
      // no more than what was written anyway.
      scope.compactAt = Math.max(COMPACT_FROM, 2 * left);
      if (total >= 2 * left) {
        const loaded = await this.rewrite(kept.map((event, i) => ({ ...event, seq: i + 1 })));
        scope.compacted = true;
        return loaded;
      }
    }
    if (!existing) return this.rewrite(added);

    const addition = Buffer.from(lines.join(''));
    const { generation, bytes } = existing.manifest;
    const handle = await open(join(this.directory, `journal-${generation}.jsonl`), 'r+');
    try {
      // Only bytes outside the committed manifest are repairable.
      await handle.truncate(bytes);
      let written = 0;
      while (written < addition.length) {
        const result = await handle.write(
          addition,
          written,
          addition.length - written,
          bytes + written,
        );
        if (!result.bytesWritten) throw new Error('Journal write made no progress');
        written += result.bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    const hash = existing.hash.copy().update(addition);
    const manifest = await this.publish(generation, bytes + addition.length, all.length, hash);
    return { manifest, events: all, sizes, hash };
  }
  /** A new file with these events, which the manifest then names. */
  private async rewrite(events: JournalEvent[]): Promise<Loaded> {
    const lines = events.map((event) => JSON.stringify(event) + '\n');
    const bytes = Buffer.from(lines.join(''));
    const generation = randomUUID();
    await durableFile(join(this.directory, `journal-${generation}.jsonl`), bytes);
    const hash = createHash('sha256').update(bytes);
    const manifest = await this.publish(generation, bytes.length, events.length, hash);
    return { manifest, events, sizes: lines.map((line) => line.length), hash };
  }
  /** The moment from which on a reader sees it. */
  private async publish(
    generation: string,
    bytes: number,
    cursor: number,
    hash: Hash,
  ): Promise<Manifest> {
    const manifest: Manifest = {
      schemaVersion: 2,
      sessionId: this.id,
      generation,
      bytes,
      cursor,
      sha256: hash.copy().digest('hex'),
    };
    const staged = join(this.directory, `manifest-${randomUUID()}.pending`);
    await durableFile(staged, JSON.stringify(manifest));
    await rename(staged, join(this.directory, 'manifest.json'));
    await syncDirectory(this.directory);
    return manifest;
  }
  /** What a compact copy took the place of, now that nobody writes. */
  private async dropOldGenerations(): Promise<void> {
    const current = await this.manifest();
    if (!current) return;
    for (const name of await readdir(this.directory))
      if (/^journal-.*\.jsonl$/.test(name) && name !== `journal-${current.generation}.jsonl`)
        await rm(join(this.directory, name), { force: true });
  }
  /** Explicit user deletion: publish a minimal tombstone, then remove private payloads. */
  async erase(): Promise<void> {
    await this.withWriter(async () => {
      const scope = ownership.getStore()!;
      const operation = scope.tail.then(async () => {
        if (!scope.active) throw new Error('Session writer scope has ended');
        for (const event of (await this.load())?.events ?? []) assertWritable(event);
        scope.loaded = undefined;
        const epoch = ownership.getStore()!.epoch;
        const now = new Date().toISOString();
        const generation = randomUUID();
        const inputs: JournalInput[] = [
          {
            type: 'session.created',
            payload: { meta: { id: this.id, cwd: '', createdAt: now, updatedAt: now } },
          },
          { type: 'session.deleted', payload: {} },
        ];
        const events = inputs.map((input, index) => ({
          ...input,
          schemaVersion: 2,
          sessionId: this.id,
          seq: index + 1,
          eventId: randomUUID(),
          runEpoch: epoch,
          timestamp: now,
          payloadVersion: 1,
        }));
        const log = `journal-${generation}.jsonl`;
        const bytes = Buffer.from(events.map((event) => JSON.stringify(event) + '\n').join(''));
        await durableFile(join(this.directory, log), bytes);
        const temporary = join(this.directory, `manifest-${randomUUID()}.pending`);
        await durableFile(
          temporary,
          JSON.stringify({
            schemaVersion: 2,
            sessionId: this.id,
            generation,
            bytes: bytes.length,
            cursor: events.length,
            sha256: hash(bytes),
          }),
        );
        await rename(temporary, join(this.directory, 'manifest.json'));
        await syncDirectory(this.directory);
        // Keep ownership history and the tombstone so a retained legacy cache cannot resurrect it.
        for (const name of await readdir(this.directory))
          if (!['leases', 'manifest.json', log].includes(name))
            await rm(join(this.directory, name), { recursive: true, force: true });
        await syncDirectory(this.directory);
      });
      scope.tail = operation.catch(() => undefined);
      return operation;
    });
  }

  static async list(root: string): Promise<string[]> {
    try {
      return (await readdir(root, { withFileTypes: true }))
        .filter(
          (entry) => entry.isDirectory() && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(entry.name),
        )
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
