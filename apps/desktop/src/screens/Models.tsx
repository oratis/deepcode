// Settings → Models: the API key of each provider, and providers of the user's
// own. Keys go to the Rust backend, which stores them; this screen only learns
// whether there is one. Everything else about a provider is in the settings file.

import { t } from '../lib/i18n.js';
import { useCallback, useEffect, useState, type FormEvent, type JSX } from 'react';
import {
  isBuiltinProvider,
  PROVIDERS,
  validateEndpoint,
  type ProviderProfile,
  type ProviderProfiles,
} from '@deepcode/core/dist/providers/catalog.js';
import { Card, Screen } from '../components/Screen.js';
import { needsKey } from '../lib/choices.js';
import { reasonOf } from '../lib/errors.js';
import { models } from '../lib/models.js';
import {
  credentialStatus,
  loadSettingsFile,
  saveCredentials,
  saveProviderKey,
  saveSettingsFile,
  type CredentialStatus,
} from '../lib/tauri-api.js';

export function ModelsScreen(): JSX.Element {
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [stored] = await Promise.all([credentialStatus(), loadSettingsFile()]);
      setStatus(stored);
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
          models().providers.map((provider) => (
            <ProviderCard key={provider} provider={provider} status={status} onSaved={refresh} />
          ))}
        {status && <AddProvider onSaved={refresh} />}
      </div>
    </Screen>
  );
}

export function ProviderCard({
  provider,
  status,
  onSaved,
}: {
  provider: string;
  status: CredentialStatus;
  onSaved: () => Promise<void>;
}): JSX.Element {
  const deepseek = provider === 'deepseek';
  const own = isBuiltinProvider(provider) ? undefined : models().profile(provider);
  const stored = deepseek ? status.hasKey : status.providers.includes(provider);
  const [key, setKey] = useState('');
  const [baseURL, setBaseURL] = useState(status.baseURL ?? '');
  const newURL = deepseek && baseURL.trim() !== (status.baseURL ?? '');
  const ready = key.trim() !== '' || (stored && newURL);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const name = models().nameOf(provider);
  const variable = own ? own.apiKeyEnv : PROVIDERS[provider as 'deepseek'].apiKeyEnv;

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
      actions={
        <span className="muted">
          {stored ? t('Key stored') : needsKey(provider) ? t('No key') : t('Needs no key')}
        </span>
      }
    >
      {own && (
        <p className="muted provider-about">
          <code>{own.baseURL}</code>
          <br />
          {models()
            .models.filter((model) => model.provider === provider)
            .map(({ id }) => id)
            .join(', ')}
        </p>
      )}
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
          {own && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={saving}
              onClick={() =>
                void run(async () => {
                  if (stored) await saveProviderKey(provider, null);
                  await removeProvider(provider);
                }, t('Removed.'))
              }
            >
              {t('Remove provider')}
            </button>
          )}
          {variable && (
            <span className="muted">
              {t('Environment variable:')} <code>{variable}</code>
            </span>
          )}
        </div>
        {result && <p role={result.ok ? 'status' : 'alert'}>{result.text}</p>}
      </form>
    </Card>
  );
}

/** Out of the settings, with what in there would point to nothing. */
async function removeProvider(provider: string): Promise<void> {
  const gone = models().models.filter((model) => model.provider === provider);
  const settings = { ...(await loadSettingsFile()) };
  const providers = { ...(settings.providers as ProviderProfiles) };
  delete providers[provider];
  settings.providers = providers;
  if (settings.provider === provider) delete settings.provider;
  if (gone.some(({ id }) => id === settings.model)) delete settings.model;
  await saveSettingsFile(settings);
}

/** Any server with an OpenAI-compatible endpoint. */
function AddProvider({ onSaved }: { onSaved: () => Promise<void> }): JSX.Element {
  const empty = { name: '', baseURL: '', models: '', key: '' };
  const [form, setForm] = useState(empty);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const offered = form.models.split(/[\s,]+/).filter(Boolean);
  const ready = form.name.trim() && form.baseURL.trim() && offered.length > 0;

  async function add(): Promise<string> {
    const name = form.name.trim();
    const id = idOf(name);
    if (!id) throw new Error(t('The name needs a letter from a to z.'));
    const baseURL = validateEndpoint(form.baseURL.trim());
    const settings = await loadSettingsFile();
    const providers = (settings.providers ?? {}) as ProviderProfiles;
    if (isBuiltinProvider(id) || Object.hasOwn(providers, id))
      throw new Error(t('There is a provider of that name.'));
    const profile: ProviderProfile = { ...(id !== name && { name }), baseURL, models: offered };
    await saveSettingsFile({ ...settings, providers: { ...providers, [id]: profile } });
    if (form.key.trim()) await saveProviderKey(id, form.key.trim());
    return name;
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    setResult(null);
    try {
      const name = await add();
      setForm(empty);
      setResult({
        ok: true,
        text: t('{name} was added. Choose its models in the composer.', { name }),
      });
    } catch (problem) {
      setResult({ ok: false, text: reasonOf(problem) });
    } finally {
      setSaving(false);
      await onSaved();
    }
  }

  const input = (field: keyof typeof form, label: string, placeholder: string): JSX.Element => (
    <input
      type={field === 'key' ? 'password' : 'text'}
      className="input"
      aria-label={label}
      placeholder={placeholder}
      value={form[field]}
      disabled={saving}
      onChange={(event) => setForm({ ...form, [field]: event.target.value })}
      spellCheck={false}
      autoComplete="off"
    />
  );
  return (
    <Card title={t('Add a provider')}>
      <p className="muted provider-about">
        {t(
          'Any server with an OpenAI-compatible endpoint, also one on this computer such as Ollama or LM Studio. How well it works depends on the model: DeepCode needs one that can call tools.',
        )}
      </p>
      <form
        className="provider-key"
        onSubmit={(event) => void submit(event)}
        aria-label={t('Add a provider')}
      >
        {input('name', t('Name'), t('Name, such as {name}', { name: 'Ollama' }))}
        {input('baseURL', t('Base URL'), 'http://localhost:11434/v1')}
        {input(
          'models',
          t('Models'),
          t('Its models, such as {models}', { models: 'qwen3-coder, gpt-oss' }),
        )}
        {input('key', t('API key of the new provider'), t('API key, if it needs one'))}
        <div className="provider-key-actions">
          <button type="submit" className="btn btn-primary" disabled={saving || !ready}>
            {saving ? t('Saving…') : t('Add')}
          </button>
        </div>
        {result && <p role={result.ok ? 'status' : 'alert'}>{result.text}</p>}
      </form>
    </Card>
  );
}

const idOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
