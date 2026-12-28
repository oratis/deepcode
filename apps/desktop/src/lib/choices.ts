// Models, efforts and modes as the composer and the settings offer them.
// Functions, because the words depend on the language of the moment.

import { isBuiltinProvider, isLoopback } from '@deepcode/core/dist/providers/catalog.js';
import type { DropdownOption } from '../components/Dropdown.js';
import { t } from './i18n.js';
import { models } from './models.js';
import type { AgentMode, Effort } from './slash-commands.js';
import type { CredentialStatus } from './tauri-api.js';

export function effortLabels(): Record<Effort, string> {
  return {
    low: t('Low'),
    medium: t('Medium'),
    high: t('High'),
    xhigh: t('Extra high'),
    max: t('Max'),
  };
}

export function effortOptions(model: string): DropdownOption<Effort>[] {
  return Object.entries(effortLabels()).map(([value, label]) => {
    const { maxTokens } = models().parameters(model, value as Effort);
    return {
      value: value as Effort,
      label,
      meta: `${(maxTokens / 1000).toFixed(1)}k`,
      description: t('Up to {tokens} tokens per answer. Custom profiles may override it.', {
        tokens: maxTokens.toLocaleString(),
      }),
    };
  });
}

/** Says which models have no stored key. One from the environment may still work. */
export function modelOptions(status: CredentialStatus | null): DropdownOption<string>[] {
  const stored = status && new Set([...status.providers, ...(status.hasKey ? ['deepseek'] : [])]);
  const catalog = models();
  return catalog.models.map(({ id, provider, reasoning, contextWindow }) => ({
    value: id,
    label: id,
    meta: `${Math.round(contextWindow / 1000)}k`,
    description: [
      isBuiltinProvider(provider) ? provider : catalog.nameOf(provider),
      // Of their own models only the user knows.
      ...(isBuiltinProvider(provider)
        ? [reasoning ? t('Thinks first') : t('Answers at once')]
        : []),
      ...(stored && !stored.has(provider) && needsKey(provider)
        ? [t('No stored key (Settings → Models)')]
        : []),
    ].join(' · '),
  }));
}

/** A server on this computer usually works without one. */
export function needsKey(provider: string): boolean {
  if (isBuiltinProvider(provider)) return true;
  const { baseURL, apiKeyEnv } = models().profile(provider);
  return !!apiKeyEnv || !baseURL || !isLoopback(baseURL);
}

export function modeOptions(): DropdownOption<AgentMode>[] {
  return [
    {
      value: 'default',
      label: t('Default'),
      meta: '●',
      description: t('Ask before every tool call that needs approval.'),
    },
    {
      value: 'acceptEdits',
      label: t('Accept edits'),
      meta: '✎',
      description: t('Auto-approve Edit/Write; still ask for Bash and dangerous tools.'),
    },
    {
      value: 'plan',
      label: t('Plan mode'),
      meta: '◐',
      description: t('Read-only — write tools blocked. Use for exploring.'),
    },
    {
      value: 'auto',
      label: t('Auto'),
      meta: '◈',
      description: t('Classify each tool call and apply the configured automatic policy.'),
    },
    {
      value: 'dontAsk',
      label: t("Don't ask"),
      meta: '↯',
      description: t('Deny calls that require approval. Existing allow rules still apply.'),
    },
    {
      value: 'bypassPermissions',
      label: t('Bypass'),
      meta: '⚡',
      description: t(
        'Skip approval prompts. Sandbox, file contract and hook restrictions still apply.',
      ),
    },
  ];
}

export function modeLabel(mode: string): string {
  return modeOptions().find((option) => option.value === mode)?.label ?? mode;
}
