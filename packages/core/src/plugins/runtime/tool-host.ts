// What runs in the process of a plugin that has tools: it loads `index.js`,
// calls the tools it exports, and carries their requests to DeepCode. So an
// author writes functions and never sees the protocol.
//
// A string, since it is handed to `node -e` in the sandbox, where a file of
// DeepCode could not be read.

/** Below the limit for one frame, which would end the process. */
const LIMIT = 900 * 1024;

export const TOOL_HOST = `
const send = process.stdout.write.bind(process.stdout);
// What the program prints must not get between the frames.
process.stdout.write = process.stderr.write.bind(process.stderr);
const token = process.env.DEEPCODE_PLUGIN_TOKEN;
delete process.env.DEEPCODE_PLUGIN_TOKEN;
const frame = (value, what) => {
  const text = JSON.stringify(value) + '\\n';
  if (Buffer.byteLength(text) > ${LIMIT}) throw new Error(what + ' is too large');
  return text;
};
const fail = (id, error) =>
  send(JSON.stringify({ id, error: { message: String(error?.message ?? error).slice(0, 4000) } }) + '\\n');
const waiting = new Map();
const running = new Map();
let asked = 0;
const ask = (call, method, params) =>
  new Promise((resolve, reject) => {
    const id = 'ask-' + ++asked;
    const text = frame({ id, method, params: { ...params, call, token } }, 'This request');
    waiting.set(id, { resolve, reject });
    send(text);
  });
const context = (call, signal, cwd) =>
  Object.freeze({
    cwd,
    signal,
    read: (path) => ask(call, 'fs_read', { path }),
    write: async (path, content) => void (await ask(call, 'fs_write', { path, content })),
    run: (command) => ask(call, 'bash', { command }),
    fetch: (url) => ask(call, 'fetch', { url }),
  });
send(JSON.stringify({ id: '__deepcode_ready__', result: true }) + '\\n');
const loading = import(require('node:url').pathToFileURL(process.argv[1]).href).then((module) => {
  const tools = (module.default ?? module)?.tools;
  if (!tools || typeof tools !== 'object')
    throw new Error('index.js has to export its tools: export default { tools: { … } }');
  for (const name of process.argv.slice(2))
    if (!Object.hasOwn(tools, name) || typeof tools[name] !== 'function')
      throw new Error('index.js does not export the tool "' + name + '" that plugin.json lists');
  return tools;
});
loading.then(
  () => send(JSON.stringify({ id: '__deepcode_loaded__', result: true }) + '\\n'),
  (error) => {
    console.error(error);
    fail('__deepcode_loaded__', error);
    process.exitCode = 1;
    process.exit();
  },
);
const call = async (id, { name, input, cwd }) => {
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const tools = await loading;
    const result = await tools[name](input, context(id, controller.signal, cwd));
    send(frame({ id, result: typeof result === 'string' ? { content: result } : result }, 'The result'));
  } catch (error) {
    fail(id, error);
  } finally {
    running.delete(id);
  }
};
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (method === 'tool') void call(id, params);
    else if (method === 'cancel') running.get(id)?.abort();
    else {
      const request = waiting.get(id);
      waiting.delete(id);
      if (error) request?.reject(new Error(error.message));
      else request?.resolve(result);
    }
  })
  .on('close', () => process.exit());
`;
