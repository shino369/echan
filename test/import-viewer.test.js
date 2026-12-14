import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clipAliases,
  extractViewer,
  importViewer,
  inventoryRig,
} from '../src/tools/import-viewer.js';
import { fakeRuntime } from './fake-runtime.js';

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

const tempDir = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-import-')));

describe('extractViewer', () => {
  it('returns the player source, WEB_UI, runtime and rig', () => {
    const parts = extractViewer(viewerHtml({ webUi: '{"title": "E", "toggles": [{"id": "a"}]}' }));
    expect(parts.p2lSource).toContain('export class P2LPlayer');
    expect(parts.p2lSource).not.toContain('WEB_UI');
    expect(parts.webUi).toEqual({ title: 'E', toggles: [{ id: 'a' }] });
    expect(parts.wasm.equals(WASM)).toBe(true);
    expect(parts.rig.equals(RIG)).toBe(true);
  });

  it('refuses a page without the module script', () => {
    expect(() => extractViewer('<html></html>')).toThrow(/module script/);
  });

  it('refuses a module without the P2LPlayer class', () => {
    expect(() => extractViewer(viewerHtml({ player: 'export const x = 1;' }))).toThrow(/P2LPlayer/);
  });

  it('refuses a module without WEB_UI', () => {
    const html = viewerHtml().replace('const WEB_UI = ', 'const OTHER = ');
    expect(() => extractViewer(html)).toThrow(/WEB_UI/);
  });

  it('refuses WEB_UI that is not JSON', () => {
    expect(() => extractViewer(viewerHtml({ webUi: '{oops}' }))).toThrow(/WEB_UI/);
  });

  it('refuses a missing runtime or rig', () => {
    expect(() =>
      extractViewer(viewerHtml().replace('WebAssembly.instantiate(decode', 'x('))
    ).toThrow(/runtime/);
    expect(() => extractViewer(viewerHtml().replace('fromBytes(', 'other('))).toThrow(/rig/);
  });

  it('checks the magic bytes', () => {
    expect(() => extractViewer(viewerHtml({ wasm: Buffer.from('nope') }))).toThrow(/WebAssembly/);
    expect(() => extractViewer(viewerHtml({ rig: Buffer.from('nope') }))).toThrow(/P2LRT/);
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

  it('returns no aliases without motion groups', () => {
    expect(clipAliases({}, clips)).toEqual({});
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
    const dir = tempDir();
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
    expect(readFileSync(path.join(out, 'p2l.js'), 'utf8')).toContain('P2LPlayer');
    expect(readFileSync(path.join(out, 'rig.p2lrt')).equals(RIG)).toBe(true);
    const rig = JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8'));
    expect(rig.clipAliases).toEqual({ Idle: 'modifier:m29:6d6f74696f6e' });
    expect(rig.parameters[0].id).toBe('ParamAngleX');
  });

  it('works without model3.json', async () => {
    const dir = tempDir();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    const out = path.join(dir, 'model');
    await importViewer({ htmlPath: html, outDir: out, instantiate });
    expect(JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8')).clipAliases).toEqual({});
  });

  it('instantiates the embedded runtime by default', async () => {
    const dir = tempDir();
    const html = path.join(dir, 'Echan.html');
    writeFileSync(html, viewerHtml());
    // The fixture runtime is an empty but valid module, so loading the rig finds no exports.
    await expect(importViewer({ htmlPath: html, outDir: path.join(dir, 'model') })).rejects.toThrow(
      TypeError
    );
  });

  it('refuses to overwrite a model folder unless forced', async () => {
    const dir = tempDir();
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
