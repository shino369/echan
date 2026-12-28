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

for (const minimal of [false, true]) {
  test(`speech interrupts local gestures and steps with ${minimal ? 'minimal' : 'directional'} looks`, async ({
    page,
  }) => {
    /** @type {any[]} */
    const calls = [];
    await page.route(root + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (['/assets/index.html', '/assets/stage.js', '/assets/stage.css'].includes(path))
        return route.fulfill({ path: assets + path.slice('/assets'.length) });
      if (path === '/model/rig.json') {
        return route.fulfill({ json: { parameters: [{ id: 'ParamKnee' }, { id: 'ParamTailX' }] } });
      }
      const scripts = new Map([
        [
          '/assets/src/renderer/avatar.js',
          `export function createAvatar() {
        const looks=${minimal ? '{}' : '{left:[],right:[],user:[]}'};
        return {mixer:{baseLook:'cursor',set:{looks,tags:{},cues:{idle:{},smile:{},nod:{clip:'Nod'}}}},run(cmd){
          if(cmd.tracks?.ParamHandSwayL || cmd.params?.includes('ParamHandSwayL')) throw Error('joint missing from metadata');
          if(cmd.look && cmd.look!=='cursor' && !Object.hasOwn(looks,cmd.look)) throw Error('unsupported gaze');
          console.log(JSON.stringify(cmd))
        }};
      }`,
        ],
        [
          '/assets/src/shared/lipsync.js',
          'export class LipSync {} export function pcm16ToFloat() {}',
        ],
        [
          '/assets/player/p2l.js',
          `export const P2LPlayer={create:async canvas=>({
        canvas,view:{},parameters:['ParamKnee','ParamTailX','ParamHandSwayL'],width:100,height:200,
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
    await page.evaluate(() => {
      const frame = Reflect.get(window, 'echanFrame');
      frame(null, 0, null, 'nod');
      frame(null, 24000, 'smile', null);
      frame(null, 0, null);
      frame(null, 0, null, 'walk-left');
      frame(null, 0, null, 'walk-left');
      frame(null, 24000, 'smile', null);
    });
    await expect(page.locator('html')).toHaveAttribute('data-cue', 'smile');
    expect(calls.filter((c) => c.op === 'timeline')).toHaveLength(1);
    expect(calls.some((c) => c.look === 'left')).toBe(!minimal);
    const firstVoice = calls.findIndex((c) => c.cue === 'smile');
    expect(calls.slice(0, firstVoice)).toContainEqual({ op: 'clip', id: null });
    expect(Object.keys(calls.find((c) => c.op === 'timeline').tracks)).toEqual([
      'ParamKnee',
      'ParamTailX',
    ]);
    expect(calls.find((c) => c.op === 'release').params).toEqual(['ParamKnee', 'ParamTailX']);
    expect(calls.at(-1)).toEqual({ cue: 'smile' });
  });
}
