import type { Effort } from '../types.js';
import type { Reasoning } from './types.js';

export type BuiltinProviderId = 'deepseek' | 'kimi' | 'glm';
/** One of those, or the name of an entry in `settings.providers`. */
export type ProviderId = string;
export interface ProviderProfile {
  /** How a provider of the user's own is shown. Default: its id. */
  name?: string;
  /** OpenAI Chat Completions endpoint. */
  baseURL?: string;
  /** Separate Anthropic Messages endpoint for the experimental SDK engine. */
  anthropicURL?: string;
  /** Name of an environment variable, never the key itself. */
  apiKeyEnv?: string;
  /** Model default when this provider is selected. */
  model?: string;
  /** Explicit limits for custom model IDs. */
  contextWindow?: number;
  maxOutput?: number;
  /** What else it offers. A model named here is asked for here, whatever its name. */
  models?: Array<string | { id: string; contextWindow?: number; maxOutput?: number }>;
}
export type ProviderProfiles = Partial<Record<ProviderId, ProviderProfile>>;
export interface ModelInfo {
  id: string;
  provider: ProviderId;
  contextWindow: number;
  maxOutput: number;
  reasoning: boolean;
}

/** For a model nothing is known about. */
export const DEFAULT_CONTEXT_WINDOW = 32_000;
const DEFAULT_MAX_OUTPUT = 8_192;

const DEEPSEEK = { provider: 'deepseek', contextWindow: 128_000 } as const;

/** Conservative, versioned presets. Custom IDs use an explicit provider profile. */
export const MODEL_CATALOG: readonly ModelInfo[] = [
  // DeepSeek takes 1M tokens. The lower limit is where a conversation is
  // compacted, because every request pays for the whole of it again.
  { id: 'deepseek-chat', ...DEEPSEEK, maxOutput: 8_192, reasoning: false },
  { id: 'deepseek-flash', ...DEEPSEEK, maxOutput: 393_216, reasoning: true },
  { id: 'deepseek-v4-pro', ...DEEPSEEK, maxOutput: 393_216, reasoning: true },
  { id: 'deepseek-reasoner', ...DEEPSEEK, maxOutput: 65_536, reasoning: true },
  { id: 'deepseek-v4-flash', ...DEEPSEEK, maxOutput: 393_216, reasoning: true },
  { id: 'kimi-k2.5', provider: 'kimi', contextWindow: 256_000, maxOutput: 16_384, reasoning: true },
  { id: 'glm-4.7', provider: 'glm', contextWindow: 200_000, maxOutput: 32_768, reasoning: true },
];
export const PROVIDERS: Record<
  BuiltinProviderId,
  { name: string; baseURL: string; apiKeyEnv: string; model: string; anthropicURL?: string }
> = {
  deepseek: {
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: 'deepseek-chat',
  },
  kimi: {
    name: 'Moonshot Kimi',
    baseURL: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    model: 'kimi-k2.5',
    anthropicURL: 'https://api.moonshot.cn/anthropic',
  },
  glm: {
    name: 'Zhipu GLM',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'GLM_API_KEY',
    model: 'glm-4.7',
    anthropicURL: 'https://open.bigmodel.cn/api/anthropic',
  },
};
/** A program on this computer. */
export function isLoopback(url: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
}
export function validateEndpoint(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(value)))
  ) {
    throw new Error(
      'Provider endpoint must use HTTPS (HTTP is allowed only on loopback), without credentials, query or fragment',
    );
  }
  return value.replace(/\/$/, '');
}
export function isBuiltinProvider(id: string): id is BuiltinProviderId {
  return Object.hasOwn(PROVIDERS, id);
}
/** What an entry in `settings.providers` can be called. */
export function validProviderId(id: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(id);
}
export function validModelId(model: unknown): model is string {
  return typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]{0,159}$/.test(model);
}
/**
 * How a model is asked for at DeepSeek itself, which has two left: Flash and V4
 * Pro. The names it took out of service in 2026 stood for Flash without and with
 * thinking, so they go on meaning that. Another server gets every name as it is:
 * it may have a model of that name.
 */
