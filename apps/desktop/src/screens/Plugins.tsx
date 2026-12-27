// Settings → Plugins: what is installed, and installing after a look at what it does.

import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  PluginInfo,
  PluginIssue,
  PluginsInspectParams,
  PluginsInspectResult,
  PluginsListResult,
} from '@deepcode/protocol';
import { ActionForm } from '../components/ActionForm.js';
import { Abilities, PluginReview } from '../components/PluginReview.js';
import { Card, Screen } from '../components/Screen.js';
import { reasonOf } from '../lib/errors.js';
import { t, tKnown, type Phrase } from '../lib/i18n.js';
import { loadSettingsFile, pickFolder, saveSettingsFile } from '../lib/tauri-api.js';

const ISSUES: Record<PluginIssue['kind'], Phrase> = {
  changed: 'Its files are not the ones you approved.',
  unapproved: 'Nobody approved its files.',
  unreadable: 'Its files cannot be checked: {reason}',
  missing: 'Its files are missing. Install it again, or uninstall it.',
};

/** The names that the user switched off. */
async function switchedOff(): Promise<string[]> {
  const { disabledPlugins } = await loadSettingsFile();
  return Array.isArray(disabledPlugins) ? (disabledPlugins as string[]) : [];
}

export function PluginsScreen(): JSX.Element {
  const [listed, setListed] = useState<PluginsListResult | null>(null);
  const [off, setOff] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [spec, setSpec] = useState('');
  /** What is being fetched. */
  const [looking, setLooking] = useState<string | null>(null);
  const [found, setFound] = useState<PluginsInspectResult | null>(null);
  /** The name of the one that is about to go. */
  const [leaving, setLeaving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Counts looks. Zero while nothing is held for this screen. */
  const look = useRef(0);
  const looks = useRef(0);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let shown = true;
    setLoadError(null);
    Promise.all([window.deepcode.plugins.list(), switchedOff()]).then(
      ([plugins, names]) => {
        if (!shown) return;
        setListed(plugins);
        setOff(names);
      },
      (cause: unknown) => shown && setLoadError(reasonOf(cause)),
    );
    return () => {
      shown = false;
    };
  }, [attempt]);

  useEffect(
    () => () => {
      if (look.current) discard();
    },
    [],
  );

  function discard(): void {
    look.current = 0;
    // What is left of it goes with the next look, or with the server.
    window.deepcode.plugins.discard().catch(() => undefined);
  }

  function close(): void {
    discard();
    setLooking(null);
    setFound(null);
    field.current?.focus();
  }

  async function inspect(params: PluginsInspectParams, what: string): Promise<void> {
    const mine = (look.current = ++looks.current);
    setNote(null);
    setFound(null);
    setLeaving(null);
    setLooking(what);
    try {
      const result = await window.deepcode.plugins.inspect(params);
      if (mine !== look.current) return;
      setLooking(null);
      if (!result.installed?.same) return setFound(result);
      discard();
      const { name, version } = result;
      setNote({
        text: t('{name} {version} is what you have. There is nothing to do.', { name, version }),
      });
    } catch (cause) {
      if (mine !== look.current) return;
      look.current = 0;
      setLooking(null);
      setNote({ text: tKnown(reasonOf(cause)), error: true });
    }
  }

  async function install({ id, name, version }: PluginsInspectResult): Promise<void> {
    setListed(await window.deepcode.plugins.install({ id }));
    look.current = 0;
    setFound(null);
    setSpec('');
    setNote({
      text: t(
        off.includes(name)
          ? '{name} {version} is installed. It is still switched off.'
          : '{name} {version} is installed. It counts from your next message.',
        { name, version },
      ),
    });
  }

  /** One change at a time: each comes back with the new list. */
  async function change(work: () => Promise<string | null>): Promise<void> {
    setBusy(true);
    setNote(null);
    try {
      const text = await work();
      if (text) setNote({ text });
    } catch (cause) {
      setNote({ text: tKnown(reasonOf(cause)), error: true });
    } finally {
      setBusy(false);
    }
  }

  const toggle = (name: string, on: boolean): Promise<void> =>
    change(async () => {
      // Read again: something else may have changed the file.
      const settings = await loadSettingsFile();
      const names = (await switchedOff()).filter((other) => other !== name);
      const disabledPlugins = on ? names : [...names, name];
      await saveSettingsFile({ ...settings, disabledPlugins });
      setOff(disabledPlugins);
      return null;
    });

  const rollback = ({ name, previous = '' }: PluginInfo): Promise<void> =>
    change(async () => {
      setListed(await window.deepcode.plugins.rollback({ name }));
      return t('{name} is back at {version}.', { name, version: previous });
    });

  const removal = (name: string): JSX.Element | false =>
    leaving === name && (
      <ActionForm
        label={t('Uninstall {name}?', { name })}
        submit={t('Uninstall')}
        working={t('Uninstalling…')}
        disabled={false}
        action={async () => {
          setListed(await window.deepcode.plugins.uninstall({ name }));
          setLeaving(null);
          setNote({ text: t('{name} is uninstalled.', { name }) });
        }}
        onClose={() => setLeaving(null)}
        takesFocus
      >
        <p>{t('This deletes its files, and those of the version before.')}</p>
      </ActionForm>
    );
  const blocked = busy || looking !== null || found !== null;

  return (
    <Screen
      title={t('Plugins')}
      subtitle={listed ? t('{count} installed', { count: listed.plugins.length }) : undefined}
    >
      <div style={{ maxWidth: 820, margin: '0 auto' }}>
        <Card title={t('Install a plugin')}>
          {found ? (
            <PluginReview
              key={found.id}
              found={found}
              onInstall={() => install(found)}
              onClose={close}
            />
          ) : (
            <>
              <p className="plugin-hint">
                {t(
                  'From GitHub (gh:owner/repo), npm (package@npm) or a folder. You see what it does before you decide.',
                )}
              </p>
              <form
                className="plugin-find"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (spec.trim() && !blocked) void inspect({ spec: spec.trim() }, spec.trim());
                }}
              >
                <input
                  ref={field}
                  type="text"
                  aria-label={t('Which plugin')}
                  placeholder="gh:owner/repo@v1.0.0"
                  spellCheck={false}
                  autoCapitalize="off"
                  value={spec}
                  readOnly={looking !== null}
                  onChange={(event) => setSpec(event.target.value)}
                />
                {looking === null ? (
                  <>
                    <button type="submit" className="btn" disabled={busy || !spec.trim()}>
                      {t('Look at it')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={() =>
                        void pickFolder(t('Choose the folder of a plugin')).then((path) => {
                          if (!path) return;
                          setSpec(path);
                          void inspect({ spec: path }, path);
                        })
                      }
                    >
                      {t('Choose a folder…')}
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn btn-secondary" onClick={close}>
                    {t('Cancel')}
                  </button>
                )}
              </form>
              {looking !== null && (
                <p className="plugin-note" role="status">
                  {t('Getting {plugin}. Nothing of it runs.', { plugin: looking })}
                </p>
              )}
            </>
          )}
          {note && (
            <p
              className={`plugin-note${note.error ? ' error' : ''}`}
              role={note.error ? 'alert' : 'status'}
            >
              {note.text}
            </p>
          )}
        </Card>

        <Card title={t('Installed plugins')} flush padding={0}>
          {loadError ? (
            <div style={{ padding: 16 }}>
              <p role="alert" className="plugin-note error" style={{ margin: '0 0 12px' }}>
                {t('Could not load plugins: {error}', { error: loadError })}
              </p>
              <button type="button" className="btn" onClick={() => setAttempt((n) => n + 1)}>
                {t('Retry')}
              </button>
            </div>
          ) : listed === null ? (
            <p role="status" className="plugin-hint" style={{ padding: 16, margin: 0 }}>
              {t('Loading plugins…')}
            </p>
          ) : listed.plugins.length === 0 ? (
            <p className="plugin-hint" style={{ padding: 16, margin: 0 }}>
              {t('No plugins installed yet.')}
            </p>
          ) : (
            <ul className="plugin-list">
              {listed.plugins.map((plugin) => {
                const { name, version, description, source, previous, abilities } = plugin;
                const on = !off.includes(name);
                return (
                  <li key={name}>
                    <div className="plugin-title">
                      <b>{name}</b>
                      <span className="muted">{version}</span>
                      <label>
                        {t(on ? 'On' : 'Off')}
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={t('Use {name}', { name })}
                          checked={on}
                          disabled={busy}
                          onChange={() => void toggle(name, !on)}
                        />
                      </label>
                    </div>
                    {description && <p>{description}</p>}
                    {source && <p className="muted">{t('From {source}', { source })}</p>}
                    {abilities.length > 0 && (
                      <details>
                        <summary>
                          {t('Everything it does ({count})', { count: abilities.length })}
                        </summary>
                        <Abilities of={abilities} />
                      </details>
                    )}
                    {removal(name) || (
                      <div className="plugin-actions">
                        {source && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            aria-label={t('Look for an update of {name}', { name })}
                            disabled={blocked}
                            onClick={() => void inspect({ name }, name)}
                          >
                            {t('Look for an update')}
                          </button>
                        )}
                        {previous && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            aria-label={t('Take {name} back to {version}', {
                              ...{ name, version: previous },
                            })}
                            disabled={blocked}
                            onClick={() => void rollback(plugin)}
                          >
                            {t('Back to {version}', { version: previous })}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          aria-label={t('Uninstall {name}', { name })}
                          disabled={blocked}
                          onClick={() => setLeaving(name)}
                        >
                          {t('Uninstall')}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {listed && listed.issues.length > 0 && (
          <Card title={t('Not loaded')} flush padding={0}>
            <ul className="plugin-list">
              {listed.issues.map(({ name, kind, path, text }) => (
                <li key={path}>
                  <div className="plugin-title">
                    <b>{name}</b>
                  </div>
                  <p>{kind in ISSUES ? t(ISSUES[kind], { reason: text }) : text}</p>
                  {removal(name) || (
                    <div className="plugin-actions">
                      {(kind === 'changed' || kind === 'unapproved') && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          aria-label={t('Look at the files of {name}', { name })}
                          disabled={blocked}
                          onClick={() => void inspect({ spec: path }, name)}
                        >
                          {t('Look at its files')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-label={t('Uninstall {name}', { name })}
                        disabled={blocked}
                        onClick={() => setLeaving(name)}
                      >
                        {t('Uninstall')}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </Screen>
  );
}
