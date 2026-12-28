// The SDK against a real server in this process. Only the turns are scripted.

import {
  decodeProtocolRequest,
  type ApprovalDecision,
  type ProtocolEvent,
} from '@deepcode/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeepCode } from './sdk.js';
import { AppServer, type TurnExecutionArgs, type TurnExecutionResult } from './server.js';

type Execute = (args: TurnExecutionArgs) => Promise<TurnExecutionResult>;

const open: DeepCode[] = [];
afterEach(async () => {
  for (const deepcode of open.splice(0)) await deepcode.close();
});

/** What the server says, and a way to cut the line. */
let lose: (error: Error) => void;
async function start(execute: Execute, version = 1): Promise<DeepCode> {
  let deliver: (message: string) => void;
  const write = (message: unknown): void => deliver(JSON.stringify(message));
  const server = new AppServer({
    executor: { steerable: true, execute },
    onEvent: (params) => write({ method: 'event', params }),
  });
  const deepcode = await DeepCode.start({
    connection: {
      open: async (onMessage, onDisconnect) => {
        [deliver, lose] = [onMessage, onDisconnect];
      },
      send: async (line) => {
        const request = decodeProtocolRequest(line);
        const response = await server.handle(request);
        const { result } = response;
        if (request.method !== 'initialize') write(response);
        else write({ ...response, result: { ...(result as object), protocolVersion: version } });
      },
      close: () => server.shutdown(),
    },
  });
  open.push(deepcode);
  return deepcode;
}

const says = (text: string) => ({
  type: 'assistant_message' as const,
  payload: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
});
const untilStopped = ({ signal }: TurnExecutionArgs): Promise<never> =>
  new Promise((_, reject) => {
    const stop = (): void => reject(new DOMException('aborted', 'AbortError'));
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop);
  });

async function session(execute: Execute) {
  return (await start(execute)).newSession({ cwd: '/work/game' });
}

describe('a turn', () => {
  it('says what happens, and how it ended', async () => {
    const seen: unknown[] = [];
    const game = await session(async ({ input, publishDelta }) => {
      seen.push(input);
      publishDelta('a', 'Two ');
      publishDelta('a', 'levels.');
      return { items: [says('Let me look.'), says('Two levels.')] };
    });
    const turn = game.send('How many?', { model: 'm', effort: 'high', mode: 'plan' });
    const events: ProtocolEvent[] = [];
    for await (const event of turn) events.push(event);
    expect(seen).toEqual([{ text: 'How many?', model: 'm', effort: 'high', mode: 'plan' }]);
    const deltas = events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : []));
    expect(deltas.join('')).toBe('Two levels.');
    expect(events.at(-1)!.type).toBe('turn.completed');

    const result = await turn.result;
    expect(result).toMatchObject({ status: 'completed', text: 'Two levels.' });
    expect(result).not.toHaveProperty('error');
    expect((await game.read()).turns).toEqual([result.turn]);
    // Whoever comes late gets all of it too.
    const again: ProtocolEvent[] = [];
    for await (const event of turn) again.push(event);
    expect(again).toEqual(events);
  });

  it('can be followed twice at the same time', async () => {
    const game = await session(async ({ publishDelta }) => {
      publishDelta('a', 'x');
      await new Promise((resolve) => setTimeout(resolve, 20));
      publishDelta('a', 'y');
      return {};
    });
    const turn = game.send('go');
    const follow = async (): Promise<string[]> => {
      const types: string[] = [];
      for await (const { type } of turn) types.push(type);
      return types;
    };
    const [one, two] = await Promise.all([follow(), follow()]);
    expect(one).toContain('turn.completed');
    expect(two).toEqual(one);
  });

  it('keeps to itself while another one runs', async () => {
    const deepcode = await start(async ({ input, publishDelta }) => {
      for (let n = 0; n < 3; n++) {
        publishDelta('a', String(input.text));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return { items: [says(String(input.text))] };
    });
    const texts = await Promise.all(
      ['one', 'two'].map(async (name) => {
        const turn = (await deepcode.newSession({ cwd: `/work/${name}` })).send(name);
        const said = new Set<string>();
        for await (const event of turn) if (event.type === 'item.delta') said.add(event.delta);
        return [[...said], (await turn.result).text];
      }),
    );
    expect(texts).toEqual([
      [['one'], 'one'],
      [['two'], 'two'],
    ]);
  });

  it('says why it failed', async () => {
    const game = await session(async () => {
      throw new Error('The key is not valid');
    });
    const { status, error } = await game.send('go').result;
    expect(status).toBe('failed');
    expect(error).toContain('The key is not valid');
  });

  it('is refused while another one runs, wherever one looks', async () => {
    const game = await session(untilStopped);
    const first = game.send('go');
    await first[Symbol.asyncIterator]().next();
    const second = game.send('go too');
    await expect(second.result).rejects.toThrow();
    await expect(
      (async () => {
        for await (const event of second) expect(event).toBeUndefined();
      })(),
    ).rejects.toThrow();
    await first.stop();
    expect((await first.result).status).toBe('interrupted');
  });

  it('takes messages', async () => {
    const read: string[] = [];
    const game = await session(async ({ inbox }) => {
      await vi.waitFor(() => {
        read.push(...inbox!.take().map(({ text }) => text));
        expect(read).toHaveLength(1);
      });
      return {};
    });
    const turn = game.send('go');
    expect(await turn.steer('and hurry')).toBe(true);
    await turn.result;
    expect(read).toEqual(['and hurry']);
    expect(await turn.steer('too late')).toBe(false);
  });
});