export function deepseekModel(
  model: string,
  baseURL: string,
): { model: string; thinks: boolean } | undefined {
  if (new URL(baseURL).hostname !== 'api.deepseek.com') return undefined;
  switch (model) {
    case 'deepseek-chat':
      return { model: 'deepseek-flash', thinks: false };
    case 'deepseek-reasoner':
    case 'deepseek-v4-flash':
      return { model: 'deepseek-flash', thinks: true };
    default:
      return { model, thinks: true };
  }
}
export const DEEPSEEK_EFFORT_PARAMS: Record<Effort, { maxTokens: number; temperature: number }> = {
  low: { maxTokens: 1500, temperature: 0.2 },
  medium: { maxTokens: 3000, temperature: 0.4 },
  high: { maxTokens: 6000, temperature: 0.6 },
  xhigh: { maxTokens: 8000, temperature: 0.7 },
  max: { maxTokens: 8192, temperature: 0.8 },
};
/** DeepSeek counts the thinking as output, so its limits start higher; the last two are its own. */
const DEEPSEEK_THINKING_PARAMS: Record<Effort, { maxTokens: number; reasoning: Reasoning }> = {
  low: { maxTokens: 16_384, reasoning: 'low' },
  medium: { maxTokens: 32_768, reasoning: 'high' },
  high: { maxTokens: 65_536, reasoning: 'high' },
  xhigh: { maxTokens: 65_536, reasoning: 'high' },
  max: { maxTokens: 131_072, reasoning: 'max' },
};
export interface ModelParameters {
  maxTokens: number;
  temperature?: number;
  reasoning?: Reasoning;
}

/**
 * The models there are for a user: ours, and those of the providers in the
 * settings. Everything that depends on which provider a model belongs to asks
 * here, so that a screen, a budget and the request agree about it.
 */
export class ModelCatalog {
  /** In the settings, or ours. */
  readonly provider: ProviderId;
  readonly models: readonly ModelInfo[];
  readonly #profiles: ProviderProfiles;

  /** Absent if the selected provider isn't described. */
  readonly defaultModel?: string;

