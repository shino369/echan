import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launch } from './helpers.js';

/** @param {import('@playwright/test').ElectronApplication} app */
async function openEditor(app) {
  const next = app.waitForEvent('window');
  await app.evaluate(() => {
    const menu = /** @type {any} */ (globalThis).__echanTray();
    menu.find((/** @type {any} */ item) => item.label === 'Summary settings…').click();
  });
  return await next;
}

test('configures summary models from the shared avatar and tray menu', async () => {
  const { app, home, page } = await launch();
  const file = path.join(home, 'config.json');
  try {
    const editor = await openEditor(app);
    await expect(editor.getByLabel('Codex model')).toHaveAttribute('placeholder', 'gpt-6-luna');
    await expect(editor.getByLabel('DSH model')).toHaveAttribute('placeholder', 'Reply model');
    await expect(editor.getByLabel('Codex destination').locator('[value="dscc"]')).toHaveCount(0);
    await editor.getByLabel('DSH model').fill('luna');
    await editor.getByLabel('Codex destination').selectOption('claude');
    await expect(editor.getByText(/another service/)).toBeVisible();
    await editor.getByLabel('Codex model').fill('--invalid');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor.getByLabel('Codex model')).toBeFocused();
    await editor.getByLabel('Codex model').fill('sonnet[1m]');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => editor.isClosed()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken.byHarness).toEqual({
      dsh: 'luna',
      codex: { harness: 'claude', model: 'sonnet[1m]' },
    });
    const reopened = await openEditor(app);
    await expect(reopened.getByLabel('DSH model')).toHaveValue('luna');
    await reopened.getByRole('button', { name: 'Reset DSH' }).click();
    await expect(reopened.getByLabel('DSH model')).toHaveValue('');
    await reopened.keyboard.down('Escape');
    await expect.poll(() => reopened.isClosed()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken.byHarness.dsh).toBe('luna');
    expect(page.isClosed()).toBe(false);
  } finally {
    await app.close();
  }
});

test('keeps saved overrides when switching writers and rejects stale edits', async () => {
  const { app, home, page } = await launch();
  const file = path.join(home, 'config.json');
  const byHarness = { dsh: 'luna', claude: { harness: 'dsh', profile: 'web' } };
  writeFileSync(file, JSON.stringify({ tts: { spoken: { byHarness } } }));
  try {
    expect(await page.evaluate(() => 'summarySettings' in window)).toBe(false);
    const editor = await openEditor(app);
    await expect(editor.getByLabel('Claude Code profile')).toHaveValue('web');
    await editor.getByLabel('Summary mode').selectOption('local');
    await expect(editor.getByLabel('DSH model')).toBeDisabled();
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => editor.isClosed()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken).toEqual({
      byHarness,
      writer: 'local',
    });
    const reopened = await openEditor(app);
    await reopened.getByLabel('Summary mode').selectOption('agent');
    await reopened.getByLabel('Claude Code profile').fill('../profile');
    await reopened.getByRole('button', { name: 'Save' }).click();
    await expect(reopened.getByLabel('Claude Code profile')).toBeFocused();
    await reopened.getByLabel('Claude Code profile').fill('local Qwen');
    const external = JSON.stringify({ tts: { spoken: { writer: 'agy' } } });
    writeFileSync(file, external);
    await reopened.getByRole('button', { name: 'Save' }).click();
    await expect(reopened.getByRole('alert')).toContainText('changed elsewhere');
    expect(readFileSync(file, 'utf8')).toBe(external);
  } finally {
    await app.close();
  }
});

test('warns when leaving local or custom processing and explains DSH session inheritance', async () => {
  const { app, home } = await launch();
  const file = path.join(home, 'config.json');
  try {
    writeFileSync(file, JSON.stringify({ tts: { spoken: { writer: 'local' } } }));
    const editor = await openEditor(app);
    await editor.getByLabel('Summary mode').selectOption('agent');
    await expect(editor.getByRole('status')).toContainText('another service');
    await editor.getByLabel('DSH profile').fill('web');
    await expect(editor.getByLabel('DSH model')).toHaveAttribute(
      'placeholder',
      'Reply or profile default'
    );
    await editor.close();
    writeFileSync(file, JSON.stringify({ tts: { style: { command: ['custom'] } } }));
    const custom = await openEditor(app);
    await expect(custom.getByLabel('Codex model')).toHaveAttribute('placeholder', 'Custom command');
    await custom.getByLabel('Codex model').fill('luna');
    await expect(custom.getByRole('status')).toContainText('another service');
  } finally {
    await app.close();
  }
});

test('does not rewrite an untouched route with a dormant profile', async () => {
  const { app, home } = await launch();
  const file = path.join(home, 'config.json');
  const codex = { profile: 'web', extra: true };
  try {
    writeFileSync(
      file,
      JSON.stringify({ tts: { style: { command: ['custom'] }, spoken: { byHarness: { codex } } } })
    );
    const editor = await openEditor(app);
    const save = editor.getByRole('button', { name: 'Save' });
    await expect(editor.getByLabel('Codex model')).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(editor.getByLabel('Codex model')).toHaveAttribute('placeholder', 'gpt-6-luna');
    await editor.getByLabel('Claude Code model').fill('sonnet');
    await save.click();
    await expect.poll(() => editor.isClosed()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken.byHarness).toEqual({
      claude: 'sonnet',
      codex,
    });
  } finally {
    await app.close();
  }
});

test('keeps the replacement editor when reopening during the closed event', async () => {
  const { app } = await launch();
  try {
    const first = await openEditor(app);
    await expect(first.getByLabel('Summary mode')).toBeVisible();
    const result = await app.evaluate(async ({ BrowserWindow }) => {
      const editor = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Summary settings');
      if (!editor) throw new Error('Missing summary window');
      const open = () =>
        /** @type {any} */ (globalThis)
          .__echanTray()
          .find((/** @type {any} */ item) => item.label === 'Summary settings…')
          .click();
      // Re-enter the menu before the original closed listener clears its reference.
      let error = '';
      editor.prependOnceListener('closed', () => {
        try {
          open();
        } catch (err) {
          error = String(err);
        }
      });
      const closed = new Promise((resolve) => editor.once('closed', () => resolve(undefined)));
      editor.destroy();
      await closed;
      open();
      return { error, windows: BrowserWindow.getAllWindows().length };
    });
    expect(result).toEqual({ error: '', windows: 2 });
  } finally {
    await app.close();
  }
});

test('reveals the settings window again after it was hidden', async () => {
  const { app } = await launch();
  try {
    const editor = await openEditor(app);
    await expect(editor.getByLabel('Summary mode')).toBeVisible();
    const summaryVisible = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.getTitle() === 'Summary settings')
          ?.isVisible()
      );
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Summary settings');
      if (!win) throw new Error('Missing summary window');
      win.hide();
    });
    await expect.poll(summaryVisible).toBe(false);
    await app.evaluate(() => {
      /** @type {any} */ (globalThis)
        .__echanTray()
        .find((/** @type {any} */ item) => item.label === 'Summary settings…')
        .click();
    });
    await expect.poll(summaryVisible).toBe(true);
  } finally {
    await app.close();
  }
});
