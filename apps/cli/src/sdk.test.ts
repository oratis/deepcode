// The SDK as a program would use it, with everything real but the model.

import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DeepCode, type ApprovalRequestedEvent } from '@deepcode/app-server/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { startModel, type ModelServer } from './model-server.test-util.js';

vi.setConfig({ testTimeout: 60_000 });

let root: string;
let cwd: string;
let model: ModelServer;
let deepcode: DeepCode;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-sdk-')));
  const home = join(root, '.deepcode');
  cwd = join(root, 'project');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  // Each turn has two requests.
  let requests = 0;
  const write = { tool: 'Write', input: { file_path: join(cwd, 'a.txt'), content: 'hello' } };
  model = await startModel(() => (requests++ % 2 ? 'Done.' : write));
  await writeFile(join(home, 'settings.json'), JSON.stringify({ baseURL: model.baseURL }));
  const env = { HOME: root, USERPROFILE: root, DEEPSEEK_API_KEY: 'not-a-key' };
  deepcode = await DeepCode.start({ home, env });
});
afterEach(async () => {
  await deepcode.close();
  await model.close();
  await rm(root, { recursive: true, force: true });
});

it('asks the program before it writes, and keeps the session', async () => {
  const session = await deepcode.newSession({ cwd });
  const file = join(cwd, 'a.txt');

  const refused = await session.send('Write a file.').result;
  expect(refused.status).toBe('completed');
  await expect(access(file)).rejects.toThrow();

  const asked: ApprovalRequestedEvent[] = [];
  const turn = session.send('Write a file.', {
    approve: (request) => {
      asked.push(request);
      return 'allow';
    },
  });
  const tools: string[] = [];
  for await (const event of turn) if (event.type === 'tool.started') tools.push(event.name);
  expect(tools).toEqual(['Write']);
  expect((await turn.result).text).toBe('Done.');
  expect(asked).toHaveLength(1);
  expect(asked[0]!.toolName).toBe('Write');
  expect(await readFile(file, 'utf8')).toBe('hello');

  const [listed] = await deepcode.sessions({ cwd });
  expect((await (await deepcode.openSession(listed!.id)).read()).turns).toHaveLength(2);
});
