// What each request to the model consisted of, so that it can be looked at, or
// sent again, later.
//
// A long conversation is sent anew with every step. So the journal gets only
// what is different from the request before, by the hash of each part. A part is
// a message the journal has anyway, or else a file next to it: the system
// prompt, the definitions of the tools, a summary, an old result that was cut.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ProviderRunOpts, ProviderUsage } from '../providers/types.js';
import type { StoredMessage, ToolDefinition } from '../types.js';
import type { JournalEvent, JournalInput, SessionJournal } from './journal.js';
import { privateDirectory, replaceFile } from './lease.js';

/** All that decides the answer of the model. */
export type ModelRequest = Pick<
  ProviderRunOpts,
  'model' | 'systemPrompt' | 'tools' | 'messages' | 'maxTokens' | 'temperature' | 'reasoning'
>;

/** How a step ended. Absent if nobody was left to say. */
export interface StepOutcome {
  /** What the model said, or that there was no answer. */
  stopReason: string;
  usage?: ProviderUsage;
  error?: string;
}

/** A step as the journal has it. */
export interface RecordedStep {
  /** Its place in the journal. */
  seq: number;
  turnId?: string;
  /** Counted from 1 in each run. */
  step: number;
  at: string;
  provider: string;
  model: string;
  messages: number;
  outcome?: StepOutcome;
}

// Older versions skip what they don't know under this prefix, and keep it.
const REQUEST = 'extension.request';
const STEP = 'extension.step';

interface RequestPayload {
  step: number;
  provider: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  reasoning?: ProviderRunOpts['reasoning'];
  system: string;
  tools: string;
  /** Messages at the start that are those of the request before, whichever run that was of. */
  keep: number;
  /** The hashes of all that follow. */
  add: string[];
}

const DIRECTORY = 'requests';
const hashOf = (json: string): string => createHash('sha256').update(json).digest('hex');

/** Writes down the requests of one run. */
export class RequestRecorder {
  readonly #journal: SessionJournal;
  readonly #turnId: string | undefined;
  /** Messages and files that are there already. */
  #stored: Set<string> | undefined;
  #before: string[] = [];
  #step = 0;

  constructor(journal: SessionJournal, turnId?: string) {
    this.#journal = journal;
    this.#turnId = turnId;
  }

  /** The journal has this message now. */
  appended(message: StoredMessage): void {
    this.#stored?.add(hashOf(JSON.stringify(message)));
  }

  /** Before the model is asked: a request that is out has to be on record. */
  async asking(provider: string, request: ModelRequest): Promise<void> {
    if (!this.#stored) {
      const events = (await this.#journal.read()) ?? [];
      this.#stored = new Set(messagesIn(events).keys());
      this.#before = hashesAfter(events);
    }
    const messages: string[] = [];
    for (const message of request.messages) messages.push(await this.#keep(message));
    let keep = 0;
    while (keep < messages.length && messages[keep] === this.#before[keep]) keep++;
    this.#before = messages;
    const { model, maxTokens, temperature, reasoning } = request;
    const payload: RequestPayload = {
      step: ++this.#step,
      provider,
      model,
      maxTokens,
      temperature,
      reasoning,
      system: await this.#keep(request.systemPrompt),
      tools: await this.#keep(request.tools),
      keep,
      add: messages.slice(keep),
    };
    await this.#journal.append([{ type: REQUEST, turnId: this.#turnId, payload: { ...payload } }]);
  }

  /** The event that says how the last step ended. */
  ended(outcome: StepOutcome): JournalInput {
    return { type: STEP, turnId: this.#turnId, payload: { step: this.#step, ...outcome } };
  }

  async #keep(part: unknown): Promise<string> {
    const json = JSON.stringify(part);
    const hash = hashOf(json);
    if (this.#stored!.has(hash)) return hash;
    const directory = join(this.#journal.directory, DIRECTORY);
    await privateDirectory(directory);
    // The same content if it is there, or what a crash left of it.
    await replaceFile(join(directory, `${hash}.json`), json);
    this.#stored!.add(hash);
    return hash;
  }
}

/** Every message the journal has, by its hash. */
function messagesIn(events: readonly JournalEvent[]): Map<string, StoredMessage> {
  const found = new Map<string, StoredMessage>();
  const add = (message: unknown) =>
    found.set(hashOf(JSON.stringify(message)), message as StoredMessage);
  for (const { type, payload } of events) {
    if (type === 'message.appended' || type === 'message.observed') add(payload.message);
    if (type === 'context.checkpoint') for (const message of payload.messages as []) add(message);
  }
  return found;
}

/** The messages of the last request: each one says how much of the one before it keeps. */
function hashesAfter(events: readonly JournalEvent[]): string[] {
  const hashes: string[] = [];
  for (const { keep, add } of events.filter(isRequest).map(payloadOf)) {
    if (keep > hashes.length) throw new Error('The record of this request is incomplete');
    hashes.length = keep;
    hashes.push(...add);
  }
  return hashes;
}

const isRequest = (event: JournalEvent): boolean => event.type === REQUEST;
const payloadOf = (event: JournalEvent): RequestPayload =>
  event.payload as unknown as RequestPayload;

/** The requests of the main conversation, in the order they were sent. */
export function recordedSteps(events: readonly JournalEvent[]): RecordedStep[] {
  const steps: RecordedStep[] = [];
  for (const event of events) {
    if (isRequest(event)) {
      const { step, provider, model, keep, add } = payloadOf(event);
      const { seq, turnId, timestamp: at } = event;
      steps.push({ seq, turnId, step, at, provider, model, messages: keep + add.length });
    } else if (event.type === STEP) {
      const last = steps.at(-1);
      if (last && last.turnId === event.turnId && last.step === event.payload.step) {
        const { stopReason, usage, error } = event.payload as unknown as StepOutcome;
        last.outcome = { stopReason, usage, error };
      }
    }
  }
  return steps;
}

/** The request at `seq` exactly as the provider got it. */
export async function rebuildRequest(journal: SessionJournal, seq: number): Promise<ModelRequest> {
  const all = (await journal.read()) ?? [];
  const events = all.slice(0, seq);
  const event = events.at(-1);
  if (!event || !isRequest(event)) throw new Error(`No request to a model at ${seq}`);
  const { system, tools, model, maxTokens, temperature, reasoning } = payloadOf(event);

  const hashes = hashesAfter(events);
  // A message may only be in a later record: superseded ones are dropped.
  const known = messagesIn(all);
  const read = async <T>(hash: string): Promise<T> => {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Not the hash of a part of a request');
    const json = await readFile(join(journal.directory, DIRECTORY, `${hash}.json`), 'utf8');
    if (hashOf(json) !== hash) throw new Error('A part of this request was changed since');
    return JSON.parse(json) as T;
  };
  return {
    model,
    systemPrompt: await read<string>(system),
    tools: await read<ToolDefinition[]>(tools),
    messages: await Promise.all(hashes.map((hash) => known.get(hash) ?? read<StoredMessage>(hash))),
    maxTokens,
    temperature,
    reasoning,
  };
}
