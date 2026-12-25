// Settings → Models: the API key of each provider. Keys go to the Rust backend,
// which stores them; this screen only learns whether there is one.

import { t } from '../lib/i18n.js';
import { useCallback, useEffect, useState, type FormEvent, type JSX } from 'react';
import { PROVIDERS, type ProviderId } from '@deepcode/core/dist/providers/catalog.js';
import { Card, Screen } from '../components/Screen.js';
import { reasonOf } from '../lib/errors.js';
import {
  credentialStatus,
  saveCredentials,
  saveProviderKey,
  type CredentialStatus,
} from '../lib/tauri-api.js';

const NAMES: Record<ProviderId, string> = {
  deepseek: 'DeepSeek',
  kimi: 'Moonshot Kimi',
  glm: 'Zhipu GLM',
};

export function ModelsScreen(): JSX.Element {
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await credentialStatus());
      setError(null);
    } catch (problem) {
      setError(reasonOf(problem));
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);

  return (
    <Screen title={t('Models')} subtitle={t('API keys')}>
      <div style={{ maxWidth: 900, margin: '0 auto' }}>
        <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
          {t(
            'Keys are stored on this computer in ~/.deepcode/credentials.json, which only your account can read. Each key is sent to its own provider only. An environment variable, if DeepCode was started with one, is used instead of the stored key.',
          )}
        </p>
        {error && (
          <p role="alert" style={{ color: 'var(--error)' }}>
            {t('Could not read the stored keys: {error}', { error })}{' '}
            <button type="button" className="btn btn-secondary" onClick={() => void refresh()}>
              {t('Retry')}
            </button>
          </p>
        )}
        {status &&
          (Object.keys(NAMES) as ProviderId[]).map((provider) => (
            <ProviderCard key={provider} provider={provider} status={status} onSaved={refresh} />
          ))}
      </div>
    </Screen>
  );
}

export function ProviderCard({
  provider,
  status,
  onSaved,
}: {
  provider: ProviderId;
  status: CredentialStatus;
  onSaved: () => Promise<void>;
}): JSX.Element {
  const deepseek = provider === 'deepseek';
  const stored = deepseek ? status.hasKey : status.providers.includes(provider);
  const [key, setKey] = useState('');
  const [baseURL, setBaseURL] = useState(status.baseURL ?? '');
  const newURL = deepseek && baseURL.trim() !== (status.baseURL ?? '');
  const ready = key.trim() !== '' || (stored && newURL);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const name = NAMES[provider];

  async function run(action: () => Promise<void>, done: string): Promise<void> {
    setSaving(true);
    setResult(null);
    try {
      await action();
      setKey('');
      setResult({ ok: true, text: done });
      await onSaved();
    } catch (problem) {
      setResult({ ok: false, text: reasonOf(problem) });
    } finally {
      setSaving(false);
    }
  }

  function save(event: FormEvent): void {
    event.preventDefault();
    const apiKey = key.trim();
    if (!ready) return;
    void run(
      () =>
        deepseek
          ? saveCredentials({
              // Without a key only the address changes.
              apiKey: apiKey || undefined,
              baseURL: baseURL.trim() || undefined,
            })
          : saveProviderKey(provider, apiKey),
      t('Saved. The next turn uses it.'),
    );
  }

  return (
    <Card
      title={name}
      actions={<span className="muted">{stored ? t('Key stored') : t('No key')}</span>}
    >
      <form className="provider-key" onSubmit={save} aria-label={t('{name} API key', { name })}>
        <input
          type="password"
          className="input"
          aria-label={stored ? t('New {name} API key', { name }) : t('{name} API key', { name })}
          placeholder={stored ? t('Enter a new key to replace the stored one') : t('API key')}
          value={key}
          disabled={saving}
          onChange={(event) => setKey(event.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
        {deepseek && (
          <input
            type="text"
            className="input"
            aria-label={t('DeepSeek base URL')}
            placeholder={t('Base URL (optional) · {baseURL}', {
              baseURL: PROVIDERS.deepseek.baseURL,
            })}
            value={baseURL}
            disabled={saving}
            onChange={(event) => setBaseURL(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        )}
        <div className="provider-key-actions">
          <button type="submit" className="btn btn-primary" disabled={saving || !ready}>
            {saving
              ? t('Saving…')
              : !stored
                ? t('Save key')
                : key.trim() || !newURL
                  ? t('Replace key')
                  : t('Save URL')}
          </button>
          {stored && !deepseek && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={saving}
              onClick={() => void run(() => saveProviderKey(provider, null), t('Removed.'))}
            >
              {t('Remove key')}
            </button>
          )}
          <span className="muted">
            {t('Environment variable:')} <code>{PROVIDERS[provider].apiKeyEnv}</code>
          </span>
        </div>
        {result && <p role={result.ok ? 'status' : 'alert'}>{result.text}</p>}
      </form>
    </Card>
  );
}
