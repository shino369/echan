import { expect, test } from '@playwright/test';
import { startCompanionBridge } from '../companion/bridge/bridge.js';
import { runCompanion } from '../cli/companion.js';
import { request } from '../src/shared/client.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
  ensureAuthToken,
} from '../src/shared/paths.js';
import { captureIo, fresh } from '../test/support.js';

test('Companion binds each confirmed reply to its original target across notifications and revocation', async ({
  page,
}) => {
  const dir = fresh('e2e-replies-');
  const env = { ...process.env, ECHAN_HOME: dir };
  const token = ensureAuthToken(dir);
  const socketPath = companionSocketPath({ env, token });
  const key = 'codex:01234567-1234-1234-1234-abcdefabcdef';
  const view = { turnId: 'internal-turn', mode: 'start' };
  /** @type {string[]} */ const inputs = [];
  const bridge = await startCompanionBridge({
    policyFile: companionPath({ env }),
    devicesFile: companionDevicesPath({ env }),
    ipcSocketPath: socketPath,
    ipcToken: token,
    secureCookie: false,
    log: () => {},
    verifyDaemon: async (id) => id === 'test-daemon',
    openDesktop: async () => ({
      inspect: async () => ({ turnId: view.turnId, mode: 'queue' }),
      close: () => {},
      async send(target, text, allowed) {
        if (!(await allowed()) || target.mode !== 'queue' || target.turnId !== view.turnId)
          return 'rejected';
        inputs.push(text);
        return 'accepted';
      },
    }),
    openCodex: async () => ({
      inspect: async () => ({ ...view }),
      close: () => {},
      async send(target, text, allowed) {
        if (!(await allowed()) || target.turnId !== view.turnId) return 'rejected';
        if (text === 'unknown') return 'unknown';
        inputs.push(text);
        return 'accepted';
      },
    }),
  });
  const post = async (/** @type {string} */ route, /** @type {Record<string,unknown>} */ json) => {
    const response = await request({
      socketPath,
      token,
      path: '/v1/' + route,
      method: 'POST',
      json,
    });
    expect(response.status).toBe(200);
  };
  const io = captureIo();
  const command = (/** @type {string[]} */ args) => runCompanion(args, { ...io.deps, env });
  const first = {
    sessionId: 's1',
    sessionKey: key,
    label: 'kyoten · codex',
    harness: 'codex',
    kind: 'stop',
    at: Date.now(),
    codexTurn: view.turnId,
    daemonId: 'test-daemon',
  };
  const caption = () =>
    post('caption', { sessionId: 's1', sessionKey: key, lines: [{ text: '確認が終わったよ。' }] });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const init = bridge.startPairing({ hostLabel: 'PC' });
    await page.clock.install();
    await page.addInitScript(() => {
      const Original = window.WebSocket;
      let dropped = false;
      let injected = false;
      window.WebSocket = class extends Original {
        /** @param {string|URL} url @param {string|string[]} [protocols] */
        constructor(url, protocols) {
          super(url, protocols);
          this.addEventListener('message', (event) => {
            if (
              !dropped &&
              typeof event.data === 'string' &&
              JSON.parse(event.data).type === 'reply.ready'
            ) {
              dropped = true;
              event.stopImmediatePropagation();
            } else if (typeof event.data === 'string') {
              const packet = JSON.parse(event.data);
              if (packet.type === 'reply.ready' && packet.mode === 'queue' && !injected) {
                injected = true;
                // Earlier preparation for the same grant arrives before the current one.
                this.dispatchEvent(
                  new MessageEvent('message', {
                    data: JSON.stringify({
                      ...packet,
                      prepareId: 'f'.repeat(32),
                      requestId: 'a'.repeat(32),
                    }),
                  })
                );
                queueMicrotask(() =>
                  this.dispatchEvent(
                    new MessageEvent('message', {
                      data: JSON.stringify({ ...packet, mode: 'start' }),
                    })
                  )
                );
              }
            }
          });
        }
      };
    });
    await page.goto(bridge.url + '/#pair=' + init.code);
    await page.locator('#pair-submit').click();
    await expect(page.locator('#confirm-code')).toHaveText(init.confirmCode);
    expect(await command(['approve'])).toBe(0);
    await expect(page.locator('#companion')).toBeVisible();
    await expect(page.locator('#conn-dot')).toHaveAttribute('data-state', 'online');
    const deviceId = bridge.listDevices()[0].id;
    const allow = () => command(['replies', 'allow', deviceId, key]);
    const reply = page.locator('#reply-btn');
    const sheet = page.getByRole('dialog');
    const input = page.locator('#reply-text');
    const send = page.locator('#reply-send');
    const note = page.locator('#reply-note');
    expect(await command(['share', key, 'agy:other'])).toBe(0);
    expect(await command(['select', 'all'])).toBe(0);
    await post('state', first);
    await caption();
    await expect(page.locator('#caption')).toHaveText('確認が終わったよ。');
    await expect(reply).toBeHidden();
    expect(await allow()).toBe(0);
    await expect(reply).toBeInViewport();
    await reply.click();
    await expect(sheet).toBeVisible();
    await expect(send).toBeDisabled();
    await input.fill('invalid\u000btext');
    await expect(send).toBeDisabled();
    await input.fill('続けて');
    await page.clock.fastForward(16000);
    await expect(page.locator('#reply-refresh')).toBeVisible();
    await expect(input).toHaveValue('続けて');
    await page.locator('#reply-refresh').click();
    await expect(send).toBeEnabled();
    await page.clock.fastForward(91000);
    await expect(send).toBeDisabled();
    await expect(input).toHaveValue('続けて');
    await page.locator('#reply-refresh').click();
    await expect(send).toBeEnabled();
    await post('state', {
      ...first,
      sessionId: 's2',
      label: 'Other',
      sessionKey: 'agy:other',
      harness: 'agy',
    });
    await post('caption', {
      sessionId: 's2',
      sessionKey: 'agy:other',
      lines: [{ text: '別の作業' }],
    });
    await expect(page.locator('#caption')).toHaveText('別の作業');
    await expect(page.locator('#reply-target')).toContainText(first.label);
    await expect(reply).toBeHidden();
    await send.click();
    await expect(note).toContainText('受け付け');
    expect(inputs).toEqual(['続けて']);
    await page.locator('#reply-close').click();
    await page.locator('#inbox-btn').click();
    const row = page.locator('#inbox-list li').filter({ hasText: '確認が終わったよ。' });
    await expect(page.locator('#inbox-list').getByRole('button', { name: '返信' })).toHaveCount(1);
    view.mode = 'steer';
    await row.getByRole('button', { name: '返信' }).click();
    await expect(send).toContainText('追加');
    await input.fill('外部へは送らないで');
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(send).toBeInViewport();
    view.turnId = 'other-turn';
    await send.click();
    await expect(note).toContainText('送信できません');
    await expect(input).toHaveValue('外部へは送らないで');
    expect(inputs).toHaveLength(1);
    await post('state', { ...first, codexTurn: view.turnId });
    await page.locator('#reply-refresh').click();
    await expect(send).toBeEnabled();
    expect(await command(['replies', 'off'])).toBe(0);
    await expect(send).toBeDisabled();
    await expect(note).toContainText('許可');
    await expect(page.locator('#reply-target')).toHaveText('');
    await expect(page.locator('#reply-text')).toHaveValue('');
    await page.locator('#reply-close').click();
    await page.locator('#drawer-close').click();
    await caption();
    await expect(page.locator('#caption')).toHaveText('確認が終わったよ。');
    await post('state', { ...first, kind: 'post_tool', codexTurn: view.turnId });
    expect(await command(['replies', 'allow-desktop', deviceId, key])).toBe(1);
    await post('state', { ...first, codexTurn: view.turnId });
    expect(await command(['replies', 'allow-desktop', deviceId, key])).toBe(0);
    await reply.click();
    await expect(send).toHaveText('順番待ちで送信');
    await expect(note).toContainText('後から届く');
    await input.fill('Desktop 専用');
    await expect(send).toBeInViewport();
    await send.click();
    await expect(note).toContainText('受け付け');
    expect(inputs).toEqual(['続けて', 'Desktop 専用']);
    await page.locator('#reply-close').click();
    expect(await command(['replies', 'off'])).toBe(0);
    // A restarted daemon may assign the same display ID to another conversation.
    const replacement = 'codex:01234567-1234-1234-1234-000000000002';
    expect(await command(['share', key, replacement])).toBe(0);
    await post('state', {
      ...first,
      sessionKey: replacement,
      label: 'Another',
      codexTurn: view.turnId,
    });
    expect(await command(['replies', 'allow', deviceId, replacement])).toBe(0);
    await expect(page.locator('#session-info')).toContainText('Another');
    await expect(reply).toBeHidden();
    await page.locator('#inbox-btn').click();
    await expect(page.locator('#session-list').getByText('Another')).toBeVisible();
    await page.locator('#session-list').getByRole('button', { name: '返信' }).click();
    await expect(page.locator('#reply-target')).toContainText('Another');
    await input.fill('unknown');
    await send.click();
    await expect(note).toContainText('不明');
    expect(await command(['replies', 'off'])).toBe(0);
    await expect(input).toHaveValue('');
    await expect(page.locator('#reply-refresh')).toHaveText('結果を確認');
    await expect(page.locator('#reply-refresh')).toBeVisible();
    await page.locator('#reply-refresh').click();
    await expect(note).toContainText('不明');
    bridge.revokeDevice(deviceId);
    await expect(sheet).toBeHidden();
    await expect(page.locator('#pairing')).toBeVisible();
    expect(inputs).toEqual(['続けて', 'Desktop 専用']);
  } finally {
    await page.close();
    await bridge.close();
  }
});
