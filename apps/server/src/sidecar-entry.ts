import { dirname, join } from 'node:path';
import process from 'node:process';

import { ChangeManager, runtimePayments, WorkspaceManager } from '@deepcode/core';

import { Attempts } from './attempts.js';
import { AttentionQueue } from './attention.js';
import { ChangeRequests } from './change-requests.js';
import { Goals } from './goals.js';
import { PluginRequests } from './plugin-requests.js';
import { RewindRequests } from './rewind-requests.js';
import { runAppServer } from './run.js';
import { SessionMessages } from './session-messages.js';
import { SessionShells } from './session-shells.js';
import { usageSummary } from './usage-summary.js';
import { collectWorkspaceDiff } from './workspace-diff.js';
import { WorkspaceRequests } from './workspace-requests.js';

const home = process.env.DEEPCODE_HOME ?? `${process.env.HOME ?? process.cwd()}/.deepcode`;
const workspaces = new WorkspaceManager(home);
const changes = new ChangeManager(home);

runAppServer({
  input: process.stdin,
  output: process.stdout,
  home,
  profileId: 'desktop',
  forceFileCredentials: true,
  workspaces: new WorkspaceRequests(workspaces),
  attempts: new Attempts(workspaces, changes, (cwd, base) =>
    collectWorkspaceDiff(cwd, { base, home }),
  ),
  goals: new Goals(home),
  changes: new ChangeRequests(changes),
  rewind: RewindRequests,
  shells: SessionShells,
  messages: SessionMessages,
  plugins: new PluginRequests(home),
  attention: AttentionQueue,
  usage: usageSummary,
  payments: runtimePayments,
  // Tauri puts both into the resources of the app.
  builtinSkills: join(dirname(process.argv[1]!), 'skills'),
}).catch((error) => {
  process.stderr.write(`DeepCode app-server fatal: ${(error as Error).message ?? String(error)}\n`);
  process.exitCode = 1;
});
