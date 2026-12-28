// ⌘K, the settings form, the usage page, and the look and language of the app.

import { expect, test, type Page } from '@playwright/test';

const PREFERENCES = 'deepcode.desktop.preferences';

async function open(page: Page, url = '/preview-app.html'): Promise<void> {
  await page.goto(url);
  await expect(page.locator('.app-shell')).toBeVisible();
}

const fixture = <T>(page: Page, field: 'settingsFile' | 'windowTheme'): Promise<T> =>
  page.evaluate(
    (name) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Record<string, unknown> }).__DEEPCODE_FIXTURE__[
        name
      ],
    field,
  ) as Promise<T>;

async function openSettings(page: Page, screen?: string): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  if (screen) await page.locator('.set-nav').getByRole('button', { name: screen }).click();
}

const palette = (page: Page) => page.getByRole('dialog', { name: 'Go to' });

test.describe('⌘K', () => {
  test('lists sessions that wait first, and opens one from the keyboard', async ({ page }) => {
    await open(page, '/preview-app.html?scenario=parallel');
    await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('kept');
    await page.keyboard.press('Meta+k');
    const options = palette(page).getByRole('option');
    await expect(options.nth(0)).toContainText('Add a second phase to the boss');
    await expect(options.nth(0)).toContainText('Needs approval');
    await expect(options.nth(1)).toContainText('Needs an answer');
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(palette(page)).toBeHidden();
    await expect(page.locator('.interaction-panel')).toBeVisible();
  });

  test('finds commands and settings, and Escape gives the focus back', async ({ page }) => {
    await open(page);
    const composer = page.getByRole('textbox', { name: 'Message DeepCode' });
    await composer.fill('a draft');
    await page.keyboard.press('Meta+k');
    await page.keyboard.type('nothing like it');
    await expect(palette(page).getByText('Nothing matches.')).toBeVisible();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await expect(palette(page)).toBeHidden();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('a draft');

    await page.getByRole('button', { name: /Go to…/ }).click();
    await page.keyboard.type('usage');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Tokens and estimated cost')).toBeVisible();
  });
});

test.describe('the settings form', () => {
  test('saves one setting at once and leaves the rest of the file', async ({ page }) => {
    await open(page);
    await openSettings(page);
    const before = await fixture<Record<string, unknown>>(page, 'settingsFile');
    await page.getByLabel('Sandbox for commands').selectOption('read-only');
    await expect(page.getByText('✓ Saved', { exact: true })).toBeVisible();
    expect(await fixture(page, 'settingsFile')).toEqual({
      ...before,
      sandbox: { mode: 'read-only' },
    });
    await page.getByLabel('Sandbox for commands').selectOption('');
    await expect
      .poll(async () => (await fixture<{ sandbox?: unknown }>(page, 'settingsFile')).sandbox)
      .toBeUndefined();
    expect(await fixture(page, 'settingsFile')).toEqual(before);
  });

  test('says what no sandbox means, and waits for unsaved JSON', async ({ page }) => {
    await open(page);
    await openSettings(page);
    const sandbox = page.getByLabel('Sandbox for commands');
    await sandbox.selectOption('danger-full-access');
    await expect(page.getByText(/Commands can change and read any file you can/)).toBeVisible();
    await page.getByRole('button', { name: 'JSON', exact: true }).click();
    await page.getByRole('textbox', { name: 'Settings JSON' }).fill('{"model":"glm-4.7"}');
    await page.getByRole('button', { name: 'Overview' }).click();
    await expect(sandbox).toBeDisabled();
    await expect(page.getByText(/The JSON view has changes that are not saved/)).toBeVisible();
  });
});

test('adds up the usage for a period, and says what is missing', async ({ page }) => {
  await open(page);
  await openSettings(page, 'Usage');
  const cost = page.locator('.usage-totals > div').first();
  await expect(cost).toContainText('≥ ¥ 2.54');
  await expect(page.getByText(/No price is known for glm-4.7/)).toBeVisible();
  await page.getByText('Everything', { exact: true }).click();
  await expect(cost).toContainText('≥ ¥ 7.74');
  await expect(page.getByText(/17 turns are not in here/)).toBeVisible();
});

