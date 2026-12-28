// ⌘K: go to a session, do something, or open a settings page, from the keyboard.
// The input keeps the focus; the arrow keys move through the list.

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { t, useLanguage, type Phrase } from '../lib/i18n.js';
import { findEntries, type PaletteEntry, type PaletteGroup } from '../lib/palette.js';
import { projectName } from '../lib/project.js';
import { selectSessions, sessionTitle } from '../lib/session-navigation.js';
import type { SessionStatuses } from '../lib/session-store.js';
import { useSessionList } from '../lib/use-session-list.js';
import type { ScreenName } from '../types/screens.js';
import { SETTINGS_NAV } from './SettingsLayout.js';
import { statusLabel } from './SessionRow.js';

export interface PaletteCommand {
  title: Phrase;
  keys?: string;
  run: () => void;
}

interface CommandPaletteProps {
  statuses: SessionStatuses;
  activeSessionId: string | null;
  commands: PaletteCommand[];
  onOpenSession: (id: string) => void;
  onOpenSettings: (screen: ScreenName) => void;
  onClose: () => void;
}

type Entry = PaletteEntry & { run: () => void };

const GROUP_TITLES: Record<PaletteGroup, Phrase> = {
  waiting: 'Waiting for you',
  sessions: 'Sessions',
  commands: 'Commands',
  settings: 'Settings',
};

export function CommandPalette({
  statuses,
  activeSessionId,
  commands,
  onOpenSession,
  onOpenSettings,
  onClose,
}: CommandPaletteProps): JSX.Element {
  const language = useLanguage();
  const { sessions, loading, error } = useSessionList();
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  // Back to where the user was, unless what they picked went somewhere else.
  useEffect(() => {
    const before = document.activeElement;
    input.current?.focus();
    return () => {
      const now = document.activeElement;
      const lost = now === null || now === document.body || !now.isConnected;
      if (lost && before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);

  const entries = useMemo((): Entry[] => {
    return [
      ...selectSessions(sessions, '').map((session): Entry => {
        const status = statuses[session.id];
        const waits = status === 'approval' || status === 'question';
        return {
          id: `session:${session.id}`,
          group: waits ? 'waiting' : 'sessions',
          title: sessionTitle(session),
          detail: [
            ...(session.id === activeSessionId ? [t('on screen')] : []),
            ...(status ? [statusLabel(status)] : []),
            projectName(session.cwd),
          ].join(' · '),
          run: () => onOpenSession(session.id),
        };
      }),
      ...commands.map(({ title, keys, run }): Entry => ({
        id: `command:${title}`,
        group: 'commands',
        title: t(title),
        words: title,
        keys,
        run,
      })),
      ...SETTINGS_NAV.map(({ screen, label }): Entry => ({
        id: `settings:${screen}`,
        group: 'settings',
        title: t(label),
        words: `${label} settings`,
        run: () => onOpenSettings(screen),
      })),
    ];
    // `language` is what `t` answers in.
  }, [sessions, statuses, activeSessionId, commands, onOpenSession, onOpenSettings, language]);

  const found = findEntries(entries, query);
  const current = found.find(({ id }) => id === chosen) ?? found[0];

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current?.id]);

  function move(step: number): void {
    if (!current) return;
    const at = found.indexOf(current) + step;
    setChosen(found[(at + found.length) % found.length]!.id);
  }

  function pick(entry: Entry): void {
    onClose();
    entry.run();
  }

  function handleKey(event: React.KeyboardEvent): void {
    // Enter and the arrows belong to the input method while it composes.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') move(1);
    else if (event.key === 'ArrowUp') move(-1);
    else if (event.key === 'Enter' && current) pick(current);
    else if (event.key === 'Escape') onClose();
    else if (event.key !== 'Tab' && event.key !== 'Enter') return;
    event.preventDefault();
  }

  return (
    <div className="palette-layer" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={t('Go to')} className="palette">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={current && `palette-${current.id}`}
          aria-label={t('Find a session, command or setting')}
          placeholder={t('Find a session, command or setting')}
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setChosen(null);
          }}
          onKeyDown={handleKey}
        />
        <div ref={list} id="palette-list" role="listbox" aria-label={t('Results')}>
          {found.map((entry, at) => (
            <div key={entry.id} role="presentation">
              {entry.group !== found[at - 1]?.group && (
                <div className="palette-group" role="presentation">
                  {t(GROUP_TITLES[entry.group])}
                </div>
              )}
              <div
                id={`palette-${entry.id}`}
                role="option"
                aria-selected={entry === current}
                className={entry.group === 'waiting' ? 'palette-row waiting' : 'palette-row'}
                onMouseMove={() => setChosen(entry.id)}
                // Before the input can lose the focus.
                onMouseDown={(event) => {
                  event.preventDefault();
                  if (event.button === 0) pick(entry);
                }}
              >
                <span className="palette-title">{entry.title}</span>
                {entry.detail && <span className="palette-detail">{entry.detail}</span>}
                {entry.keys && <kbd>{entry.keys}</kbd>}
              </div>
            </div>
          ))}
        </div>
        <p role="status" className="palette-status">
          {error
            ? t('Could not read the sessions: {reason}', { reason: error })
            : loading
              ? t('Loading sessions…')
              : found.length === 0
                ? t('Nothing matches.')
                : t('↑↓ to choose · Enter to open · Esc to close')}
        </p>
      </div>
    </div>
  );
}
