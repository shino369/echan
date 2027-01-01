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

for (const hasNod of [false, true]) {
  test(`speech interrupts in-place gestures ${hasNod ? 'with' : 'without'} a nod clip`, async ({
    page,
  }) => {
    /** @type {any[]} */
    const calls = [];
    await page.route(root + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (['/assets/index.html', '/assets/stage.js', '/assets/stage.css'].includes(path))
        return route.fulfill({ path: assets + path.slice('/assets'.length) });
      if (path === '/assets/src/shared/lipsync.js')
        return route.fulfill({ path: 'src/shared/lipsync.js' });
      const scripts = new Map([
        [
          '/assets/src/renderer/avatar.js',
          `export function createAvatar() {
        const cues = {idle:{},smile:{},nod:${hasNod ? "{clip:'Nod'}" : '{}'}};
        return {mixer:{set:{tags:{},cues}},run(cmd){
          if(cmd.look || cmd.tracks) throw Error('unexpected movement');
          console.log(JSON.stringify(cmd))
        }};
      }`,
        ],
        [
          '/assets/player/p2l.js',
          `export const P2LPlayer={create:async canvas=>({
        canvas,view:{},parameters:[],width:100,height:200,
        stop(){},dispose(){},gl:{isContextLost:()=>false},update(){},draw(){}
      })}`,
        ],
      ]);
      const body = scripts.get(path);
      return body
        ? route.fulfill({ contentType: 'text/javascript', body })
        : route.fulfill({ json: {} });
    });
    page.on('console', (msg) => {
      if (msg.type() === 'log') calls.push(JSON.parse(msg.text()));
    });
    await page.goto(root + '/assets/index.html');
    await expect(page.locator('html')).toHaveAttribute('data-status', 'ready');
    // Exercise both modern WebView and the compatibility decoder with a full PCM window.
    await page.evaluate((legacy) => {
      if (legacy) Object.defineProperty(Uint8Array, 'fromBase64', { value: undefined });
      else if ('fromBase64' in Uint8Array)
        window.atob = () => {
          throw new Error('Expected native PCM decoding');
        };
    }, hasNod);
    const pcm = Buffer.alloc(4096);
    for (let i = 0; i < pcm.length / 2; i++) {
      pcm.writeInt16LE(Math.round(10000 * Math.sin((2 * Math.PI * i) / 100)), 2 * i);
    }
    const open = await page.evaluate((samples) => {
      const frame = Reflect.get(window, 'echanFrame');
      frame(null, 0, null, 'nod');
      frame(samples, 24000, 'smile', null);
      return Number(document.documentElement.dataset.open);
    }, pcm.toString('base64'));
    expect(open).toBeGreaterThan(0);
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'idle');
    await expect(page.locator('html')).toHaveAttribute('data-cue', 'smile');
    expect(calls.filter((c) => c.op === 'clip')).toEqual(hasNod ? [{ op: 'clip', id: null }] : []);
    expect(calls.map((c) => c.cue).filter(Boolean)).toEqual(['nod', 'idle', 'smile']);
    expect(calls.at(-1)).toEqual({ cue: 'smile' });
  });
}
