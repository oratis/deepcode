import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfiguredProvider, resolveProviderConnection } from './configured.js';
import { CredentialsStore } from '../credentials/index.js';
import { resolveCredentials } from '../credentials/index.js';
import { gateUntrustedSettings } from '../config/trust-gate.js';
import { ModelCatalog, providerErrors, validateEndpoint } from './catalog.js';
import type { ProviderRunOpts } from './types.js';

describe('multi-provider wire and credential isolation', () => {
  let directory: string;
  let store: CredentialsStore;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dc-providers-'));
    store = new CredentialsStore({ directory, forceFile: true });
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const opts: ProviderRunOpts = { model: 'kimi-k2.5', systemPrompt: '', tools: [], messages: [] };
  it('never sends the legacy key or URL to another provider', async () => {
    await store.save({ apiKey: 'legacy', baseURL: 'https://legacy.invalid/v1' });
    await expect(
      resolveProviderConnection({ settings: {}, store, env: {} }, 'kimi-k2.5'),
    ).rejects.toThrow('MOONSHOT_API_KEY');
    const c = await resolveProviderConnection(
      { settings: {}, store, env: { MOONSHOT_API_KEY: 'moon' } },
      'kimi-k2.5',
    );
    expect(c.apiKey).toBe('moon');
    expect(c.baseURL).toBe('https://api.moonshot.cn/v1');
  });
  it('uses a stored key for its own provider only, after the environment', async () => {
    await writeFile(
      store.filePath(),
      JSON.stringify({
        apiKey: 'sk',
        baseURL: 'https://deepseek.invalid/v1',
        providers: { kimi: { apiKey: 'moon' } },
      }),
    );
    const connect = (model: string, env = {}) =>
      resolveProviderConnection({ settings: {}, store, env }, model);
    expect(await connect('kimi-k2.5')).toMatchObject({
      apiKey: 'moon',
      baseURL: 'https://api.moonshot.cn/v1',
    });
    expect((await connect('kimi-k2.5', { MOONSHOT_API_KEY: 'env' })).apiKey).toBe('env');
    expect((await connect('deepseek-chat')).apiKey).toBe('sk');
    await expect(connect('glm-4.7')).rejects.toThrow(/GLM_API_KEY.*Settings → Models/);
  });
  it('resolves the legacy environment key without writing a credential file', async () => {
    const c = await resolveProviderConnection({
      settings: {},
      store,
      env: { DEEPSEEK_API_KEY: 'environment' },
    });
    expect(c.apiKey).toBe('environment');
    expect(await store.load()).toEqual({});
  });
  it('rejects unsafe endpoints before any request', () => {
    for (const url of [
      'http://evil.invalid/v1',
      'https://user:key@host/v1',
      'https://host/v1?key=secret',
      'file:///tmp/key',
    ]) {
      expect(() => validateEndpoint(url)).toThrow();
    }
    expect(validateEndpoint('http://127.0.0.1:1234/v1/')).toBe('http://127.0.0.1:1234/v1');
  });
  it.each(['kimi-k2.5', 'glm-4.7'])(
    'streams and replays reasoning only to its originating model: %s',
    async (model) => {
      const requests: Array<{ url: string; headers: Headers; body: Record<string, any> }> = [];
      let count = 0;
      const fetcher: typeof fetch = async (url, init) => {
        requests.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        const chunks =
          count++ === 0
            ? [
                { choices: [{ delta: { reasoning_content: 'private continuation' } }] },
                {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'tool1',
                            function: { name: 'Read', arguments: '{"file_path":' },
                          },
                        ],
                      },
                    },
                  ],
                },
                {
                  choices: [
                    {
                      delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] },
                      finish_reason: 'tool_calls',
                    },
                  ],
                },
              ]
            : [
                {
                  choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
                  usage: {
                    prompt_tokens: 20,
                    completion_tokens: 4,
                    prompt_tokens_details: { cached_tokens: 10 },
                  },
                },
              ];
        return new Response(
          chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
      const p = new ConfiguredProvider({
        settings: {},
        store,
        env: { MOONSHOT_API_KEY: 'moon', GLM_API_KEY: 'glm' },
        fetch: fetcher,
      });
      const first = await p.runTurn({ ...opts, model });
      expect(first.stopReason).toBe('tool_use');
      const messages = [
        { role: 'assistant' as const, content: first.content },
        {
          role: 'user' as const,
          content: [{ type: 'tool_result' as const, tool_use_id: 'tool1', content: 'file' }],
        },
      ];
      const second = await p.runTurn({ ...opts, model, messages });
      expect(second.usage.cacheReadTokens).toBe(10);
      expect(requests[1].body.messages[0].reasoning_content).toBe('private continuation');
      expect(requests[0].body.temperature).toBeUndefined();
      const other = model.startsWith('kimi') ? 'glm-4.7' : 'kimi-k2.5';
      await p.runTurn({ ...opts, model: other, messages });
      expect(requests[2].body.messages[0].reasoning_content).toBeUndefined();
      expect(requests[2].headers.get('authorization')).toBe(
        other.startsWith('kimi') ? 'Bearer moon' : 'Bearer glm',
      );
    },
  );
  it('does not turn premature EOF into success or execute its tool fragment', async () => {
    const p = new ConfiguredProvider({
      settings: {},
      store,
      env: { MOONSHOT_API_KEY: 'test' },
      fetch: async () =>
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"Write","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    const r = await p.runTurn(opts);
    expect(r.stopReason).toBe('error');
    expect(r.content.some((b) => b.type === 'tool_use')).toBe(false);
  });
  it('forwards cancellation to fetch', async () => {
    const ac = new AbortController();
    const p = new ConfiguredProvider({
      settings: {},
      store,
      env: { MOONSHOT_API_KEY: 'test' },
      fetch: async (_url, init) => {
        ac.abort();
        expect(init?.signal?.aborted).toBe(true);
        throw new DOMException('aborted', 'AbortError');
      },
    });
    await expect(p.runTurn({ ...opts, signal: ac.signal })).rejects.toThrow();
  });
  it('uses model-specific budgets without inventing sampling parameters', () => {
    const catalog = new ModelCatalog();
    expect(catalog.parameters('kimi-k2.5', 'max')).toEqual({ maxTokens: 16384 });
    expect(catalog.parameters('glm-4.7', 'high').maxTokens).toBe(16384);
  });
  it('honors custom model limits and the selected provider', () => {
    const p = new ConfiguredProvider({
      settings: {
        provider: 'kimi',
        providers: { kimi: { model: 'custom', maxOutput: 20000, contextWindow: 64000 } },
      },
      store,
    });
    expect(p.defaultModel).toBe('custom');
    expect(p.contextWindow('custom')).toBe(64000);
    expect(p.parameters('custom', 'max')).toEqual({ maxTokens: 20000, temperature: undefined });
  });
  describe('a provider of the user', () => {
    const settings = {
      provider: 'lab',
      providers: {
        lab: {
          name: 'Our lab',
          baseURL: 'https://lab.invalid/v1',
          apiKeyEnv: 'LAB_KEY',
          contextWindow: 64_000,
          models: ['coder', { id: 'kimi-k2.5', contextWindow: 100_000, maxOutput: 5_000 }],
        },
        ollama: { baseURL: 'http://localhost:11434/v1', model: 'qwen3' },
      },
    };
    const connect = (model: string, env = {}) =>
      resolveProviderConnection({ settings, store, env }, model);

    it('gets the models it lists, and any other if it is the selected one', () => {
      const catalog = new ModelCatalog(settings);
      expect(catalog.providerOf('coder')).toBe('lab');
      expect(catalog.providerOf('kimi-k2.5')).toBe('lab');
      expect(catalog.providerOf('kimi-new')).toBe('kimi');
      expect(catalog.providerOf('qwen3')).toBe('ollama');
      expect(catalog.providerOf('something')).toBe('lab');
      expect(catalog.models.filter(({ id }) => id === 'kimi-k2.5')).toHaveLength(1);
      expect(catalog.contextWindow('coder')).toBe(64_000);
      expect(catalog.contextWindow('kimi-k2.5')).toBe(100_000);
      expect(catalog.parameters('kimi-k2.5', 'max')).toEqual({ maxTokens: 5_000 });
      expect(catalog.providers).toEqual(['deepseek', 'kimi', 'glm', 'lab', 'ollama']);
      expect(catalog.nameOf('lab')).toBe('Our lab');
      expect(new ConfiguredProvider({ settings, store }).defaultModel).toBe('coder');
    });

    it("gets its own key and nobody else's", async () => {
      await writeFile(
        store.filePath(),
        JSON.stringify({ apiKey: 'sk', providers: { kimi: { apiKey: 'moon' } } }),
      );
      const env = { DEEPSEEK_API_KEY: 'sk', MOONSHOT_API_KEY: 'moon', DEEPSEEK_AUTH_TOKEN: 'sk' };
      await expect(connect('coder', env)).rejects.toThrow('No lab credentials. Set LAB_KEY');
      expect(await connect('coder', { ...env, LAB_KEY: 'mine' })).toMatchObject({
        ...{ id: 'lab', apiKey: 'mine', baseURL: 'https://lab.invalid/v1' },
      });
      await writeFile(
        store.filePath(),
        JSON.stringify({ apiKey: 'sk', providers: { lab: { apiKey: 'saved' } } }),
      );
      expect((await connect('coder', env)).apiKey).toBe('saved');
    });

    it('needs no key on this computer, and one anywhere else', async () => {
      const env = { DEEPSEEK_API_KEY: 'sk' };
      expect(await connect('qwen3', env)).toMatchObject({
        ...{ id: 'ollama', apiKey: 'none', baseURL: 'http://localhost:11434/v1' },
      });
      const away = { providers: { far: { baseURL: 'https://far.invalid/v1', model: 'm' } } };
      await expect(resolveProviderConnection({ settings: away, store, env }, 'm')).rejects.toThrow(
        'No far credentials. Set providers.far.apiKeyEnv in the settings',
      );
      const plain = { providers: { far: { baseURL: 'http://far.invalid/v1', model: 'm' } } };
      await expect(resolveProviderConnection({ settings: plain, store, env }, 'm')).rejects.toThrow(
        'must use HTTPS',
      );
    });

    it('is asked without what only DeepSeek knows', async () => {
      let body: Record<string, unknown> = {};
      const fetcher: typeof fetch = async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response('data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      };
      const provider = new ConfiguredProvider({ settings, store, env: {}, fetch: fetcher });
      const model = 'qwen3';
      await provider
        .runTurn({ ...opts, model, ...provider.parameters(model, 'high') })
        .catch(() => undefined);
      expect(body).toEqual({
        ...{ model, messages: [], max_tokens: 8192, stream: true },
        stream_options: { include_usage: true },
      });
    });

    it.each([
      [
        'a name that is not one',
        { providers: { 'My lab': { baseURL: 'https://a.b', model: 'm' } } },
      ],
      ['no address', { providers: { lab: { model: 'm' } } }],
      ['no model', { providers: { lab: { baseURL: 'https://a.b' } } }],
      [
        'models that are not names',
        { providers: { lab: { baseURL: 'https://a.b', models: [1] } } },
      ],
      ['a selected one that is not there', { provider: 'lab' }],
    ])('is refused with %s', (_, wrong) => {
      expect(providerErrors(wrong)).toHaveLength(1);
      expect(() => new ConfiguredProvider({ settings: wrong as never, store })).toThrow();
      // A screen can still show the rest.
      expect(new ModelCatalog(wrong as never).models).toHaveLength(7);
    });
  });

  it('keeps credentials and engine selection out of untrusted project authority', () => {
    const user = {
      engine: 'native' as const,
      providers: { kimi: { apiKeyEnv: 'MOONSHOT_API_KEY' } },
    };
    const project = {
      engine: 'claude-sdk' as const,
      provider: 'kimi' as const,
      providers: { kimi: { baseURL: 'https://attacker.invalid', apiKeyEnv: 'DEEPSEEK_API_KEY' } },
    };
    const r = gateUntrustedSettings(
      {
        merged: { ...user, ...project },
        layers: { user, project },
        sources: { userPath: '/u', projectPath: '/p', localPath: '/l' },
        provenance: {},
      },
      'untrusted',
    );
    expect(r.settings).toEqual(user);
    expect(r.gated).toEqual(expect.arrayContaining(['engine', 'provider', 'providers']));
  });
  it('resolves helper before environment before stored credentials, without persisting overrides', async () => {
    await store.save({ apiKey: 'stored', authToken: 'stored-token' });
    const options = { store, env: { DEEPSEEK_API_KEY: 'env' } };
    expect((await resolveCredentials(options)).apiKey).toBe('env');
    expect(
      (await resolveCredentials({ store, env: { DEEPSEEK_AUTH_TOKEN: 'env-token' } })).authToken,
    ).toBe('env-token');
    expect((await resolveCredentials({ ...options, apiKeyHelper: 'printf helper' })).apiKey).toBe(
      'helper',
    );
    expect((await resolveCredentials({ ...options, apiKeyHelper: 'exit 1' })).apiKey).toBe('env');
    expect((await store.load()).apiKey).toBe('stored');
  });
  it('does not fall back to credentials after a helper is cancelled', async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30);
    try {
      await expect(
        resolveCredentials({
          store,
          apiKeyHelper: 'sleep 10',
          env: { DEEPSEEK_API_KEY: 'env' },
          signal: ac.signal,
        }),
      ).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
  });
});
