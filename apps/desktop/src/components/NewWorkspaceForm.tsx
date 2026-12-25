import { t } from '../lib/i18n.js';
import { useEffect, useRef, useState, type JSX } from 'react';
import type { WorkspaceCreateParams } from '@deepcode/protocol';
import { reasonOf } from '../lib/errors.js';
import { projectName } from '../lib/project.js';

interface NewWorkspaceFormProps {
  /** Repository the workspace is created from. */
  source: string;
  /** `isWanted` turns false when the user closes the form before it is done. */
  onCreate: (params: WorkspaceCreateParams, isWanted: () => boolean) => Promise<void>;
  /** Creating it failed after the form was closed, so it can't say so itself. */
  onFailure: (reason: string) => void;
  onClose: () => void;
}

/** Empty fields are left out, so the server picks the name, branch and base. */
export function NewWorkspaceForm({
  source,
  onCreate,
  onFailure,
  onClose,
}: NewWorkspaceFormProps): JSX.Element {
  const [fields, setFields] = useState({ name: '', branch: '', baseRef: '' });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  async function submit(): Promise<void> {
    setCreating(true);
    setError(null);
    const given = Object.entries(fields)
      .map(([field, value]) => [field, value.trim()])
      .filter(([, value]) => value);
    try {
      await onCreate({ source, ...Object.fromEntries(given) }, () => open.current);
      // Another form may be open by now; that one is not ours to close.
      if (open.current) onClose();
    } catch (cause) {
      if (!open.current) return onFailure(reasonOf(cause));
      setError(reasonOf(cause));
      setCreating(false);
    }
  }

  const field = (key: keyof typeof fields, label: string, placeholder: string): JSX.Element => (
    <label>
      {label}
      <input
        autoFocus={key === 'name'}
        value={fields[key]}
        placeholder={placeholder}
        disabled={creating}
        spellCheck={false}
        onChange={(e) => setFields({ ...fields, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <form
      className="ws-form"
      aria-label={t('New workspace')}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <p>
        {t('A separate folder and branch of {project}. Your current files are not touched.', {
          project: projectName(source),
        })}
      </p>
      {field('name', t('Task name'), t('Optional'))}
      <details>
        <summary>{t('Branch and starting point')}</summary>
        {field('branch', t('Branch'), t('Optional'))}
        {field('baseRef', t('Start from'), t('Optional, e.g. origin/main'))}
      </details>
      {error && <p role="alert">{error}</p>}
      <div className="ws-form-actions">
        <button type="submit" disabled={creating}>
          {creating ? t('Creating…') : t('Create and start')}
        </button>
        <button
          type="button"
          title={
            creating ? t('It goes on; the workspace appears in the list when ready') : undefined
          }
          onClick={onClose}
        >
          {creating ? t('Hide') : t('Cancel')}
        </button>
      </div>
    </form>
  );
}
