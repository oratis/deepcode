// A server on this machine that speaks the protocol of the model.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ModelRequest {
  /** What the user said, or the prompt of the task. */
  prompt: string;
  /** Results the model has been given so far. */
  results: string[];
  /** The whole request. */
  body: {
    messages: Array<{ role: string; content: string }>;
    tools?: Array<{ function: { name: string } }>;
    [parameter: string]: unknown;
  };
  closed: Promise<void>;
}
export type ModelAnswer = string | { tool: string; input: object };

export interface ModelServer {
  baseURL: string;
  /** What was asked, oldest first. */
  requests: ModelRequest[];
  close(): Promise<void>;
}

export async function startModel(
  answer: (request: ModelRequest) => ModelAnswer | Promise<ModelAnswer>,
): Promise<ModelServer> {
  const requests: ModelRequest[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as ModelRequest['body'];
    const { messages } = body;
    const asked: ModelRequest = {
      body,
      prompt: messages
        .filter(({ role }) => role === 'user')
        .at(-1)!
        .content.replace(/^<system-reminder>(?!\nThe background)[^]*<\/system-reminder>\s*/, ''),
      results: messages.filter(({ role }) => role === 'tool').map(({ content }) => content),
      closed: new Promise((resolve) => response.on('close', resolve)),
    };
    requests.push(asked);
    const reply = await answer(asked);
    if (response.destroyed) return;
    const delta =
      typeof reply === 'string'
        ? { content: reply }
        : {
            tool_calls: [
              {
                index: 0,
                id: `call-${requests.length}`,
                type: 'function',
                function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
              },
            ],
          };
    const finish_reason = typeof reply === 'string' ? 'stop' : 'tool_calls';
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { choices: [{ index: 0, delta }] },
      { choices: [{ index: 0, delta: {}, finish_reason }], usage },
    ])
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
