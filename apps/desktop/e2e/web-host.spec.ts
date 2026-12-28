// The page of `deepcode web`, handed out by the real host. Only the model is
// played by the test.

import { expect, test, type Page } from '@playwright/test';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AppServer,
  AttentionQueue,
  SessionMessages,
  WebDevices,
  WebHost,
  type TurnExecutionArgs,
  type TurnExecutionResult,
  type WebHostOptions,
} from '../../server/dist/index.js';

const page = fileURLToPath(new URL('../../server/dist/web/', import.meta.url));

/** What the turn does; each test sets its own. */
type Execute = (args: TurnExecutionArgs) => Promise<TurnExecutionResult>;

const ends: Array<() => Promise<void>> = [];
test.afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

async function serve(
  execute: Execute,
  messages?: SessionMessages,
  remote?: WebHostOptions['remote'],
): Promise<string> {
  const cwd = messages ? process.cwd() : '/work/game';
  const server = new AppServer({
    messages,
    executor: { steerable: true, execute },
    attention: AttentionQueue,
    onEvent: (event) => host.publish(event),
  });
  const host: WebHost = new WebHost({
    ...{ page, cwd, remote },
    handle: (request) => server.handle(request),
  });
  const url = await host.listen();
  ends.push(async () => {
    await server.shutdown();
    await host.close();
  });
  return `${url}#token=${host.token}`;
}

