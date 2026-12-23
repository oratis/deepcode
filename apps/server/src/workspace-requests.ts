import type {
  ProtocolRequest,
  WorkspaceArchiveResult,
  WorkspaceCreateParams,
  WorkspaceRecord,
  WorkspaceStatusResult,
} from '@deepcode/protocol';

import { optionalString, requiredId, requiredString } from './request-params.js';

/** Parallel workspaces, as the server needs them. Core's manager implements it. */
export interface WorkspaceService {
  list(): Promise<WorkspaceRecord[]>;
  create(params: WorkspaceCreateParams): Promise<WorkspaceRecord>;
  status(workspaceId: string): Promise<WorkspaceStatusResult>;
  archive(workspaceId: string): Promise<WorkspaceArchiveResult>;
  close(): Promise<void>;
}

/**
 * Answers `workspaces/*`. A host passes one to the server to serve them; the
 * server does not import this file, so a host without them does not carry it.
 */
export class WorkspaceRequests {
  constructor(private readonly service: WorkspaceService) {}

  async handle({ method, params }: ProtocolRequest): Promise<unknown> {
    if (method === 'workspaces/list') return { workspaces: await this.service.list() };
    if (method === 'workspaces/create')
      return this.service.create({
        source: requiredString(params, 'source'),
        name: optionalString(params, 'name'),
        branch: optionalString(params, 'branch'),
        baseRef: optionalString(params, 'baseRef'),
      });
    const workspaceId = requiredId(params, 'workspaceId');
    return method === 'workspaces/status'
      ? this.service.status(workspaceId)
      : this.service.archive(workspaceId);
  }

  close(): Promise<void> {
    return this.service.close();
  }
}
