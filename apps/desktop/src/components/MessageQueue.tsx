// Messages written while a turn runs. They are sent after it, not into it.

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
    <section className="message-queue" aria-label="Queued messages">
      <header>
        <span role="status">
          {paused
            ? 'Paused · the last turn did not complete'
            : `${queue.length} queued · sent one at a time, each after the turn before it`}
        </span>
        {paused && (
          <button type="button" onClick={onResume} disabled={disabled}>
            {busy ? 'Send after this turn' : 'Send next'}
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
              aria-label={`Edit queued message ${index + 1}`}
            >
              Edit
            </button>
            <button
              type="button"
              onClick={() => onRemove(id)}
              aria-label={`Remove queued message ${index + 1}`}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
