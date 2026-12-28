#!/usr/bin/env node

import process from 'node:process';

import { WorkspaceManager } from '@deepcode/core';

import { AttentionQueue } from './attention.js';
import { runAppServer } from './run.js';
import { usageSummary } from './usage-summary.js';
import { WorkspaceRequests } from './workspace-requests.js';

const home = process.env.DEEPCODE_HOME ?? `${process.env.HOME ?? process.cwd()}/.deepcode`;

// The LSP server starts this file, so like the editor bundle it does not pay for
// HTTP 402. `deepcode app-server` does; it calls runAppServer itself.
await runAppServer({
  input: process.stdin,
  output: process.stdout,
  home,
  workspaces: new WorkspaceRequests(new WorkspaceManager(home)),
  attention: AttentionQueue,
  usage: usageSummary,
});
