// What the desktop derives from a workspace record. Pure.

import { t } from './i18n.js';
import type { WorkspaceRecord, WorkspaceStatusResult } from '@deepcode/protocol';
import { sameProject } from './session-navigation.js';

/** Its directory exists and a session can run in it. */
export function isUsable(workspace: WorkspaceRecord): boolean {
  return workspace.state === 'ready' || workspace.state === 'setup-failed';
}

/** Something is still happening to it, so it is worth asking about again soon. */
export function isSettling(workspace: WorkspaceRecord): boolean {
  return workspace.state === 'creating' || workspace.setup === 'running';
}

export function workspaceAt(
  workspaces: readonly WorkspaceRecord[],
  cwd: string,
): WorkspaceRecord | undefined {
  // An archived workspace may share its path with a later one; the live one wins.
  const matches = workspaces.filter((workspace) => sameProject(workspace.path, cwd));
  return matches.find((workspace) => workspace.state !== 'archived') ?? matches[0];
}

/** Whether a workspace came from the project folder, or is that folder. */
export function belongsToProject(workspace: WorkspaceRecord, projectPath: string): boolean {
  return (
    sameProject(workspace.path, projectPath) ||
    sameProject(workspace.source, projectPath) ||
    projectPath.startsWith(`${workspace.source.replace(/\/+$/, '')}/`)
  );
}

/** The repository a new workspace starts from: never another workspace. */
export function newWorkspaceSource(
  workspaces: readonly WorkspaceRecord[],
  projectPath: string,
): string {
  return workspaceAt(workspaces, projectPath)?.source ?? projectPath;
}

export interface WorkspaceGroup<S> {
  workspace: WorkspaceRecord;
  sessions: S[];
}

/**
 * Sessions by the workspace they run in (`cwd === path`). Archived workspaces
 * get no group; their sessions stay readable among the rest.
 */
export function groupByWorkspace<S extends { cwd: string }>(
  workspaces: readonly WorkspaceRecord[],
  sessions: readonly S[],
): { groups: WorkspaceGroup<S>[]; rest: S[] } {
  const groups = workspaces
    .filter((workspace) => workspace.state !== 'archived')
    .map((workspace) => ({ workspace, sessions: [] as S[] }));
  const rest: S[] = [];
  for (const session of sessions) {
    const group = groups.find(({ workspace }) => sameProject(session.cwd, workspace.path));
    (group?.sessions ?? rest).push(session);
  }
  return { groups, rest };
}

export interface WorkspaceNotice {
  tone: 'info' | 'warn' | 'error';
  /** Two or three words, for a list. */
  label: string;
  /** The whole story, for where there is room. */
  text: string;
}

/** Null when a workspace is ready and there is nothing to add. */
export function workspaceNotice(workspace: WorkspaceRecord): WorkspaceNotice | null {
  const detail = workspace.error ? ` ${workspace.error}` : '';
  switch (workspace.state) {
    case 'creating':
      return {
        tone: 'info',
        label: t('Creating…'),
        text: t('This workspace is still being created.'),
      };
    case 'archived':
      return {
        tone: 'info',
        label: t('Archived'),
        text: t('This workspace is archived and its folder is gone. Branch {branch} is kept.', {
          branch: workspace.branch,
        }),
      };
    case 'missing':
      return {
        tone: 'error',
        label: t('Folder missing'),
        text: t('The folder of this workspace is gone, removed outside DeepCode.') + detail,
      };
    case 'setup-failed':
      return {
        tone: 'error',
        label: t('Setup failed'),
        text:
          t(
            'The setup script failed, so dependencies may be missing. The workspace itself is usable.',
          ) + detail,
      };
    case 'ready':
      break;
  }
  switch (workspace.setup) {
    case 'awaiting-trust':
      return {
        tone: 'warn',
        label: t('Setup not approved'),
        text: t(
          'The setup script has not been approved, so it has not run. Dependencies may be missing. To review it, run `deepcode workspace setup` in the repository folder.',
        ),
      };
    case 'running':
      return { tone: 'info', label: t('Setting up…'), text: t('The setup script is running.') };
    case 'failed':
      return {
        tone: 'error',
        label: t('Setup failed'),
        text: t('The setup script failed, so dependencies may be missing.') + detail,
      };
    default:
      return null;
  }
}

/** "3 changed · 2 ahead", or null when there is nothing on top of the base. */
export function workspaceProgress(status: WorkspaceStatusResult | undefined): string | null {
  if (!status) return null;
  const parts = [
    status.dirtyFiles > 0 ? t('{count} changed', { count: status.dirtyFiles }) : '',
    status.ahead > 0 ? t('{count} ahead', { count: status.ahead }) : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Follow a workspace the server is still creating until it can be used. Gives
 * up with the reason when it cannot, or after `attempts` looks.
 */
export async function untilUsable(
  created: WorkspaceRecord,
  list: () => Promise<WorkspaceRecord[]>,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1_000)),
  attempts = 120,
): Promise<WorkspaceRecord> {
  let workspace = created;
  for (let left = attempts; workspace.state === 'creating'; left--) {
    if (left <= 0) throw new Error(t('The workspace is still being created. It will appear here.'));
    await pause();
    const next = (await list()).find(({ id }) => id === created.id);
    if (!next) throw new Error(t('The workspace could not be created.'));
    workspace = next;
  }
  if (!isUsable(workspace)) {
    throw new Error(workspace.error ?? t('The workspace could not be created.'));
  }
  return workspace;
}
