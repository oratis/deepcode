// Sessions as DeepCode 0.4 left them. Nothing writes such files any more.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import type { StoredMessage } from '../types.js';
import { sessionFiles, type SessionMeta } from './storage.js';

const line = (record: object): string => `${JSON.stringify(record)}\n`;

export async function writeMeta(root: string, meta: SessionMeta): Promise<void> {
  const { jsonlPath } = sessionFiles(root, meta.id);
  const text = await readFile(jsonlPath, 'utf8').catch(() => '');
  const { id, cwd, createdAt: created_at, updatedAt: updated_at, model, title } = meta;
  const about = { type: 'session_meta', schema_version: 1, id, cwd, created_at, updated_at };
  await mkdir(root, { recursive: true });
  await writeFile(jsonlPath, line({ ...about, model, title }) + text.replace(/^.*\n/, ''));
}

export async function appendMessage(
  root: string,
  id: string,
  message: StoredMessage,
): Promise<void> {
  await appendFile(
    sessionFiles(root, id).jsonlPath,
    line({ type: 'message', schema_version: 1, ...message }),
  );
}
