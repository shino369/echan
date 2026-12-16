import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  clipAliases,
  extractViewer,
  importViewer,
  inventoryRig,
} from '../src/tools/import-viewer.js';
import { fakeRuntime } from './fake-runtime.js';
import { fresh } from './support.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.join(HERE, '..', 'src', 'tools', 'cubism', 'runtime');
const WASM = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const RIG = Buffer.concat([Buffer.from('P2LRT'), Buffer.from([0, 0, 0, 2])]);
const PLAYER = 'export class P2LPlayer {\n  static async create() {}\n}\n';

/** A single-file viewer shaped like the live2d-from-image export. */
function viewerHtml({ wasm = WASM, rig = RIG, player = PLAYER, webUi = '{"toggles": []}' } = {}) {
  return [
    '<!doctype html><html><body><canvas id="stage"></canvas>',
    '<script type="module">',
    '// PSD2Live web player',
    player,
    `const WEB_UI = ${webUi};`,
    'const canvas = document.getElementById("stage");',
    'const player = await (async()=>{',
    `  const {instance}=await WebAssembly.instantiate(decode("${wasm.toString('base64')}"),{});`,
    `  const r=await P2LPlayer.fromBytes(canvas,instance.exports,decode("${rig.toString('base64')}"));`,
    '})();',
    '</script></body></html>',
  ].join('\n');
}

describe('extractViewer', () => {
  it('returns only WEB_UI and the rig', () => {
    const parts = extractViewer(viewerHtml({ webUi: '{"title": "E", "toggles": [{"id": "a"}]}' }));
    expect(parts.webUi).toEqual({ title: 'E', toggles: [{ id: 'a' }] });
    expect(parts.rig.equals(RIG)).toBe(true);
    expect(Object.keys(parts).sort()).toEqual(['rig', 'webUi']);
    // The viewer's script and WASM are ignored; invalid ones do not matter.
    const odd = extractViewer(
      viewerHtml({ wasm: Buffer.from('nope'), player: 'export const evil = 1;' })
    );
    expect(odd.rig.equals(RIG)).toBe(true);
  });

  it('refuses a page without the module script', () => {
    expect(() => extractViewer('<html></html>')).toThrow(/module script/);
  });

  it('refuses a module without WEB_UI', () => {
    const html = viewerHtml().replace('const WEB_UI = ', 'const OTHER = ');
    expect(() => extractViewer(html)).toThrow(/WEB_UI/);
  });

  it('refuses WEB_UI that is not JSON', () => {
    expect(() => extractViewer(viewerHtml({ webUi: '{oops}' }))).toThrow(/WEB_UI/);
  });

  it('refuses a missing rig and an unterminated payload', () => {
    expect(() => extractViewer(viewerHtml().replace('fromBytes(', 'other('))).toThrow(/rig/);
    const cut = viewerHtml().replace(`${RIG.toString('base64')}"`, RIG.toString('base64'));
    expect(() => extractViewer(cut)).toThrow(/not terminated/);
  });

  it('checks the rig magic bytes', () => {
    expect(() => extractViewer(viewerHtml({ rig: Buffer.from('nope') }))).toThrow(/P2LRT/);
  });

  it('rejects a pathological rig marker in linear time', () => {
    const html = `<script type="module">\nconst WEB_UI = {};\n${'P2LPlayer.fromBytes('.repeat(20000)}`;
    const started = performance.now();
    expect(() => extractViewer(html)).toThrow(/rig/);
    expect(performance.now() - started).toBeLessThan(1000);
    // Argument spans are bounded so a huge call-looking sequence cannot backtrack.
    const longArg = 'P2LPlayer.fromBytes(' + 'x'.repeat(201) + ',y,decode("';
    expect(() => extractViewer(`<script type="module">\nconst WEB_UI = {};\n${longArg}`)).toThrow(
      /rig/
    );
  });
});

describe('inventoryRig', () => {
  it('lists clips, expressions, hit areas, parameters and the canvas', () => {
    const { exports } = fakeRuntime({
      clips: ['modifier:m29:6d6f74696f6e'],
      expressions: ['smile'],
      hitAreas: ['HitAreaHead'],
      parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
      canvas: [1530, 2720],
    });
    expect(inventoryRig(exports, RIG)).toEqual({
      canvas: { width: 1530, height: 2720 },
      clips: ['modifier:m29:6d6f74696f6e'],
      expressions: ['smile'],
      hitAreas: ['HitAreaHead'],
      parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
    });
  });

  it('reports the runtime error when the rig does not load', () => {
    const { exports } = fakeRuntime({ loadError: 'bad version' });
    expect(() => inventoryRig(exports, RIG)).toThrow('The rig could not be loaded: bad version');
  });
});

