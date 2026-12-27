// Phones and other devices that may answer for the user, through a tunnel of
// theirs. Each has a secret of its own; only its hash is kept.
// Decision: docs/adr/0026-remote-approval.md

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { withLock } from '@deepcode/core';

export interface Device {
  id: string;
  /** What it calls itself, on one line. */
  name: string;
  pairedAt: string;
  usedAt: string;
}
interface StoredDevice extends Device {
  /** SHA-256 of its secret. */
  hash: string;
}

/** How long a code for a new device is good for. */
export const PAIRING_MS = 10 * 60_000;
/** A device that stays away for longer has to be paired again. */
const FORGET_AFTER_MS = 30 * 24 * 60 * 60_000;
/** `usedAt` is written at most this often. */
const USED_EVERY_MS = 60 * 60_000;
const MAX_DEVICES = 20;

interface Stored {
  devices: StoredDevice[];
  /** The name that the last host with a tunnel was given. */
  name?: string;
  /** For the next device: SHA-256 of its code, and until when that is good. */
  offer?: { hash: string; until: string };
}

/** Several processes use it: the host, and commands in another terminal. */
export class WebDevices {
  private readonly path: string;

  constructor(home: string) {
    this.path = join(home, 'web-devices.json');
  }

  /** For the links that other commands make. */
  async open(name: string, now = Date.now()): Promise<void> {
    await this.change(now, (stored) => void (stored.name = name));
  }

  /** The name that devices come under. */
  async name(now = Date.now()): Promise<string | undefined> {
    return (await this.read(now)).name;
  }

  /** What a new device shows to be let in, once. An earlier one is not good any more. */
  async offer(now = Date.now()): Promise<string> {
    const code = newSecret();
    const until = new Date(now + PAIRING_MS).toISOString();
    await this.change(now, (stored) => (stored.offer = { hash: hashOf(code), until }));
    return code;
  }

  /** The new device with its secret, or nothing if the code is not good. */
  async pair(
    code: string,
    name: string,
    now = Date.now(),
  ): Promise<{ device: Device; secret: string } | undefined> {
    // Without a lock for whoever only guesses.
    if (!isGood((await this.read(now)).offer, code, now)) return undefined;
    return this.change(now, (stored) => {
      if (!isGood(stored.offer, code, now)) return undefined;
      if (stored.devices.length >= MAX_DEVICES)
        throw new Error(`${MAX_DEVICES} devices are paired. Remove one: deepcode web forget <id>`);
      delete stored.offer;
      const secret = newSecret();
      const at = new Date(now).toISOString();
      const id = randomBytes(6).toString('hex');
      const device = { id, name: oneLine(name), pairedAt: at, usedAt: at, hash: hashOf(secret) };
      stored.devices.push(device);
      return { device: publicOf(device), secret: `${id}.${secret}` };
    });
  }

  /** Whose secret this is, if that device is still paired. */
  async find(credential: string, now = Date.now()): Promise<Device | undefined> {
    const [id, secret = ''] = credential.split('.');
    const { devices } = await this.read(now);
    const device = devices.find((one) => one.id === id);
    if (!device || !isHashOf(device.hash, secret)) return undefined;
    if (now - Date.parse(device.usedAt) > USED_EVERY_MS)
      await this.change(now, (stored) => {
        for (const one of stored.devices)
          if (one.id === id) one.usedAt = new Date(now).toISOString();
      });
    return publicOf(device);
  }

  async paired(id: string, now = Date.now()): Promise<boolean> {
    return (await this.read(now)).devices.some((one) => one.id === id);
  }

  async list(now = Date.now()): Promise<Device[]> {
    return (await this.read(now)).devices.map(publicOf);
  }

  /** Those that were removed: the one with this id, or all, with a code nobody used yet. */
  async forget(id: string, now = Date.now()): Promise<Device[]> {
    return this.change(now, (stored) => {
      const gone = stored.devices.filter((one) => id === 'all' || one.id === id);
      stored.devices = stored.devices.filter((one) => !gone.includes(one));
      if (id === 'all') delete stored.offer;
      return gone.map(publicOf);
    });
  }

  /**
   * @throws If the file is there and makes no sense. Then nobody gets in, and
   * nothing is written over it.
   */
  private async read(now: number): Promise<Stored> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { devices: [] };
      throw error;
    }
    const stored = parse(text);
    if (!stored)
      throw new Error(`${this.path} is damaged. Delete it, and pair your devices again.`);
    return {
      ...stored,
      devices: stored.devices.filter((one) => now - Date.parse(one.usedAt) <= FORGET_AFTER_MS),
    };
  }

  private change<T>(now: number, to: (stored: Stored) => T): Promise<T> {
    return withLock(`${this.path}.lock`, async () => {
      const stored = await this.read(now);
      const result = to(stored);
      const draft = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(draft, `${JSON.stringify({ version: 1, ...stored }, null, 2)}\n`, {
          mode: 0o600,
        });
        await rename(draft, this.path);
      } finally {
        await rm(draft, { force: true });
      }
      return result;
    });
  }
}

const newSecret = (): string => randomBytes(32).toString('base64url');

const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

const isHashOf = (hash: string, secret: string): boolean =>
  timingSafeEqual(Buffer.from(hashOf(secret), 'hex'), Buffer.from(hash, 'hex'));

const isGood = (offer: Stored['offer'], code: string, now: number): boolean =>
  offer !== undefined && now <= Date.parse(offer.until) && isHashOf(offer.hash, code);

const publicOf = ({ id, name, pairedAt, usedAt }: StoredDevice): Device => ({
  ...{ id, name, pairedAt, usedAt },
});

const isHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value));

function parse(text: string): Stored | undefined {
  try {
    const { devices, name, offer } = JSON.parse(text) as Partial<Stored>;
    const whole =
      Array.isArray(devices) &&
      devices.every(
        ({ id, name, pairedAt, usedAt, hash }) =>
          typeof id === 'string' &&
          typeof name === 'string' &&
          isTime(pairedAt) &&
          isTime(usedAt) &&
          isHash(hash),
      ) &&
      (name === undefined || typeof name === 'string') &&
      (offer === undefined || (isHash(offer.hash) && isTime(offer.until)));
    return whole ? { devices, name, offer } : undefined;
  } catch {
    return undefined;
  }
}

/** It ends up in a terminal. */
function oneLine(name: string): string {
  const plain = name.replace(/[^\p{L}\p{N}\p{P} ]/gu, '').trim();
  return plain.slice(0, 40) || 'Device';
}
