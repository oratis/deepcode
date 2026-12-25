import { runCommand } from '../hooks/dispatcher.js';
// Credentials — macOS Keychain primary, ~/.deepcode/credentials.json fallback.
// Spec: docs/DEVELOPMENT_PLAN.md §3.4

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SERVICE = 'deepcode';
const KEYCHAIN_ACCOUNT_API = 'deepseek-api-key';
const KEYCHAIN_ACCOUNT_AUTH = 'deepseek-auth-token';

export interface Credentials {
  /** X-Api-Key — primary credential. */
  apiKey?: string;
  /** Bearer token alternative. If both set, Bearer wins. */
  authToken?: string;
  /** Custom DeepSeek API base URL (e.g. for proxies). */
  baseURL?: string;
}

/** credentials.json. The desktop app writes the same file, from Rust. */
interface CredentialsFile extends Credentials {
  /** Keys of the other providers, by provider id. Never used for DeepSeek. */
  providers?: Record<string, { apiKey?: string } | undefined>;
  /** Written by desktop versions up to 0.6.1; nothing read these. */
  api_key?: string;
  auth_token?: string;
  base_url?: string;
}

export interface CredentialsStoreOpts {
  home?: string;
  /** Direct DeepCode data directory override (contains credentials.json). */
  directory?: string;
  /** Force file-backend (skip Keychain) — useful for tests. */
  forceFile?: boolean;
}

export class CredentialsStore {
  private readonly directory: string;
  private readonly useKeychain: boolean;

  constructor(opts: CredentialsStoreOpts = {}) {
    this.directory = opts.directory ?? join(opts.home ?? homedir(), '.deepcode');
    this.useKeychain = !opts.forceFile && platform() === 'darwin';
  }

  filePath(): string {
    return join(this.directory, 'credentials.json');
  }

  /** The DeepSeek connection. */
  async load(): Promise<Credentials> {
    const file = await this.loadFile();
    const baseURL = file.baseURL ?? file.base_url;
    // On macOS `save` keeps the key out of the file, so a key in there was saved
    // later, by the desktop app or by hand. The last one saved wins.
    if (file.apiKey || file.authToken)
      return { apiKey: file.apiKey, authToken: file.authToken, baseURL };
    if (this.useKeychain) {
      const fromKeychain = await this.loadKeychain();
      if (fromKeychain.apiKey || fromKeychain.authToken) return { ...fromKeychain, baseURL };
    }
    return { apiKey: file.api_key, authToken: file.auth_token, baseURL };
  }

  /** The stored key of a provider other than DeepSeek, and only of that one. */
  async loadProviderKey(provider: string): Promise<string | undefined> {
    const { providers } = await this.loadFile();
    if (!providers || !Object.hasOwn(providers, provider)) return undefined;
    const key = providers[provider]?.apiKey;
    return typeof key === 'string' && key.trim() ? key.trim() : undefined;
  }

  async save(creds: Credentials): Promise<void> {
    if (this.useKeychain) {
      await this.saveKeychain(creds);
    }
    // Always also persist baseURL (+ a sentinel) to file
    await this.saveFile(creds);
  }

