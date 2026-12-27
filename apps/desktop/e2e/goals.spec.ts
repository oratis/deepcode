// A goal from the first wish to the last word, against the preview's scripted
// app-server.

import { expect, test, type Locator, type Page } from '@playwright/test';

type Fixture = Record<string, (arg?: unknown) => unknown> & {
  protocolRequests: Array<{ method: string; params: Record<string, unknown> }>;
  notices: string[];
};

const fixture = (page: Page, action: string, argument?: unknown): Promise<void> =>
  page.evaluate(
    async ([name, arg]) => {
      const host = window as unknown as { __DEEPCODE_FIXTURE__: Fixture };
      await host.__DEEPCODE_FIXTURE__[name as string]!(arg);
    },
    [action, argument] as const,
  );
const sent = (page: Page, method: string): Promise<Array<Record<string, unknown>>> =>
  page.evaluate(
    (wanted) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.protocolRequests
        .filter((request) => request.method === wanted)
        .map(({ params }) => params),
    method,
  );
const notices = (page: Page): Promise<string[]> =>
  page.evaluate(
    () =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__
        .notices as string[],
  );

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message DeepCode' });
const panel = (page: Page): Locator => page.getByRole('complementary', { name: 'Goal' });
const headline = (page: Page): Locator => panel(page).getByRole('status').first();
const objective = (page: Page): Locator => panel(page).getByLabel('What is to be reached');
const rail = (page: Page): Locator => page.getByTitle(/^Goal — what this session is to reach/);

/** Up to a proposal in the panel. */
async function propose(page: Page): Promise<void> {
  await composer(page).fill('fixture:hold');
  await page.getByTitle('Attach / commands / memory').click();
  await page.getByRole('menuitem', { name: /Goal/ }).click();
  await panel(page).getByRole('button', { name: 'Ask for a proposal' }).click();
  await expect(panel(page)).toContainText('The agent is working out a proposal');
  await fixture(page, 'proposeGoal');
  await expect(objective(page)).toHaveValue(/refuses unknown names/);
}

async function start(page: Page): Promise<void> {
  await propose(page);
  await fixture(page, 'finishInterrupt');
  await panel(page).getByRole('button', { name: 'Start' }).click();
  await expect(headline(page)).toHaveText('The agent works towards it');
}

test.beforeEach(async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=attention,goals');
  await expect(page.locator('.app-shell')).toBeVisible();
});

test('is agreed on before anything runs towards it', async ({ page }) => {
  await propose(page);
  // It was asked for in a turn that can only read, and nothing has started.
  expect((await sent(page, 'turn/start'))[0]).toMatchObject({
    input: { text: 'fixture:hold', mode: 'plan' },
  });
  await expect(composer(page)).toHaveValue('');
  expect(await sent(page, 'goals/start')).toEqual([]);
  await fixture(page, 'finishInterrupt');

  await objective(page).fill('The login refuses unknown names.');
  await panel(page).getByRole('button', { name: 'Remove point 2' }).click();
  await panel(page).getByRole('button', { name: 'Add a point' }).click();
  await panel(page).getByRole('textbox', { name: 'Point 3' }).fill('The docs say so');
  // Another proposal does not take away what the user wrote.
  await fixture(page, 'proposeGoal', { objective: 'Something else' });
  await expect(objective(page)).toHaveValue('The login refuses unknown names.');
  await expect(panel(page)).toContainText('The agent has made another proposal.');

  const budget = panel(page).getByLabel('Budget in tokens');
  await expect(budget).toHaveValue('2000000');
  await budget.fill('1.5');
  await expect(panel(page).getByRole('button', { name: 'Start' })).toBeDisabled();
  await budget.fill('500000');
  await expect(panel(page)).toContainText(/500,000 tokens with .+ ¥ \d/);
  const mode = panel(page).getByLabel('Permission mode');
  // Nothing can be done in plan mode, so it is not on offer.
  await expect(mode.locator('option', { hasText: 'Plan' })).toHaveCount(0);
  await mode.selectOption('acceptEdits');
  await panel(page).getByRole('button', { name: 'Start' }).click();

  await expect(headline(page)).toHaveText('The agent works towards it');
  expect((await sent(page, 'goals/start'))[0]).toMatchObject({
    tokens: 500_000,
    input: { mode: 'acceptEdits', model: expect.any(String), effort: expect.any(String) },
    spec: {
      objective: 'The login refuses unknown names.',
      criteria: [
        '`npm test` passes, with a test for an unknown name',
        'package.json has no new dependency',
        'The docs say so',
      ],
      bounds: 'The page itself keeps its look.',
    },
  });
  // The conversation goes on in its own mode.
  await expect(page.getByTitle('Mode controls how tool calls are approved')).toContainText(
    'Default',
  );
});

