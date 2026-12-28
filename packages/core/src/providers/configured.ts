import type { DeepCodeSettings } from '../config/types.js';
import { CredentialsStore, resolveCredentials } from '../credentials/index.js';
import { DeepSeekProvider } from './deepseek.js';
import {
  isBuiltinProvider,
  isLoopback,
  ModelCatalog,
  PROVIDERS,
  providerErrors,
  validateEndpoint,
  validModelId,
} from './catalog.js';
import type { Provider, ProviderRunOpts } from './types.js';
import type { Effort } from '../types.js';

export function defaultModel(settings: DeepCodeSettings): string {
  const { defaultModel, provider } = new ModelCatalog(settings);
  if (!defaultModel) throw new Error(unknown(provider));
  return defaultModel;
}
const unknown = (id: string): string =>
  `Unknown provider "${id}". Describe it in settings.providers.${id}, with a baseURL and a model.`;
export interface ConnectionOptions {
  settings: DeepCodeSettings;
  store: CredentialsStore;
  env?: NodeJS.ProcessEnv;
}
export async function resolveProviderConnection(
  options: ConnectionOptions,
  model = defaultModel(options.settings),
  signal?: AbortSignal,
) {
  if (!validModelId(model)) throw new Error('Invalid model ID');
  const { settings, store, env } = options;
  const catalog = new ModelCatalog(settings);
  const id = catalog.providerOf(model);
  const preset = isBuiltinProvider(id) ? PROVIDERS[id] : undefined;
  const profile = catalog.profile(id);
  if (!preset && !profile.baseURL) throw new Error(unknown(id));
  const apiKeyEnv = profile.apiKeyEnv ?? preset?.apiKeyEnv;
  if (apiKeyEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv))
    throw new Error('Invalid API key environment variable name');
  for (const limit of [catalog.contextWindow(model), catalog.maxOutput(model)]) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('Model limits must be positive integers');
  }
  // Without a name for the variable there is none to read, least of all DeepSeek's.
  const credentials = apiKeyEnv
    ? await resolveCredentials({
        store,
        env,
        apiKeyEnv,
        useStore: id === 'deepseek',
        apiKeyHelper: id === 'deepseek' ? settings.apiKeyHelper : undefined,
        signal,
      })
    : {};
  const baseURL = validateEndpoint(
    profile.baseURL ??
      (id === 'deepseek' ? (credentials.baseURL ?? settings.baseURL) : undefined) ??
      preset!.baseURL,
  );
  const apiKey =
    credentials.apiKey ||
    credentials.authToken ||
    (id === 'deepseek' ? undefined : await store.loadProviderKey(id)) ||
    // A server on this computer rarely has one, and does not look at this.
    (!preset && !apiKeyEnv && isLoopback(baseURL) ? 'none' : undefined);
  if (!apiKey) {
    const saved =
      id === 'deepseek'
        ? 'run deepcode to onboard'
        : 'save a key in the desktop app under Settings → Models';
    throw new Error(
      `No ${id} credentials. Set ${apiKeyEnv ?? `providers.${id}.apiKeyEnv in the settings`} or ${saved}.`,
    );
  }
  return { id, model, apiKey, baseURL, profile, maxOutput: catalog.maxOutput(model) };
}

/** Resolves every call independently: switching models never reuses another provider's key. */
export class ConfiguredProvider implements Provider {
  readonly name = 'configured';
  readonly defaultModel: string;
  readonly catalog: ModelCatalog;
  constructor(private readonly options: ConnectionOptions & { fetch?: typeof globalThis.fetch }) {
    const [wrong] = providerErrors(options.settings as Record<string, unknown>);
    if (wrong) throw new Error(wrong);
    this.defaultModel = defaultModel(options.settings);
    this.catalog = new ModelCatalog(options.settings);
  }
  parameters(model: string, effort?: Effort) {
    return this.catalog.parameters(model, effort);
  }
  contextWindow(model: string) {
    return this.catalog.contextWindow(model);
  }
  async runTurn(opts: ProviderRunOpts) {
    const connection = await resolveProviderConnection(this.options, opts.model, opts.signal);
    const { payments } = opts;
    const run = (fetch?: typeof globalThis.fetch) =>
      new DeepSeekProvider({
        apiKey: connection.apiKey,
        baseURL: connection.baseURL,
        provider: connection.id,
        maxOutput: connection.maxOutput,
        fetch,
        // The provider's own timer would run on while a person is being asked.
        timeout: payments && 2 ** 31 - 1,
      }).runTurn(opts);
    return payments ? payments(run, this.options.fetch) : run(this.options.fetch);
  }
}
