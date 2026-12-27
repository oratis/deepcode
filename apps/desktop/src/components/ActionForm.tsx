// A small form for one action that shows exactly what is about to happen.

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { reasonOf } from '../lib/errors.js';
import { t, tKnown } from '../lib/i18n.js';
import './changes.css';

/** Runs `action` once per click, and says why it did not work. */
export function ActionForm({
  label,
  submit,
  working,
  disabled,
  action,
  onClose,
  takesFocus = false,
  children,
}: {
  label: string;
  submit: string;
  working: string;
  disabled: boolean;
  action: () => Promise<void>;
  /** Without it there is nothing to cancel. */
  onClose?: () => void;
  /** Where no field of its own does. */
  takesFocus?: boolean;
  children: ReactNode;
}): JSX.Element {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    shown.current = true;
    if (takesFocus) form.current?.focus();
    return () => {
      shown.current = false;
    };
  }, []);
  async function run(): Promise<void> {
    setRunning(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      if (shown.current) setError(tKnown(reasonOf(cause)));
    } finally {
      if (shown.current) setRunning(false);
    }
  }
  return (
    <form
      ref={form}
      tabIndex={-1}
      className="ch-form"
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        if (!running && !disabled) void run();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !running) onClose?.();
      }}
    >
      <fieldset disabled={running}>{children}</fieldset>
      {error && (
        <p className="ch-note error" role="alert">
          {error}
        </p>
      )}
      <div className="ch-actions">
        <button type="submit" className="ch-btn primary" disabled={running || disabled}>
          {running ? working : submit}
        </button>
        {onClose && (
          <button type="button" className="ch-btn" disabled={running} onClick={onClose}>
            {t('Cancel')}
          </button>
        )}
      </div>
    </form>
  );
}
