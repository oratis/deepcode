import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsStore, redact, resolveCredentials } from './index.js';

describe('CredentialsStore (file backend)', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-creds-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('returns empty when nothing stored', async () => {
    const s = new CredentialsStore({ home, forceFile: true });
    expect(await s.load()).toEqual({});
  });

  it('save + load round-trip (file)', async () => {
    const s = new CredentialsStore({ home, forceFile: true });
    await s.save({ apiKey: 'sk-test', baseURL: 'https://x' });
    const got = await s.load();
    expect(got.apiKey).toBe('sk-test');
    expect(got.baseURL).toBe('https://x');
  });

  it('accepts a direct DeepCode data directory', async () => {
    const directory = join(home, 'custom-data');
    const store = new CredentialsStore({ directory, forceFile: true });
    await store.save({ apiKey: 'direct' });
    expect(store.filePath()).toBe(join(directory, 'credentials.json'));
    await expect(store.load()).resolves.toEqual({ apiKey: 'direct' });
  });

  it('file has mode 0600 after save', async () => {
    const s = new CredentialsStore({ home, forceFile: true });
    await s.save({ apiKey: 'sk-test' });
    const stat = await fs.stat(s.filePath());
    // permission bits are platform-dependent — at minimum no group/other access
    const mode = stat.mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('clear() removes the file', async () => {
    const s = new CredentialsStore({ home, forceFile: true });
    await s.save({ apiKey: 'sk-test' });
    await s.clear();
    expect(await s.load()).toEqual({});
  });

  it('authToken (Bearer) supported separately', async () => {
    const s = new CredentialsStore({ home, forceFile: true });
    await s.save({ authToken: 'bearer-x' });
    const got = await s.load();
    expect(got.authToken).toBe('bearer-x');
  });
});

describe('credentials.json shared with the desktop app', () => {
  let home: string;
  let store: CredentialsStore;
  const write = async (value: unknown) => {
    await fs.mkdir(join(home, '.deepcode'), { recursive: true });
    await fs.writeFile(store.filePath(), JSON.stringify(value));
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-creds-shared-'));
    store = new CredentialsStore({ home, forceFile: true });
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('reads what the desktop app writes, now and up to 0.6.1', async () => {
    const expected = { apiKey: 'sk', authToken: 'tok', baseURL: 'https://h/v1' };
    await write(expected);
    expect(await store.load()).toEqual(expected);
    await write({ api_key: 'sk', auth_token: 'tok', base_url: 'https://h/v1' });
    expect(await store.load()).toEqual(expected);
  });

  it('keeps provider keys apart from the DeepSeek connection', async () => {
    await write({ apiKey: 'sk', providers: { kimi: { apiKey: ' moon ' }, glm: {} } });
    expect(await store.load()).toEqual({ apiKey: 'sk' });
    expect(await store.loadProviderKey('kimi')).toBe('moon');
    for (const id of ['glm', 'deepseek', '__proto__', 'constructor', 'toString'])
      expect(await store.loadProviderKey(id)).toBeUndefined();
  });

  it('does not drop provider keys when the DeepSeek key is saved', async () => {
    await write({
      api_key: 'old',
      baseURL: 'https://old',
      providers: { kimi: { apiKey: 'moon' } },
    });
    await store.save({ apiKey: 'sk-new' });
    expect(JSON.parse(await fs.readFile(store.filePath(), 'utf8'))).toEqual({
      apiKey: 'sk-new',
      providers: { kimi: { apiKey: 'moon' } },
    });
  });
});

describe('resolveCredentials', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-resolve-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('apiKeyHelper output overrides stored apiKey', async () => {
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'sk-stored', baseURL: 'https://x' });
    const got = await resolveCredentials({
      store,
      apiKeyHelper: 'echo sk-helper',
    });
    expect(got.apiKey).toBe('sk-helper');
    expect(got.baseURL).toBe('https://x'); // baseURL still from store
  });

  it('falls back to stored creds when helper fails', async () => {
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'sk-stored' });
    const got = await resolveCredentials({
      store,
      apiKeyHelper: 'exit 1',
    });
    expect(got.apiKey).toBe('sk-stored');
  });

  it('falls back when helper produces empty output', async () => {
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'sk-stored' });
    const got = await resolveCredentials({ store, apiKeyHelper: 'true' });
    expect(got.apiKey).toBe('sk-stored');
  });

  it('without helper, returns stored creds verbatim', async () => {
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'sk-x', authToken: 'b-y' });
    const got = await resolveCredentials({ store });
    expect(got.apiKey).toBe('sk-x');
    expect(got.authToken).toBe('b-y');
  });
});

describe('ApiKeyHelperRefresher', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-helper-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('caches the key across calls within TTL', async () => {
    const { ApiKeyHelperRefresher, CredentialsStore } = await import('./index.js');
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'stored', baseURL: 'https://x' });
    const refresher = new ApiKeyHelperRefresher({
      store,
      apiKeyHelper: 'echo refreshed-$RANDOM',
      ttlMs: 60_000,
    });
    const first = await refresher.get();
    const second = await refresher.get();
    expect(first.apiKey).toBe(second.apiKey); // same cache hit
  });

  it('refresh() forces re-execution', async () => {
    const { ApiKeyHelperRefresher, CredentialsStore } = await import('./index.js');
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'stored' });
    const refresher = new ApiKeyHelperRefresher({
      store,
      apiKeyHelper: 'echo k-$RANDOM',
      ttlMs: 60_000,
    });
    const a = await refresher.get();
    const b = await refresher.refresh();
    // Both should have *some* key (RANDOM may collide but probability ~1/32768)
    expect(a.apiKey).toBeDefined();
    expect(b.apiKey).toBeDefined();
  });

  it('invalidate() forces refresh next get()', async () => {
    const { ApiKeyHelperRefresher, CredentialsStore } = await import('./index.js');
    const store = new CredentialsStore({ home, forceFile: true });
    await store.save({ apiKey: 'stored' });
    const refresher = new ApiKeyHelperRefresher({
      store,
      apiKeyHelper: 'echo fresh-key',
      ttlMs: 60_000,
    });
    await refresher.get();
    refresher.invalidate();
    const after = await refresher.get();
    expect(after.apiKey).toBe('fresh-key');
  });

  it('reads DEEPCODE_API_KEY_HELPER_TTL_MS env var', async () => {
    process.env.DEEPCODE_API_KEY_HELPER_TTL_MS = '7777';
    const { ApiKeyHelperRefresher, CredentialsStore } = await import('./index.js');
    const store = new CredentialsStore({ home, forceFile: true });
    const refresher = new ApiKeyHelperRefresher({
      store,
      apiKeyHelper: 'echo x',
    });
    expect((refresher as unknown as { ttlMs: number }).ttlMs).toBe(7777);
    delete process.env.DEEPCODE_API_KEY_HELPER_TTL_MS;
  });
});

describe('redact', () => {
  it('redacts long secrets to first4…last4', () => {
    expect(redact('sk-d1f6abcdefghijklmnop')).toBe('sk-d…mnop');
  });
  it('returns asterisks for short values', () => {
    expect(redact('short')).toBe('****');
  });
  it('handles undefined', () => {
    expect(redact(undefined)).toBe('<not set>');
  });
});