const says = (text: string) => ({
  type: 'assistant_message' as const,
  payload: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

/** Writes, asks, and ends the way that was decided. */
const careful: Execute = async ({ publishDelta, publishToolStarted, requestApproval, signal }) => {
  publishDelta('a', 'I will run <img src=x onerror=alert(1)> the tests.');
  publishToolStarted('call', 'Bash', { command: 'npm test' });
  const decision = await requestApproval('Bash', 'npm test', 'Bash(npm test)');
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  return { items: [says(`Decided: ${decision}`)] };
};

async function ask(at: Page, text = 'Test it'): Promise<void> {
  await at.getByRole('button', { name: 'Start' }).click();
  await at.getByRole('textbox', { name: 'Message' }).fill(text);
  await at.getByRole('button', { name: 'Send' }).click();
}

test('a turn is started, asks, and goes on as decided', async ({ page: window }) => {
  const errors: string[] = [];
  window.on('pageerror', (error) => errors.push(error.message));
  window.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  await window.goto(await serve(careful));
  await expect(window.getByText('No sessions yet.')).toBeVisible();
  expect(window.url()).not.toContain('token');
  await ask(window);
  // As text: nothing that a model writes becomes part of the page.
  await expect(
    window.getByText('I will run <img src=x onerror=alert(1)> the tests.'),
  ).toBeVisible();
  const request = window.locator('.waiting section');
  await expect(request).toContainText('DeepCode wants to use Bash');
  await expect(window).toHaveTitle(/^\(1\) /);
  await request.getByRole('button', { name: 'Always allow Bash(npm test)' }).click();
  await expect(window.getByText('Decided: always')).toBeVisible();
  await expect(request).toHaveCount(0);
  await expect(window.getByRole('button', { name: 'Stop' })).toBeHidden();

  await window.getByRole('button', { name: 'All sessions' }).click();
  await expect(window.getByRole('link', { name: /Test it/ })).toBeVisible();
  await window.goBack();
  await expect(window.getByText('Decided: always')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a reload in the middle of a turn loses nothing', async ({ page: window }) => {
  await window.goto(await serve(careful));
  await ask(window);
  await expect(window.locator('.waiting section')).toBeVisible();
  await window.reload();
  await expect(window.locator('.entry.user')).toHaveText('Test it');
  await expect(window.locator('.entry.assistant')).toContainText('the tests.');
  await expect(window.locator('.entry.tool summary')).toContainText('npm test');
  await window.getByRole('button', { name: 'Deny' }).click();
  await expect(window.getByText('Decided: deny')).toBeVisible();
});

test('a message of another session says whose it is, and leads there', async ({ page: window }) => {
  const messages = new SessionMessages();
  const execute: Execute = async ({ thread, turn, input, signal }) => {
    if (input.text !== 'Ask them') return { items: [says(`Heard: ${String(input.text)}`)] };
    const { id: threadId, cwd } = thread;
    const [list, send] = messages.tools({
      ...{ threadId, turnId: turn.id, cwd, mode: 'default', signal, input },
    });
    const { content } = await list!.execute({}, { cwd });
    const session_id = content.split(' ')[0]!;
    const answer = await send!.execute({ session_id, message: 'What now?' }, { cwd });
    return { items: [says(answer.content)] };
  };
  await window.goto(await serve(execute, messages));
  await ask(window, 'Design it');
  await expect(window.getByText('Heard: Design it')).toBeVisible();
  await window.getByRole('button', { name: 'All sessions' }).click();
  await ask(window, 'Ask them');
  await expect(window.locator('.entry.assistant')).toContainText('Heard: What now?');

  await window.getByRole('button', { name: 'All sessions' }).click();
  await window.getByRole('link', { name: /Design it/ }).click();
  const message = window.locator('.entry.user').nth(1);
  await expect(message).toContainText('Written by the agent of another session: Ask them');
  await expect(message).toContainText('What now?');
  await message.getByRole('button', { name: 'Ask them' }).click();
  await expect(window.locator('.entry.user')).toHaveText(['Ask them']);
});

test('the card of a tool is there live and after a reload, as text', async ({ page: window }) => {
  const card = {
    title: 'Coverage <b>',
    status: 'warn',
    rows: [{ label: 'src/a.ts', value: '41%', status: 'bad' }],
  };
  const call = { id: 'call', name: 'plugin__coverage-card__report', input: {} };
  await window.goto(
    await serve(async ({ publishToolStarted, publishToolCompleted, requestUserInput }) => {
      publishToolStarted(call.id, call.name, call.input);
      await requestUserInput({ question: 'Ready?', options: [] });
      const result = { content: 'src/a.ts 41%', isError: false, data: { card } };
      publishToolCompleted(call.id, result);
      await requestUserInput({ question: 'Go on?', options: [] });
      const block = { type: 'tool_result', tool_use_id: call.id, content: result.content, card };
      return {
        items: [
          {
            type: 'assistant_message',
            payload: {
              message: { role: 'assistant', content: [{ type: 'tool_use', ...call }] },
            },
          },
          {
            type: 'tool_result',
            payload: { message: { role: 'user', content: [block] } },
          },
        ],
      };
    }),
  );
  await ask(window);
  const shown = window.getByRole('table', { name: 'Coverage <b>' });
  const row = shown.getByRole('row', { name: 'src/a.ts 41% Bad' });
  await window.locator('.entry.tool summary').click();
  await expect(window.getByText('Still running')).toBeVisible();
  await window.getByLabel('Your own answer').fill('yes');
  await window.getByRole('button', { name: 'Answer' }).click();
  await expect(row).toBeVisible();
  // It was open, and stays so.
  await expect(window.locator('.entry.tool pre').last()).toHaveText('src/a.ts 41%');
  await expect(window.getByText('Go on?')).toBeVisible();
  await window.getByLabel('Your own answer').fill('yes');
  await window.getByRole('button', { name: 'Answer' }).click();
  await expect(window.getByRole('button', { name: 'Send' })).toBeEnabled();
  await window.reload();
  await expect(row).toBeVisible();
  await expect(window.locator('.entry.tool pre').last()).toBeHidden();
  await window.locator('.entry.tool summary').click();
  await expect(window.locator('.entry.tool pre').last()).toHaveText('src/a.ts 41%');
});

test('a second window watches, and answers only after it took over', async ({ browser }) => {
  const address = await serve(careful);
  const [desk, phone] = [
    await browser.newPage(),
    await browser.newPage({ viewport: { width: 375, height: 740 } }),
  ];
  await desk.goto(address);
  await ask(desk);
  await expect(desk.getByRole('button', { name: 'Allow once' })).toBeVisible();

  await phone.goto(address);
  await phone
    .locator('.needs-you')
    .getByRole('link', { name: /Test it/ })
    .click();
  await expect(phone.getByText('Another window runs this session.')).toBeVisible();
  await expect(phone.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
  await expect(phone.getByRole('textbox', { name: 'Message' })).toBeDisabled();
  await phone.getByRole('button', { name: 'Take over' }).click();
  await expect(desk.getByText('Another window runs this session.')).toBeVisible();
  const width = () => phone.evaluate(() => document.documentElement.scrollWidth);
  expect(await width()).toBeLessThanOrEqual(375);
  await phone.getByRole('button', { name: 'Allow once' }).click();
  for (const window of [desk, phone])
    await expect(window.getByText('Decided: allow')).toBeVisible();
  await expect(desk.getByRole('textbox', { name: 'Message' })).toBeEnabled();
});

test('a running turn takes a message, a question and a stop', async ({ page: window }) => {
  await window.goto(
    await serve(async ({ inbox, publishSteered, requestUserInput, publishDelta, signal }) => {
      const read = (): boolean => {
        const messages = inbox!.take();
        for (const { id, text } of messages) publishSteered!(id, text);
        return messages.length > 0;
      };
      while (!read()) await new Promise((resolve) => setTimeout(resolve, 10));
      const options = [
        { label: 'Red', description: 'like before' },
        { label: 'Blue', description: '' },
      ];
      publishDelta('a', await requestUserInput({ question: 'Which color?', options }));
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      throw new DOMException('aborted', 'AbortError');
    }),
  );
  await ask(window);
  await expect(window.getByRole('button', { name: 'Stop' })).toBeVisible();
  const message = window.getByRole('textbox', { name: 'Message' });
  await message.fill('Quickly');
  await message.press('Enter');
  await expect(window.locator('.entry.user')).toHaveText(['Test it', 'Quickly']);
  await window.getByLabel('Blue').check();
  await window.getByLabel('Your own answer').fill('dark');
  await window.getByRole('button', { name: 'Answer' }).click();
  await expect(window.locator('.entry.assistant')).toHaveText('Blue, dark');
  await window.getByRole('button', { name: 'Stop' }).click();
  await expect(window.getByRole('button', { name: 'Stop' })).toBeHidden();
  await expect(window.getByRole('button', { name: 'Send' })).toBeEnabled();
});

test('without the token there is nothing to see', async ({ page: window }) => {
  const address = await serve(careful);
  await window.goto(address.split('#')[0]!);
  await expect(window.getByRole('alert')).toContainText('does not accept this address');
});

test.describe('a phone', () => {
  test.use({ viewport: { width: 375, height: 740 } });

  /** A window of this computer, and a phone that shows a code. */
  async function pair(phone: Page, desk: Page, execute: Execute) {
    const home = await mkdtemp(join(tmpdir(), 'dc-phone-'));
    ends.push(() => rm(home, { recursive: true, force: true }));
    const devices = new WebDevices(home);
    const address = await serve(execute, undefined, { devices, name: 'my-mac.example' });
    await desk.goto(address);
    const url = address.split('#')[0]!;
    const code = await devices.offer();
    await phone.goto(`${url}#pair=${code}`);
    await phone.getByRole('textbox', { name: 'Name' }).fill('My phone');
    // Out of the address bar before anything else happens.
    expect(phone.url()).toBe(url);
    await phone.getByRole('button', { name: 'Pair this device' }).click();
    await expect(phone.getByText('Nothing runs, and nothing waits for you.')).toBeVisible();
    return { devices, url, code };
  }

  test('is paired, allows once, and sees how it ends', async ({ page: phone, browser }) => {
    const errors: string[] = [];
    phone.on('pageerror', (error) => errors.push(error.message));
    phone.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
    const desk = await browser.newPage();
    const { devices } = await pair(phone, desk, careful);
    expect((await devices.list()).map(({ name }) => name)).toEqual(['My phone']);
    await expect(phone.getByRole('button', { name: 'Start' })).toHaveCount(0);

    await ask(desk);
    await phone
      .locator('.needs-you')
      .getByRole('link', { name: /Test it/ })
      .click();
    const request = phone.locator('.waiting section');
    await expect(request).toContainText('DeepCode wants to use Bash');
    await expect(phone.locator('.entry.assistant')).toContainText('the tests.');
    await expect(phone.getByRole('button', { name: /Always allow/ })).toHaveCount(0);
    await expect(phone.getByRole('textbox', { name: 'Message' })).toBeHidden();
    await expect(phone.getByRole('button', { name: 'Send' })).toBeHidden();
    await expect(phone.getByRole('button', { name: 'Stop' })).toBeVisible();
    const width = () => phone.evaluate(() => document.documentElement.scrollWidth);
    expect(await width()).toBeLessThanOrEqual(375);

    // The secret of a device outlives the window.
    await phone.reload();
    await request.getByRole('button', { name: 'Allow once' }).click();
    for (const window of [desk, phone])
      await expect(window.getByText('Decided: allow')).toBeVisible();
    await expect(phone.getByRole('button', { name: 'Stop' })).toBeHidden();
    // It was the window's turn all the time.
    await expect(desk.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    expect(errors).toEqual([]);
  });

  test('answers, stops, and leaves payments to the computer', async ({ page: phone, browser }) => {
    const desk = await browser.newPage();
    await pair(phone, desk, async (args) => {
      const options = [{ label: 'Red', description: '' }];
      args.publishDelta('a', await args.requestUserInput({ question: 'Which color?', options }));
      await args.requestApproval('payment.send', '1 USDC', undefined, undefined, 'plan');
      return careful(args);
    });
    await ask(desk);
    await phone.getByRole('link', { name: /Test it/ }).click();
    await phone.getByLabel('Red').check();
    await phone.getByRole('button', { name: 'Answer' }).click();
    const request = phone.locator('.waiting section');
    await expect(request).toContainText('payment.send');
    await expect(request).toContainText('Mode: Plan only');
    await expect(request).toContainText('only be allowed on the computer itself');
    await expect(request.getByRole('button')).toHaveText(['Deny']);
    await request.getByRole('button').click();
    await expect(request).toContainText('Bash');
    await phone.getByRole('button', { name: 'Stop' }).click();
    await expect(phone.getByRole('button', { name: 'Stop' })).toBeHidden();
    await expect(desk.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  test('is told that it is out, and that a link was used', async ({ page: phone, browser }) => {
    const { devices, url, code } = await pair(phone, await browser.newPage(), careful);
    await devices.forget('all');
    await expect(phone.getByRole('alert')).toBeVisible({ timeout: 20_000 });
    await phone.goto(`${url}?again#pair=${code}`);
    await phone.getByRole('button', { name: 'Pair this device' }).click();
    await expect(phone.getByRole('alert')).toContainText('This link is not good any more');
  });
});