  async clear(): Promise<void> {
    if (this.useKeychain) {
      await Promise.allSettled([
        execFileAsync('security', [
          'delete-generic-password',
          '-s',
          SERVICE,
          '-a',
          KEYCHAIN_ACCOUNT_API,
        ]),
        execFileAsync('security', [
          'delete-generic-password',
          '-s',
          SERVICE,
          '-a',
          KEYCHAIN_ACCOUNT_AUTH,
        ]),
      ]);
    }
    try {
      await fs.unlink(this.filePath());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private async loadFile(): Promise<CredentialsFile> {
    try {
      const raw = await fs.readFile(this.filePath(), 'utf8');
      return JSON.parse(raw) as CredentialsFile;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
  }

  private async saveFile(creds: Credentials): Promise<void> {
    const path = this.filePath();
    const dir = dirname(path);
    await fs.mkdir(dir, { recursive: true });
    // If Keychain is the source of truth, only write baseURL marker
    const connection: Credentials = this.useKeychain
      ? { baseURL: creds.baseURL }
      : { apiKey: creds.apiKey, authToken: creds.authToken, baseURL: creds.baseURL };
    // The rest of the file is not this connection's: the keys of other providers.
    const toWrite: CredentialsFile = {
      ...(await this.loadFile()),
      apiKey: undefined,
      authToken: undefined,
      api_key: undefined,
      auth_token: undefined,
      base_url: undefined,
      ...connection,
    };
    const data = JSON.stringify(toWrite, null, 2) + '\n';

    // Write to a temp file created with mode 0600, then atomically rename over
    // the target. Writing then chmod-ing the real file leaves a TOCTOU window in
    // which a plaintext apiKey/authToken is briefly readable at the default
    // umask (typically 0644). Creating at 0600 closes that window, and the
    // rename is atomic so readers never see a half-written file.
    const tmp = join(dir, `.credentials.${process.pid}.${Date.now()}.tmp`);
    await fs.writeFile(tmp, data, { mode: 0o600 });
    try {
      await fs.rename(tmp, path);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
    // Belt-and-suspenders: some filesystems ignore the create mode, and a
    // pre-existing target may have had looser perms before this rename.
    await fs.chmod(path, 0o600);
  }

  private async loadKeychain(): Promise<Credentials> {
    const apiKey = await this.kcRead(KEYCHAIN_ACCOUNT_API);
    const authToken = await this.kcRead(KEYCHAIN_ACCOUNT_AUTH);
    return { apiKey, authToken };
  }

  private async saveKeychain(creds: Credentials): Promise<void> {
    if (creds.apiKey) await this.kcWrite(KEYCHAIN_ACCOUNT_API, creds.apiKey);
    if (creds.authToken) await this.kcWrite(KEYCHAIN_ACCOUNT_AUTH, creds.authToken);
  }

  private async kcRead(account: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('security', [
        'find-generic-password',
        '-s',
        SERVICE,
        '-a',
        account,
        '-w',
      ]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async kcWrite(account: string, value: string): Promise<void> {
    await execFileAsync('security', [
      'add-generic-password',
      '-s',
      SERVICE,
      '-a',
      account,
      '-w',
      value,
      '-U',
    ]);
  }
}

/**
 * Resolve credentials at runtime: apiKeyHelper (if set) overrides stored creds.
 * One-shot resolution — use `ApiKeyHelperRefresher` for periodic refresh on
 * 401 / TTL expiry.
 * Spec: docs/DEVELOPMENT_PLAN.md §3.4
 */
export async function resolveCredentials(args: {
  store: CredentialsStore;
  apiKeyHelper?: string;
  apiKeyEnv?: string;
  /** Only the legacy DeepSeek connection may read the unscoped credential store. */
  useStore?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<Credentials> {
  args.signal?.throwIfAborted();
  const stored = args.useStore === false ? {} : await args.store.load();
  const env = args.env ?? process.env;
  const envKey = env[args.apiKeyEnv ?? 'DEEPSEEK_API_KEY']?.trim();
  const legacyToken =
    args.useStore !== false && (!args.apiKeyEnv || args.apiKeyEnv === 'DEEPSEEK_API_KEY')
      ? env.DEEPSEEK_AUTH_TOKEN?.trim()
      : undefined;
  const fallback = envKey
    ? { ...stored, apiKey: envKey, authToken: undefined }
    : legacyToken
      ? { ...stored, apiKey: undefined, authToken: legacyToken }
      : stored;
  if (args.apiKeyHelper) {
    try {
      const { stdout, exitCode } = await runCommand({
        command: args.apiKeyHelper,
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 10_000,
        signal: args.signal,
      });
      args.signal?.throwIfAborted();
      const key = exitCode === 0 ? stdout.trim() : '';
      if (key) {
        return { ...stored, apiKey: key, authToken: undefined };
      }
    } catch {
      // fall through to stored creds
    }
  }
  args.signal?.throwIfAborted();
  return fallback;
}

/**
 * Periodic apiKeyHelper refresher.
 *
 * Spec: docs/DEVELOPMENT_PLAN.md §3.4 — re-execute apiKeyHelper on a TTL and
 * on 401-class failures. Caller wires `.invalidate()` to whenever provider
 * sees auth-failure response.
 *
 * TTL is controlled by env var DEEPCODE_API_KEY_HELPER_TTL_MS (default 300_000).
 */
export interface ApiKeyHelperOpts {
  store: CredentialsStore;
  apiKeyHelper: string;
  ttlMs?: number;
}

export class ApiKeyHelperRefresher {
  private readonly opts: ApiKeyHelperOpts;
  private readonly ttlMs: number;
  private cached: { key: string; expiresAt: number } | null = null;

  constructor(opts: ApiKeyHelperOpts) {
    this.opts = opts;
    this.ttlMs =
      opts.ttlMs ??
      (process.env.DEEPCODE_API_KEY_HELPER_TTL_MS
        ? Number.parseInt(process.env.DEEPCODE_API_KEY_HELPER_TTL_MS, 10)
        : 5 * 60 * 1000);
  }

  /** Get the current key — refresh if expired. */
  async get(): Promise<Credentials> {
    if (this.cached && Date.now() < this.cached.expiresAt) {
      const stored = await this.opts.store.load();
      return { ...stored, apiKey: this.cached.key };
    }
    return this.refresh();
  }

  /** Force a refresh (e.g. on 401). */
  async refresh(): Promise<Credentials> {
    const creds = await resolveCredentials({
      store: this.opts.store,
      apiKeyHelper: this.opts.apiKeyHelper,
    });
    if (creds.apiKey) {
      this.cached = { key: creds.apiKey, expiresAt: Date.now() + this.ttlMs };
    }
    return creds;
  }

  /** Mark the cache stale so next .get() refreshes. */
  invalidate(): void {
    this.cached = null;
  }
}

/** Display-safe redacted form of a credential — first 4 + last 4. */
export function redact(value: string | undefined): string {
  if (!value) return '<not set>';
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}
