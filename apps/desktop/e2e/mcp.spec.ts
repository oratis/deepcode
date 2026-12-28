// Settings → MCP servers: what is connected, why something isn't, and trying again.

import { expect, test, type Page } from '@playwright/test';

interface Fixture {
  mcpChanged(name: string, now: object): Promise<void>;
  failNextRequest(method: string): void;
}
const fixture = (page: Page) => ({
  changed: (name: string, now: object) =>
    page.evaluate(
      ([server, state]) =>
        (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.mcpChanged(
          server as string,
          state as object,
        ),
      [name, now],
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

const row = (page: Page, name: string) =>
  page.locator('.mcp-servers > li').filter({ hasText: name });

async function open(page: Page): Promise<void> {
  const composer = page.getByRole('textbox', { name: 'Message DeepCode' });
  await composer.fill('/mcp');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mcp-servers')).toBeVisible();
}

async function startSession(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('fixture:fast');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Done before you knew it.')).toBeVisible();
}

test('shows what is connected, and what a server said that is not', async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=mcp');
  await startSession(page);
  await open(page);
  await expect(row(page, 'filesystem')).toContainText('Connected with your next message');
  await expect(row(page, 'browser')).toContainText('from a plugin');
  await expect(row(page, 'staging-db')).toContainText('switched off');
  await expect(row(page, 'staging-db').getByRole('button')).toHaveCount(0);
  await expect(row(page, 'project-tools')).toContainText('deepcode trust');
  await expect(row(page, 'project-tools').getByRole('button')).toHaveCount(0);

  await fixture(page).changed('filesystem', { state: 'connected', tools: 11 });
  await expect(row(page, 'filesystem')).toContainText('11 tools');
  await expect(page.getByText('1 of 5 connected')).toBeVisible();
  await fixture(page).changed('github', {
    state: 'failed',
    error: 'the server ended with exit code 1',
    output: 'GITHUB_TOKEN is not set',
  });
  await expect(row(page, 'github')).toContainText('ended with exit code 1');
  await expect(row(page, 'github').getByText('GITHUB_TOKEN is not set')).toBeVisible();
});

test('connects a server again', async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=mcp');
  await startSession(page);
  await open(page);
  await fixture(page).changed('github', { state: 'failed', error: 'offline' });
  const connect = page.getByRole('button', { name: 'Connect github' });
  await fixture(page).failNext('mcp/reconnect');
  await connect.click();
  await expect(row(page, 'github').getByRole('alert')).toContainText('Fixture request failed');
  await connect.click();
  await expect(row(page, 'github')).toContainText('connecting');
  await expect(row(page, 'github').getByRole('alert')).toHaveCount(0);
  await expect(connect).toHaveCount(0);
  await fixture(page).changed('github', { state: 'connected', tools: 3 });
  await expect(page.getByRole('button', { name: 'Reconnect github' })).toBeVisible();
});

test('says when the list cannot be read', async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=mcp');
  await startSession(page);
  await fixture(page).failNext('mcp/list');
  await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('/mcp');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Could not read the MCP servers');
});