test('goes on turn after turn, and ends when the user agrees', async ({ page }) => {
  await start(page);
  await expect(rail(page)).toContainText('•');
  const turns = page.locator('.msg.from-goal');
  await expect(turns).toHaveCount(1);
  await expect(turns.first().getByText('Goal · turn 1')).toBeVisible();
  await expect(turns.first()).toContainText('The login refuses unknown names');
  // What the agent was told is there, but does not fill the conversation.
  const told = turns.first().locator('.gl-told');
  await expect(told).toBeHidden();
  await turns.first().getByText('What the agent was told').click();
  await expect(told).toContainText('It is reached when all of this is true');

  await fixture(page, 'goalStep', { used: 300_000 });
  await fixture(page, 'goalStep', { used: 250_000 });
  await expect(turns).toHaveCount(3);
  await expect(panel(page)).toContainText('550,000 of 2,000,000 tokens · turns: 3 · Default');
  await expect(panel(page).getByRole('meter')).toHaveAttribute('aria-valuenow', '550000');

  await fixture(page, 'reportGoal', {
    summary: 'Unknown names are **refused**.',
    checks: [
      { met: true, evidence: 'npm test: 12 passed' },
      { met: true, evidence: 'Seen on /login' },
      { met: true, evidence: 'git diff package.json is empty' },
    ],
  });
  await expect(headline(page)).toHaveText('The agent says it is reached');
  await expect(rail(page)).toContainText('!');
  await expect(panel(page).locator('.gl-report strong')).toHaveText('refused');
  await expect(panel(page)).toContainText('✓ npm test: 12 passed');
  await expect(panel(page)).toContainText('Look at the changes before you agree');
  await panel(page).getByRole('button', { name: 'It is reached' }).click();
  await expect(headline(page)).toHaveText('Reached');
  expect(await sent(page, 'goals/close')).toEqual([expect.objectContaining({ reached: true })]);

  await panel(page).getByRole('button', { name: 'New goal' }).click();
  await expect(panel(page).getByLabel('What do you want to reach?')).toBeVisible();
});

test('waits for the user, and goes on with what they say', async ({ page }) => {
  await start(page);
  await fixture(page, 'reportGoal', { summary: 'Which database has the names?' });
  await expect(headline(page)).toHaveText('The agent needs you');
  await expect(panel(page)).toContainText('Which database has the names?');
  await panel(page).getByLabel('What the agent should know').fill('The one of the shop.');
  await panel(page).getByRole('button', { name: 'Go on' }).click();
  await expect(headline(page)).toHaveText('The agent works towards it');
  expect((await sent(page, 'goals/start'))[1]).toMatchObject({ note: 'The one of the shop.' });
  await expect(
    page.locator('.msg.from-goal').last().getByText('The one of the shop.'),
  ).toBeVisible();

  // A report is not the last word either.
  const check = { met: true, evidence: 'Seen' };
  await fixture(page, 'reportGoal', { summary: 'Done.', checks: [check, check, check] });
  await panel(page).getByRole('button', { name: 'Not yet…' }).click();
  await expect(panel(page).getByLabel('What the agent should know')).toHaveValue('');
  await panel(page).getByRole('button', { name: 'Change the goal' }).click();
  await objective(page).fill('Something smaller');
  await panel(page).getByRole('button', { name: 'Go on' }).click();
  await expect(headline(page)).toHaveText('The agent works towards it');
  expect((await sent(page, 'goals/start'))[2]).toMatchObject({
    spec: { objective: 'Something smaller' },
  });
});