test.describe('theme', () => {
  test('changes at once, with the title bar, and stays', async ({ page }) => {
    await open(page);
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const dark = await background();
    await openSettings(page, 'This app');
    await page.getByRole('radio', { name: 'Light' }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect.poll(background).not.toBe(dark);
    expect(await fixture(page, 'windowTheme')).toBe('light:light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test('follows the system while it is running', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.addInitScript(
      ([key]) => localStorage.setItem(key!, JSON.stringify({ theme: 'system' })),
      [PREFERENCES],
    );
    await open(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await fixture(page, 'windowTheme')).toBe('system:dark');
  });
});

test.describe('language', () => {
  test('changes at once, everywhere on the screen, and stays', async ({ page }) => {
    await open(page);
    await page.locator('[title*="2026-06-02-aaa111"]').click();
    await openSettings(page, 'This app');
    await page.getByRole('radio', { name: '简体中文' }).check();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(page.locator('.set-nav')).toContainText('本应用');
    await page.getByRole('button', { name: /返回对话/ }).click();
    await expect(page.getByRole('textbox', { name: '给 DeepCode 发消息' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: '今天要做什么？' })).toBeVisible();

    // The words of the backend are in the same language; the name of a kind is sent, no text.
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.locator('.set-nav').getByRole('button', { name: '本应用' }).click();
    await page.getByRole('button', { name: '发送测试通知' }).click();
    await expect(page.getByText(/^已发送/)).toBeVisible();
    await page.getByRole('radio', { name: 'English' }).check();
    await expect(page.getByRole('button', { name: 'Send a test notification' })).toBeVisible();
  });

  test.describe('on a Chinese system', () => {
    test.use({ locale: 'zh-CN' });
    test('starts in Chinese, and ⌘K knows both names', async ({ page }) => {
      await open(page);
      for (const words of ['用量', 'usage']) {
        await page.keyboard.press('Meta+k');
        await page.getByRole('combobox').fill(words);
        await expect(page.getByRole('option').first()).toContainText('用量');
        await page.keyboard.press('Escape');
      }
    });

    test('fits a narrow window in every settings screen', async ({ page }) => {
      await page.setViewportSize({ width: 800, height: 600 });
      await open(page);
      await page.getByRole('button', { name: '设置', exact: true }).click();
      const screens = page.locator('.set-nav').getByRole('button');
      await expect(screens).toHaveCount(9);
      for (const screen of await screens.all()) {
        await screen.click();
        const wide = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(wide, await screen.innerText()).toBeLessThanOrEqual(0);
      }
    });
  });
});

test('a provider of your own is added, used and removed', async ({ page }) => {
  await open(page);
  await openSettings(page, 'Models');
  const form = page.getByRole('form', { name: 'Add a provider' });
  const add = form.getByRole('button', { name: 'Add' });
  await expect(add).toBeDisabled();
  await form.getByLabel('Name').fill('Our lab');
  await form.getByLabel('Base URL').fill('http://lab.invalid/v1');
  await form.getByLabel('Models').fill('coder, coder-large');
  await form.getByLabel('API key').fill('k-test');
  await add.click();
  await expect(form.getByRole('alert')).toContainText('must use HTTPS');
  await form.getByLabel('Base URL').fill('https://lab.invalid/v1');
  await add.click();
  await expect(form.getByRole('status')).toContainText('Our lab was added');
  expect(await fixture(page, 'settingsFile')).toMatchObject({
    providers: {
      'our-lab': {
        name: 'Our lab',
        baseURL: 'https://lab.invalid/v1',
        models: ['coder', 'coder-large'],
      },
    },
  });
  // The key goes to the backend, not into the settings.
  expect(JSON.stringify(await fixture(page, 'settingsFile'))).not.toContain('k-test');
  const card = page.getByRole('form', { name: 'Our lab API key' });
  await expect(card.getByRole('button', { name: 'Remove key' })).toBeVisible();
  await expect(page.locator('.provider-about').first()).toHaveText(
    'https://lab.invalid/v1coder, coder-large',
  );

  await page.locator('.set-nav').getByRole('button', { name: 'General' }).click();
  await page.getByLabel('Model', { exact: true }).selectOption('coder-large');
  await page.locator('.set-nav').getByRole('button', { name: 'Models' }).click();
  await card.getByRole('button', { name: 'Remove provider' }).click();
  await expect(card).toHaveCount(0);
  expect(await fixture(page, 'settingsFile')).toMatchObject({ providers: {} });
  expect(await fixture<Record<string, unknown>>(page, 'settingsFile')).not.toHaveProperty('model');
});