  constructor(
    settings: { model?: string; provider?: ProviderId; providers?: ProviderProfiles } = {},
  ) {
    this.provider = settings.provider ?? 'deepseek';
    this.#profiles = settings.providers ?? {};
    // What is wrong with an entry is for `providerErrors` to say. It has no models here.
    const usable = Object.keys(this.#profiles).filter(
      (id) => providerErrors({ providers: { [id]: this.#profiles[id] } }).length === 0,
    );
    const own = usable.flatMap((provider) => {
      const profile = this.profile(provider);
      const { model, models = [], contextWindow = DEFAULT_CONTEXT_WINDOW } = profile;
      const listed = models.map((entry) => (typeof entry === 'string' ? { id: entry } : entry));
      if (!isBuiltinProvider(provider) && model && !listed.some(({ id }) => id === model))
        listed.unshift({ id: model });
      const limits = { contextWindow, maxOutput: profile.maxOutput ?? DEFAULT_MAX_OUTPUT };
      return listed.map((entry) => ({ ...limits, ...entry, provider, reasoning: false }));
    });
    const taken = new Set(own.map(({ id }) => id));
    const ours = MODEL_CATALOG.filter(({ id }) => !taken.has(id)).map((model) => {
      const { contextWindow, maxOutput } = this.profile(model.provider);
      return {
        ...model,
        contextWindow: contextWindow ?? model.contextWindow,
        maxOutput: maxOutput ?? model.maxOutput,
      };
    });
    this.models = [...ours, ...own];
    this.defaultModel =
      settings.model ??
      this.profile(this.provider).model ??
      (isBuiltinProvider(this.provider)
        ? PROVIDERS[this.provider].model
        : own.find(({ provider }) => provider === this.provider)?.id);
  }

  /** Ours first. */
  get providers(): ProviderId[] {
    return [...new Set([...Object.keys(PROVIDERS), ...Object.keys(this.#profiles)])];
  }

  profile(provider: ProviderId): ProviderProfile {
    return (Object.hasOwn(this.#profiles, provider) && this.#profiles[provider]) || {};
  }

  nameOf(provider: ProviderId): string {
    return isBuiltinProvider(provider)
      ? PROVIDERS[provider].name
      : (this.profile(provider).name ?? provider);
  }

  info(model: string): ModelInfo | undefined {
    return this.models.find(({ id }) => id === model);
  }

  providerOf(model: string): ProviderId {
    const listed = this.info(model)?.provider;
    if (listed) return listed;
    return /^(kimi|glm|deepseek)-/i.exec(model)?.[1]?.toLowerCase() ?? this.provider;
  }

  contextWindow(model: string): number {
    const { contextWindow } = this.info(model) ?? this.profile(this.providerOf(model));
    return contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  maxOutput(model: string): number {
    const { maxOutput } = this.info(model) ?? this.profile(this.providerOf(model));
    return maxOutput ?? DEFAULT_MAX_OUTPUT;
  }

  /** Budget is an output limit, not a claim of equivalent reasoning effort. */
  parameters(model: string, effort: Effort = 'medium'): ModelParameters {
    const limit = this.maxOutput(model);
    if (this.providerOf(model) !== 'deepseek') {
      const budgets = { low: 4096, medium: 8192, high: 16384, xhigh: 24576, max: 32768 };
      return { maxTokens: Math.min(budgets[effort] ?? 8192, limit) };
    }
    if (this.info(model)?.reasoning) {
      const { maxTokens, reasoning } =
        DEEPSEEK_THINKING_PARAMS[effort] ?? DEEPSEEK_THINKING_PARAMS.medium;
      return { maxTokens: Math.min(maxTokens, limit), reasoning };
    }
    const { maxTokens, temperature } =
      DEEPSEEK_EFFORT_PARAMS[effort] ?? DEEPSEEK_EFFORT_PARAMS.medium;
    return { maxTokens: Math.min(maxTokens, limit), temperature };
  }
}

const CATALOG = new ModelCatalog();
/** What is known without anybody's settings. */
export function modelInfo(model: string): ModelInfo | undefined {
  return CATALOG.info(model);
}

/** What is wrong with `settings.provider` and `settings.providers`. */
export function providerErrors(settings: Record<string, unknown>): string[] {
  const { provider, providers = {} } = settings;
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers))
    return ['settings.providers must be an object'];
  const errors: string[] = [];
  if (
    provider !== undefined &&
    !(isBuiltinProvider(String(provider)) || Object.hasOwn(providers, String(provider)))
  )
    errors.push(`settings.provider must be deepseek, kimi, glm or a name in settings.providers`);
  for (const [id, value] of Object.entries(providers as Record<string, unknown>)) {
    const where = `settings.providers.${id}`;
    if (isBuiltinProvider(id)) continue;
    if (!validProviderId(id)) {
      errors.push(`${where}: a name has small letters, digits and hyphens, at most 32`);
      continue;
    }
    const profile = (value ?? {}) as ProviderProfile;
    if (typeof profile.baseURL !== 'string') errors.push(`${where} needs a baseURL`);
    if (!profile.model && !profile.models?.length) errors.push(`${where} needs a model`);
  }
  for (const [id, profile] of Object.entries(providers as Record<string, ProviderProfile | null>)) {
    const models: unknown = profile?.models ?? [];
    const named = (entry: string | { id: string } | null) =>
      validModelId(typeof entry === 'string' ? entry : entry?.id);
    if (!Array.isArray(models) || !models.every(named))
      errors.push(`settings.providers.${id}.models must be a list of model names`);
  }
  return errors;
}
