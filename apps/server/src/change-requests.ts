import { realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import type {
  ChangesCommitParams,
  ChangesCommitResult,
  ChangesGitHubResult,
  ChangesPullRequestParams,
  ChangesPushParams,
  ChangesStatusResult,
  ProtocolRequest,
} from '@deepcode/protocol';

import { RequestValidationError, requiredString } from './request-params.js';

type Request<T> = Omit<T, 'threadId'>;

/** Commits, pushes and pull requests, as the server needs them. Core's manager implements it. */
export interface ChangeService {
  status(cwd: string): Promise<ChangesStatusResult>;
  commit(cwd: string, request: Request<ChangesCommitParams>): Promise<ChangesCommitResult>;
  push(cwd: string, request: Request<ChangesPushParams>): Promise<{ commit: string }>;
  github(cwd: string, remote: string): Promise<ChangesGitHubResult>;
  openPullRequest(
    cwd: string,
    request: Request<ChangesPullRequestParams>,
  ): Promise<{ number: number; url: string }>;
  checkLog(
    cwd: string,
    request: { remote: string; repository: string; checkId: string },
  ): Promise<{ text: string; shortened: boolean }>;
  close(): Promise<void>;
}

const FILES_LIMIT = 5_000;

/**
 * Answers `changes/*`: what a person does with the agent's work. The agent has no
 * tool that leads here, and every field of a request is required, because
 * together they are what the person confirmed.
 *
 * Like `WorkspaceRequests`, passed in by the hosts that serve it.
 */
export class ChangeRequests {
  constructor(private readonly service: ChangeService) {}

  /** `busy` are the folders in which a turn is running. */
  async handle(
    { method, params }: ProtocolRequest,
    cwd: string,
    busy: readonly string[],
  ): Promise<unknown> {
    const text = (key: string) => requiredString(params, key);
    switch (method) {
      case 'changes/status':
        return this.service.status(cwd);
      case 'changes/commit': {
        const request = {
          branch: text('branch'),
          head: anyString(params, 'head'),
          message: text('message'),
          files: chosenFiles(params.files),
        };
        if (await anyOverlaps(busy, cwd))
          throw new RequestValidationError(
            'A turn is running in this folder and may still change files. Wait until it ends, or stop it.',
          );
        return this.service.commit(cwd, request);
      }
      case 'changes/push':
        return this.service.push(cwd, {
          branch: text('branch'),
          commit: text('commit'),
          remote: text('remote'),
          address: text('address'),
        });
      case 'changes/github':
        return this.service.github(cwd, text('remote'));
      case 'changes/pull-request':
        if (typeof params.draft !== 'boolean')
          throw new RequestValidationError('draft is required');
        return this.service.openPullRequest(cwd, {
          remote: text('remote'),
          branch: text('branch'),
          commit: text('commit'),
          repository: text('repository'),
          base: text('base'),
          title: text('title'),
          body: anyString(params, 'body'),
          draft: params.draft,
        });
      default:
        return this.service.checkLog(cwd, {
          remote: text('remote'),
          repository: text('repository'),
          checkId: text('checkId'),
        });
    }
  }

  close(): Promise<void> {
    return this.service.close();
  }
}

/** Required like the others, but may say "nothing". */
function anyString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new RequestValidationError(`${key} is required`);
  return value;
}

function chosenFiles(value: unknown): ChangesCommitParams['files'] {
  if (!Array.isArray(value) || value.length === 0 || value.length > FILES_LIMIT)
    throw new RequestValidationError(`files must name 1 to ${FILES_LIMIT} files`);
  return value.map((file: unknown) => {
    const { path, version } = (file ?? {}) as Record<string, unknown>;
    if (typeof path !== 'string' || typeof version !== 'string' || !path || !version)
      throw new RequestValidationError('Each file needs a path and a version');
    return { path, version };
  });
}

/** A turn in a folder above or below this one works on the same files. */
export async function anyOverlaps(folders: readonly string[], cwd: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const here = (await real(cwd)) + sep;
  for (const folder of folders) {
    const there = (await real(folder)) + sep;
    if (here.startsWith(there) || there.startsWith(here)) return true;
  }
  return false;
}
