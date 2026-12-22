import { useState, type JSX } from 'react';
import type { WorkspaceCreateParams } from '@deepcode/protocol';
import { reasonOf } from '../lib/errors.js';
import { projectName } from '../lib/project.js';

interface NewWorkspaceFormProps {
  /** Repository the workspace is created from. */
  source: string;
  onCreate: (params: WorkspaceCreateParams) => Promise<void>;
  onClose: () => void;
}

/** Empty fields are left out, so the server picks the name, branch and base. */
export function NewWorkspaceForm({
  source,
  onCreate,
  onClose,
}: NewWorkspaceFormProps): JSX.Element {
  const [fields, setFields] = useState({ name: '', branch: '', baseRef: '' });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    setCreating(true);
    setError(null);
    const given = Object.entries(fields)
      .map(([field, value]) => [field, value.trim()])
      .filter(([, value]) => value);
    try {
      await onCreate({ source, ...Object.fromEntries(given) });
      onClose();
    } catch (cause) {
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
      aria-label="New workspace"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !creating) onClose();
      }}
    >
      <p>
        A separate folder and branch of {projectName(source)}. Your current files are not touched.
      </p>
      {field('name', 'Task name', 'Optional')}
      <details>
        <summary>Branch and starting point</summary>
        {field('branch', 'Branch', 'Optional')}
        {field('baseRef', 'Start from', 'Optional, e.g. origin/main')}
      </details>
      {error && <p role="alert">{error}</p>}
      <div className="ws-form-actions">
        <button type="submit" disabled={creating}>
          {creating ? 'Creating…' : 'Create and start'}
        </button>
        <button type="button" disabled={creating} onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