describe('stopping', () => {
  it('does not start what was stopped before', async () => {
    const execute = vi.fn(async () => ({}));
    const game = await session(execute);
    const signal = AbortSignal.abort(new Error('changed my mind'));
    await expect(game.send('go', { signal }).result).rejects.toThrow('changed my mind');
    expect(execute).not.toHaveBeenCalled();
    expect((await game.read()).turns).toEqual([]);
  });

  it('stops a turn that starts just now, and one that runs', async () => {
    const game = await session(untilStopped);
    for (const wait of [0, 20]) {
      const stop = new AbortController();
      const turn = game.send('go', { signal: stop.signal });
      await new Promise((resolve) => (wait ? setTimeout(resolve, wait) : setImmediate(resolve)));
      stop.abort();
      expect((await turn.result).status).toBe('interrupted');
    }
  });

  it('ends all turns with the server', async () => {
    const deepcode = await start(untilStopped);
    const turn = (await deepcode.newSession({ cwd: '/work' })).send('go');
    await turn[Symbol.asyncIterator]().next();
    await deepcode.close();
    await expect(turn.result).rejects.toThrow('closed');
  });

  it('says when the server is gone', async () => {
    const turn = (await session(untilStopped)).send('go');
    const events = turn[Symbol.asyncIterator]();
    await events.next();
    lose(new Error('it crashed'));
    await expect(turn.result).rejects.toThrow('it crashed');
  });
});

describe('permission', () => {
  /** Asks once, and says what the answer was. */
  const asks: Execute = async ({ requestApproval }) => ({
    items: [says(await requestApproval('Bash', 'Runs npm test', 'Bash(npm test)', 'call-1'))],
  });

  it('is denied when nobody is there to ask', async () => {
    expect((await (await session(asks)).send('go').result).text).toBe('deny');
  });

  it.each([
    ['allow', 'allow'],
    ['deny', 'deny'],
    ['always', 'always'],
    ['yes', 'deny'],
    [true, 'deny'],
    [undefined, 'deny'],
  ])('answer %j means %s', async (said, means) => {
    const approve = vi.fn(async () => said as ApprovalDecision);
    const { text } = await (await session(asks)).send('go', { approve }).result;
    expect(text).toBe(means);
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'Bash', rule: 'Bash(npm test)', itemId: 'call-1' }),
    );
  });

  it('is not given when the one who decides fails, and the turn stops', async () => {
    let stopped = false;
    const game = await session(async (args) => {
      args.signal.addEventListener('abort', () => (stopped = true));
      return asks(args);
    });
    const approve = (): never => {
      throw new Error('no terminal');
    };
    await expect(game.send('go', { approve }).result).rejects.toThrow('no terminal');
    expect(stopped).toBe(true);
    expect((await game.read()).turns.at(-1)!.status).toBe('interrupted');
  });

  it('comes too late after a stop', async () => {
    const game = await session(asks);
    const stop = new AbortController();
    const approve = async (): Promise<ApprovalDecision> => {
      stop.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'allow';
    };
    const { status, text } = await game.send('go', { approve, signal: stop.signal }).result;
    expect([status, text]).toEqual(['interrupted', '']);
  });
});

it('answers questions, or says that nobody does', async () => {
  const game = await session(async ({ requestUserInput }) => ({
    items: [says(await requestUserInput({ question: 'Which one?', options: [] }))],
  }));
  const answer = vi.fn(() => 'the red one');
  expect((await game.send('go', { answer }).result).text).toBe('the red one');
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ question: 'Which one?' }));
  expect((await game.send('go').result).text).toMatch(/^Nobody can answer/);
});

describe('sessions', () => {
  it('can be listed by folder and opened again', async () => {
    const deepcode = await start(async () => ({ items: [says('Hello.')] }));
    const game = await deepcode.newSession({ cwd: '/work/game' });
    await deepcode.newSession({ cwd: '/work/site' });
    await game.send('hi').result;
    expect(await deepcode.sessions()).toHaveLength(2);
    const [listed, ...others] = await deepcode.sessions({ cwd: '/work/game' });
    expect(others).toEqual([]);
    const again = await deepcode.openSession(listed!.id);
    expect([again.id, again.cwd]).toEqual([game.id, '/work/game']);
    expect((await again.read()).turns).toHaveLength(1);
    await expect(deepcode.openSession('nothing')).rejects.toThrow('not found');
  });

  it('need a server that speaks the same version', async () => {
    await expect(start(async () => ({}), 2)).rejects.toThrow('Unsupported');
  });
});
