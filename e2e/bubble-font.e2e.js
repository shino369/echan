import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launch, menuVoiceEnv } from './helpers.js';

test('Mandarin covers both scripts offline and a visible line follows language changes', async () => {
  const env = menuVoiceEnv(test.info().outputPath('home'));
  const select = (/** @type {string} */ language) =>
    writeFileSync(path.join(env.ECHAN_HOME, 'config.json'), JSON.stringify({ tts: { language } }));
  select('zh');
  const { app, page } = await launch(env);
  try {
    const bubble = page.locator('#bubble');
    await expect(bubble).toHaveAttribute('lang', 'zh-TW');
    // Begin loading at language selection, even before the first spoken line.
    await expect
      .poll(() =>
        page.evaluate(
          () => [...document.fonts].find((font) => font.family.includes('LXGW'))?.status
        )
      )
      .toBe('loaded');
    const line =
      '欸，剛剛有顆流星飛過去！我偷偷許了一個願望。明天也能跟你一起看星星嗎？嘿嘿，简体字也没问题哦♡';
    await page.evaluate((text) => /** @type {any} */ (window).__echan.bubble.say(text, 60), line);
    await expect(bubble).toHaveText(line);

    // Check the actual glyphs. A computed family alone also passes with a missing font.
    const session = await page.context().newCDPSession(page);
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '#bubble',
    });
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
    expect(fonts).toEqual([
      expect.objectContaining({ isCustomFont: true, postScriptName: 'LXGWWenKaiTC-Medium' }),
    ]);
    await session.detach();
    const fits = () =>
      bubble.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.top >= 0 &&
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          rect.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth
        );
      });
    expect(await fits()).toBe(true);
    await page.screenshot({ path: test.info().outputPath('mandarin.png'), omitBackground: true });
    // At the default width this wraps onto an extra line when Yusei replaces the system font.
    const wrap = 'Error: retry failed, retry later please.\nRetrying\nOK';
    await page.evaluate((text) => /** @type {any} */ (window).__echan.bubble.say(text, 60), wrap);
    await expect(bubble).toHaveText(wrap);
    for (const language of ['en', 'ja', 'zh']) {
      select(language);
      await expect(bubble).toHaveAttribute('lang', language === 'zh' ? 'zh-TW' : language);
      await expect(bubble).toHaveCSS(
        'font-family',
        language === 'zh' ? /^"LXGW WenKai TC"/ : /^"Yusei Magic"/
      );
      await expect(bubble).toHaveText(wrap);
      await page.evaluate(() => document.fonts.ready.then(() => true));
      expect(await fits()).toBe(true);
    }
  } finally {
    await app.close();
  }
});