test('stops when the user says so, in the panel or in the conversation', async ({ page }) => {
  await start(page);
  await panel(page).getByRole('button', { name: 'Stop' }).click();
  await expect(headline(page)).toHaveText('You stopped it');
  await expect(rail(page)).not.toContainText('!');
  await panel(page).getByRole('button', { name: 'Go on' }).click();
  await expect(headline(page)).toHaveText('The agent works towards it');
  await page.locator('.composer').getByRole('button', { name: 'Stop' }).click();
  await expect(headline(page)).toHaveText('You stopped it');
  await expect(page.locator('.msg.from-goal')).toHaveCount(2);

  await panel(page).getByRole('button', { name: 'Give it up' }).click();
  await expect(panel(page).getByLabel('What do you want to reach?')).toBeVisible();
  expect(await sent(page, 'goals/close')).toEqual([expect.objectContaining({ reached: false })]);
});

test('can be dropped before there is a proposal', async ({ page }) => {
  await rail(page).click();
  await panel(page).getByLabel('What do you want to reach?').fill('fixture:hold');
  await panel(page).getByRole('button', { name: 'Ask for a proposal' }).click();
  await fixture(page, 'finishInterrupt');
  await expect(panel(page)).toContainText('There is no proposal yet.');
  await panel(page).getByRole('button', { name: 'No goal after all' }).click();
  await expect(panel(page)).toContainText('Say what you want to reach.');
});

test('says why it stopped, and what the server refuses', async ({ page }) => {
  await start(page);
  await fixture(page, 'goalStep', { stop: { by: 'failed', message: 'The key was rejected' } });
  await expect(headline(page)).toHaveText('Stopped: a turn failed');
  await expect(panel(page)).toContainText('The key was rejected');
  await fixture(page, 'failNextRequest', 'goals/start');
  await panel(page).getByRole('button', { name: 'Go on' }).click();
  await expect(panel(page).getByRole('alert').last()).toHaveText('Fixture request failed');
  await panel(page).getByRole('button', { name: 'Go on' }).click();
  await fixture(page, 'goalStep', { used: 9_000_000 });
  await expect(headline(page)).toHaveText('Stopped: the budget is used up');
});

test('tells a user who looks elsewhere once, when it is over', async ({ page }) => {
  await start(page);
  const before = (await notices(page)).length;
  await page.getByRole('button', { name: 'New session' }).first().click();
  await fixture(page, 'goalStep', { used: 10 });
  await fixture(page, 'goalStep', { used: 10 });
  expect(await notices(page)).toHaveLength(before);
  // Each session has its own.
  await expect(panel(page).getByLabel('What do you want to reach?')).toBeVisible();
  await fixture(page, 'reportGoal', { summary: 'Which one?' });
  await expect.poll(() => notices(page)).toHaveLength(before + 1);
  expect((await notices(page)).at(-1)).toMatch(/^finished/);
});

test('can be written without the agent, in a session that has not begun', async ({ page }) => {
  await rail(page).click();
  await panel(page).getByRole('button', { name: 'Write it myself' }).click();
  await expect(panel(page).getByRole('button', { name: 'Start' })).toBeDisabled();
  await objective(page).fill('Say hello');
  await panel(page).getByLabel('Point 1').fill('hello.txt is there');
  await panel(page).getByRole('button', { name: 'Start' }).click();
  await expect(headline(page)).toHaveText('The agent works towards it');
  await expect(page.locator('.msg.from-goal')).toContainText('Say hello');
  expect(await sent(page, 'thread/start')).toHaveLength(1);
});

test('is not there when the server has none', async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=attention');
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await page.getByTitle('Attach / commands / memory').click();
  await expect(page.getByRole('menuitem', { name: /Goal/ })).toHaveCount(0);
});