describe('clipAliases', () => {
  const clips = ['modifier:m29:6d6f74696f6e', 'modifier:m31:6d6f74696f6e'];

  it('maps model3 motion groups to runtime clip ids by the hex file suffix', () => {
    const model3 = {
      FileReferences: {
        Motions: {
          Idle: [{ File: 'layout.modifier_6d3239.motion3.json' }],
          Nod: [{ File: 'layout.modifier_6d3331.motion3.json' }],
          Gone: [{ File: 'layout.modifier_6d3939.motion3.json' }],
          Odd: [{ File: 'other.motion3.json' }],
        },
      },
    };
    expect(clipAliases(model3, clips)).toEqual({
      Idle: 'modifier:m29:6d6f74696f6e',
      Nod: 'modifier:m31:6d6f74696f6e',
    });
  });

  it('returns no aliases without motion groups and handles prototype-named groups', () => {
    expect(clipAliases({}, clips)).toEqual({});
    const model3 = JSON.parse(
      '{"FileReferences":{"Motions":{"__proto__":[{"File":"layout.modifier_6d3239.motion3.json"}]}}}'
    );
    const aliases = clipAliases(model3, clips);
    expect(Object.hasOwn(aliases, '__proto__')).toBe(true);
    expect(aliases['__proto__']).toBe('modifier:m29:6d6f74696f6e');
  });
});

describe('importViewer', () => {
  const rigInfo = {
    clips: ['modifier:m29:6d6f74696f6e'],
    expressions: ['smile'],
    hitAreas: [],
    parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
  };
  const instantiate = async () => fakeRuntime(rigInfo).exports;

  it('writes the model folder with rig.json and clip aliases', async () => {
    const dir = fresh();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    const model3 = path.join(dir, 'layout.model3.json');
    writeFileSync(
      model3,
      JSON.stringify({
        FileReferences: { Motions: { Idle: [{ File: 'layout.modifier_6d3239.motion3.json' }] } },
      })
    );
    const out = path.join(dir, 'model');
    const result = await importViewer({
      htmlPath: html,
      outDir: out,
      model3Path: model3,
      instantiate,
    });
    expect(result.files).toEqual([
      'p2l.js',
      'p2l_runtime.wasm',
      'rig.p2lrt',
      'web_ui.json',
      'rig.json',
    ]);
    expect(
      readFileSync(path.join(out, 'p2l.js')).equals(readFileSync(path.join(RUNTIME, 'p2l.js')))
    ).toBe(true);
    expect(
      readFileSync(path.join(out, 'p2l_runtime.wasm')).equals(
        readFileSync(path.join(RUNTIME, 'p2l_runtime.wasm'))
      )
    ).toBe(true);
    expect(readFileSync(path.join(out, 'rig.p2lrt')).equals(RIG)).toBe(true);
    const rig = JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8'));
    expect(rig.clipAliases).toEqual({ Idle: 'modifier:m29:6d6f74696f6e' });
    expect(rig.parameters[0].id).toBe('ParamAngleX');
  });

  it('works without model3.json and with Windows CRLF line endings', async () => {
    const dir = fresh();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml().replaceAll('\n', '\r\n'));
    const out = path.join(dir, 'model');
    await importViewer({ htmlPath: html, outDir: out, instantiate });
    expect(JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8')).clipAliases).toEqual({});
  });

  it('validates the rig with the bundled runtime by default', async () => {
    const dir = fresh();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    // The tiny fixture rig is not a complete P2LRT file, so the bundled runtime rejects it.
    await expect(importViewer({ htmlPath: html, outDir: path.join(dir, 'model') })).rejects.toThrow(
      /could not be loaded/
    );
  });

  it('caps the viewer HTML size', async () => {
    const dir = fresh();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    await expect(
      importViewer({
        htmlPath: html,
        outDir: path.join(dir, 'model'),
        maxHtmlBytes: 10,
        instantiate,
      })
    ).rejects.toThrow(/too large[\s\S]*Fix:/);
  });

  it('refuses to overwrite a model folder unless forced', async () => {
    const dir = fresh();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    const out = path.join(dir, 'model');
    mkdirSync(out);
    writeFileSync(path.join(out, 'rig.p2lrt'), 'old');
    await expect(importViewer({ htmlPath: html, outDir: out, instantiate })).rejects.toThrow(
      /--force/
    );
    await importViewer({ htmlPath: html, outDir: out, instantiate, force: true });
    expect(readFileSync(path.join(out, 'rig.p2lrt')).equals(RIG)).toBe(true);
  });
});
