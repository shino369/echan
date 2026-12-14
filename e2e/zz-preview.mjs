import { launch } from './helpers.js';
import { request } from '../src/shared/client.js';
import { socketPath } from '../src/shared/paths.js';
const out = process.argv[2];
const { app, page, home } = await launch();
const sock = socketPath({ env: { ECHAN_HOME: home } });
const send = async (json) => {
  const res = await request({ socketPath: sock, method: 'POST', path: '/v1/command', json });
  if (res.status !== 200) console.error(JSON.stringify(json), res.status, JSON.stringify(res.json));
};
await send({ op: 'ui', mute: true });
await send({ op: 'behaviors', blink: false, idle: false });
await send({ state: { arms: 'up' } });
await send({ op: 'expression', id: 'smug' });
const variants = [
  { ParamAngleZ: 8, ParamBodyAngleZ: 4, ParamAngleX: -6 },
  { ParamAngleZ: 12, ParamBodyAngleZ: 6, ParamAngleX: -8, ParamAngleY: 3 },
  { ParamAngleZ: -10, ParamBodyAngleZ: -5, ParamAngleX: 6 },
];
await page.evaluate(() => (document.body.style.background = 'linear-gradient(160deg,#ffe3ef,#ffc6dd 55%,#e9d4ff)'));
for (const [i, tilt] of variants.entries()) {
  await send({ op: 'params', values: { ...tilt, ParamEyeLOpen: 0, ParamEyeLSmile: 1 }, fade: 0.3 });
  await send({ text: 'おじさん、テスト全部通ったよ♡\nえらいでしょ？', for: 20 });
  await page.waitForFunction(() => document.getElementById('bubble')?.textContent?.endsWith('？'));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: out.replace('.png', `-${i}.png`) });
}
await app.close();
