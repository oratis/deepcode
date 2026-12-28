// Shells the agent left open in this session. What runs in one goes on between
// turns, so it is on screen, with a way to end it.

import type { SessionShell } from '@deepcode/protocol';
import { useState, type JSX } from 'react';

import { t } from '../lib/i18n.js';
import { reasonOf } from '../lib/errors.js';
import { sessionRelativeTime } from '../lib/session-navigation.js';

interface OpenShellsProps {
  shells: readonly SessionShell[];
  onClose: (shellId: string) => Promise<void>;
}

export function OpenShells({ shells, onClose }: OpenShellsProps): JSX.Element | null {
  const [closing, setClosing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (shells.length === 0) return null;

  async function close(shellId: string): Promise<void> {
    setClosing(shellId);
    setError(null);
    try {
      await onClose(shellId);
    } catch (cause) {
      setError(reasonOf(cause));
    } finally {
      setClosing(null);
    }
  }

  return (
    <details className="message-queue open-shells">
      <summary>{t('Open shells: {count}', { count: shells.length })}</summary>
      <p>
        {t(
          'What runs in a shell goes on between turns. Closing it ends everything in it. So does stopping a turn that used it, or half an hour without a command.',
        )}
      </p>
      <ol aria-label={t('Open shells')}>
        {shells.map(({ id, cwd, lastCommand, lastUsedAt, busy }) => (
          <li key={id}>
            <span title={`${cwd}\n${lastCommand ?? ''}`}>
              <code>{lastCommand ?? cwd}</code>
            </span>
            <small>{busy ? t('Running a command') : sessionRelativeTime(lastUsedAt)}</small>
            <button
              type="button"
              disabled={closing === id}
              onClick={() => void close(id)}
              aria-label={t('Close {shell}', { shell: id })}
            >
              {t('Close')}
            </button>
          </li>
        ))}
      </ol>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
