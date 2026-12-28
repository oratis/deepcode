// Messages written while a turn runs. They are sent after it, not into it.

import { t } from '../lib/i18n.js';
import type { JSX } from 'react';
import type { QueuedMessage } from '../lib/conversation.js';

interface MessageQueueProps {
  queue: readonly QueuedMessage[];
  paused: boolean;
  /** A turn runs: resuming then means "after this one". */
  busy: boolean;
  /** Nothing can be sent here, such as in a workspace that is gone. */
  disabled: boolean;
  onResume: () => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
}

export function MessageQueue({
  queue,
  paused,
  busy,
  disabled,
  onResume,
  onEdit,
  onRemove,
}: MessageQueueProps): JSX.Element | null {
  if (queue.length === 0) return null;
  return (
    <section className="message-queue" aria-label={t('Queued messages')}>
      <header>
        <span role="status">
          {paused
            ? t('Paused · the last turn did not complete')
            : t('{count} queued · sent one at a time, each after the turn before it', {
                count: queue.length,
              })}
        </span>
        {paused && (
          <button type="button" onClick={onResume} disabled={disabled}>
            {busy ? t('Send after this turn') : t('Send next')}
          </button>
        )}
      </header>
      <ol>
        {queue.map(({ id, text }, index) => (
          <li key={id}>
            <span title={text}>{text}</span>
            <button
              type="button"
              onClick={() => onEdit(id)}
              aria-label={t('Edit queued message {number}', { number: index + 1 })}
            >
              {t('Edit')}
            </button>
            <button
              type="button"
              onClick={() => onRemove(id)}
              aria-label={t('Remove queued message {number}', { number: index + 1 })}
            >
              {t('Remove')}
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
