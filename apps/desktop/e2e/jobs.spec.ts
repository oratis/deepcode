// What runs in the background: counted on the rail and above the composer, read
// and ended in the panel, of the session on screen and of the others.

import { expect, test, type Page } from '@playwright/test';

interface FixtureJob {
  id: string;
  threadId?: string;
  kind?: 'shell' | 'command' | 'agent';
  state?: 'running' | 'idle' | 'done' | 'failed' | 'stopped';
  title?: string;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number;
  awaited?: true;
  output?: string;
  url?: string;
}
interface Fixture {
  opened(fail?: boolean): string[];
  job(job: FixtureJob): Promise<void>;
  failNextRequest(method: string): void;
}
const fixture = (page: Page) => ({
  job: (job: FixtureJob) =>
    page.evaluate(
      (one) =>
        (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.job(one),
      job,
    ),
  opened: (fail = false) =>
    page.evaluate(
      (no) =>
        (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.opened(no),
      fail,
    ),
  failNext: (method: string) =>
    page.evaluate(
      (name) =>
        (
          window as unknown as { __DEEPCODE_FIXTURE__: Fixture }
        ).__DEEPCODE_FIXTURE__.failNextRequest(name),
      method,
    ),
});

const panel = (page: Page) => page.getByTestId('jobs-panel');
const rail = (page: Page) => page.getByRole('button', { name: /^Jobs, / });
const strip = (page: Page) => page.getByRole('button', { name: /^In the background: / });
const group = (page: Page, name: string) => panel(page).getByRole('region', { name });

async function start(page: Page, capabilities: string): Promise<void> {
  await page.goto(`/preview-app.html?capabilities=${capabilities}`);
  await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('fixture:fast');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Done before you knew it.')).toBeVisible();
}

test('shows what still runs after a turn, and ends it', async ({ page }) => {
  await start(page, 'jobs');
  await expect(strip(page)).toHaveCount(0);
  await rail(page).click();
  await expect(panel(page)).toContainText('Nothing runs in the background');
  await rail(page).click();
  await expect(panel(page)).toHaveCount(0);

  const shell = { id: 'shell-1', kind: 'shell', state: 'idle', title: 'npm test' } as const;
  await fixture(page).job({ ...shell, endedAt: new Date().toISOString() });
  await fixture(page).job({ id: 'command-1', title: 'npm run dev' });
  await expect(rail(page)).toHaveAccessibleName('Jobs, 1 running');
  await strip(page).getByText('In the background: 2').click();

  const rows = group(page, 'This session').getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Shell · Open, last used now');
  await expect(rows.last()).toContainText(/Command · Running for \d+ s/);

  await fixture(page).failNext('jobs/stop');
  await panel(page).getByRole('button', { name: 'Stop npm run dev' }).click();
  await expect(rows.last().getByRole('alert')).toContainText('Fixture request failed');
  await panel(page).getByRole('button', { name: 'Stop npm run dev' }).click();
  // It can still be read; there is nothing left to stop.
  await expect(rows).toHaveCount(1);
  const over = group(page, 'Ended').getByRole('listitem');
  await expect(over).toContainText('Command · Stopped after');
  await expect(over.getByRole('button')).toHaveCount(1);

  await panel(page).getByRole('button', { name: 'Close npm test' }).click();
  await expect(group(page, 'This session')).toHaveCount(0);
  await expect(strip(page)).toHaveCount(0);
  await expect(rail(page)).toHaveAccessibleName('Jobs, 0 running');
});

test('follows what a command writes, and tells how it ended', async ({ page }) => {
  await start(page, 'jobs');
  await fixture(page).job({ id: 'command-1', title: 'npm run dev' });
  await strip(page).click();
  const output = panel(page).getByLabel('Output', { exact: true });
  await panel(page).getByRole('button', { name: 'Output of npm run dev' }).click();
  await expect(output).toHaveText('Nothing written yet.');
  await fixture(page).job({ id: 'command-1', output: '\u001b[32mready\u001b[0m on port 5173\n' });
  await expect(output).toHaveText('ready on port 5173');

  // The latest lines are in view, until somebody scrolls up to read.
  const lines = (count: number): string =>
    Array.from({ length: count }, (_, n) => `line ${n}`).join('\n');
  const fromEnd = () =>
    output.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);
  await fixture(page).job({ id: 'command-1', output: lines(900) });
  await expect(output).toContainText('line 899');
  await expect(panel(page)).toContainText('Only the end is shown.');
  expect(await fromEnd()).toBeLessThan(5);
  await output.evaluate((box) => (box.scrollTop = 0));
  await fixture(page).job({ id: 'command-1', output: lines(1_000) });
  await expect(output).toContainText('line 999');
  expect(await output.evaluate((box) => box.scrollTop)).toBe(0);

  const endedAt = new Date().toISOString();
  await fixture(page).job({ id: 'command-1', state: 'failed', exitCode: 1, endedAt });
  await expect(group(page, 'Ended')).toContainText('(exit code 1)');
  await expect(strip(page)).toHaveCount(0);
});

test('leads to a development server while it runs', async ({ page }) => {
  await start(page, 'jobs');
  const dev = { id: 'command-1', title: 'npm run dev' };
  await fixture(page).job(dev);
  const link = page.getByRole('button', { name: 'Open localhost:5173 in the browser' });
  await expect(strip(page)).toBeVisible();
  await expect(link).toHaveCount(0);
  await fixture(page).job({ ...dev, state: 'running', url: 'http://localhost:5173/' });
  await link.click();
  await expect.poll(() => fixture(page).opened()).toEqual(['http://localhost:5173/']);
  await strip(page).click();
  await expect(panel(page).getByRole('listitem')).toContainText('localhost:5173');
  await expect(link).toHaveCount(2);

  await fixture(page).opened(true);
  await link.last().click();
  await expect(panel(page).getByRole('alert')).toContainText('nothing opens here');

  // Whatever the program writes, only an address on this computer is one.
  const other = { id: 'command-2', title: 'evil' };
  await fixture(page).job({ ...other, url: 'http://localhost.example.com/' });
  await expect(panel(page).getByRole('listitem')).toHaveCount(2);
  await expect(link).toHaveCount(2);
  await expect(page.getByText('localhost.example.com')).toHaveCount(0);

  await fixture(page).job({ ...dev, state: 'stopped', endedAt: new Date().toISOString() });
  await expect(link).toHaveCount(0);
});

test('the folder of the session opens in Terminal', async ({ page }) => {
  await page.goto('/preview-app.html?scenario=parallel');
  await page.getByRole('button', { name: /^Inspector/ }).click();
  const button = page.getByRole('button', { name: 'Open in Terminal' });
  await button.click();
  await expect.poll(() => fixture(page).opened()).toEqual([expect.stringMatching(/^\/.*\/test$/)]);
  await fixture(page).opened(true);
  await button.click();
  await expect(page.getByRole('alert')).toContainText('Could not open it: nothing opens here');
});

test('shows a sub-agent the agent waits for, and what other sessions run', async ({ page }) => {
  await start(page, 'jobs');
  const look = { id: 'agent-1', kind: 'agent', title: 'Look at the tests' } as const;
  await fixture(page).job({ ...look, awaited: true, output: '▸ Read package.json\n' });
  // It is part of the turn, so the conversation says nothing of its own about it.
  await expect(rail(page)).toHaveAccessibleName('Jobs, 1 running');
  await expect(strip(page)).toHaveCount(0);
  await rail(page).click();
  await expect(group(page, 'This session')).toContainText('the agent waits for it');
  await panel(page).getByRole('button', { name: 'Output of Look at the tests' }).click();
  await expect(panel(page).getByLabel('Output', { exact: true })).toContainText('▸ Read');

  // Another session on screen: the same job is one of the others, and leads back.
  await page.getByText('hi', { exact: true }).click();
  await expect(group(page, 'This session')).toHaveCount(0);
  const others = group(page, 'Other sessions');
  await expect(others.getByRole('listitem')).toHaveCount(1);
  await others.getByRole('button', { name: 'fixture:fast' }).click();
  await expect(group(page, 'This session').getByRole('listitem')).toHaveCount(1);
});

test('is not there when the server ends everything with the turn', async ({ page }) => {
  await start(page, 'none');
  await fixture(page).job({ id: 'command-1', title: 'npm run dev' });
  await expect(rail(page)).toHaveCount(0);
  await expect(strip(page)).toHaveCount(0);
});
