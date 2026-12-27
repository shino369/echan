import { test, expect } from '@playwright/test';

const root = 'https://appassets.androidplatform.net';
const assets = 'companion/android/src/main/assets';

// Drive the real Android stage with a deterministic draw failure and no personal model.
for (const fail of ['update', 'draw', 'texture load']) {
  test(`Android stage waits for a frame and reports a failing ${fail}`, async ({ page }) => {
    await page.route(root + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (['/assets/index.html', '/assets/stage.js', '/assets/stage.css'].includes(path)) {
        return route.fulfill({ path: assets + path.slice('/assets'.length) });
      }
      const modules = new Map([
        [
          '/assets/src/renderer/avatar.js',
          'export function createAvatar() { document.body.dataset.model = "loaded"; return {} }',
        ],
        [
          '/assets/src/shared/lipsync.js',
          'export class LipSync {} export function pcm16ToFloat() {}',
        ],
        [
          '/assets/player/p2l.js',
          `let attempts = 0;
          export const P2LPlayer = {
            create: async canvas => {
              const lost = '${fail}' === 'texture load' && ++attempts === 1;
              if (lost) canvas.dispatchEvent(new Event('webglcontextlost'));
              return {
                canvas, view: {}, width: 100, height: 200, stop() {}, dispose() {},
                gl: { isContextLost: () => lost },
                update() { check('update') }, draw() { check('draw') }
              }
            }
          }
          function check(step) {
            if (step === '${fail}' && document.body.dataset.fail) throw Error('Lost renderer')
          }`,
        ],
      ]);
      const body = modules.get(path);
      if (body) return route.fulfill({ contentType: 'text/javascript', body });
      return route.fulfill({ json: {} });
    });
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    await page.goto(root + '/assets/index.html');
    await expect(page.locator('body')).toHaveAttribute('data-model', 'loaded');
    const status = () => page.locator('html').getAttribute('data-status');
    expect(await status()).toBe('loading');
    await page.clock.runFor(50);
    expect(await status()).toBe('ready');
    if (fail === 'texture load') {
      expect(await page.locator('html').getAttribute('data-recovered')).toBe('true');
      return;
    }
    await page.evaluate(() => (document.body.dataset.fail = 'yes'));
    await page.clock.runFor(50);
    expect(await status()).toBe('error');
  });
}
