// Turns a single-file live2d-from-image viewer (such as Echan.html) into a model folder the app
// loads: the PSD2Live web player (p2l.js), its WebAssembly runtime, the rig, WEB_UI, and rig.json
// (an inventory of clips, expressions, hit areas, and parameter ranges).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MODULE_TAG = '<script type="module">';
const WEB_UI_MARK = /\r?\nconst WEB_UI = /;
const WASM_MARK = 'WebAssembly.instantiate(decode("';
const RIG_MARK = /P2LPlayer\.fromBytes\([^,]+,[^,]+,decode\("/;

/**
 * @typedef {{ id: string, min: number, max: number, default: number }} ParameterRange
 * @typedef {{
 *   canvas: { width: number, height: number },
 *   clips: string[], expressions: string[], hitAreas: string[], parameters: ParameterRange[]
 * }} RigInventory
 */

/**
 * The base64 payload of `decode("…")` starting at [start].
 * @param {string} html
 * @param {number} start
 */
function payloadAt(html, start) {
  const end = html.indexOf('"', start);
  return Buffer.from(html.slice(start, end), 'base64');
}

/**
 * Splits a single-file viewer into its parts. Throws with the missing piece named.
 * @param {string} html
 * @returns {{ p2lSource: string, webUi: any, wasm: Buffer, rig: Buffer }}
 */
export function extractViewer(html) {
  const moduleStart = html.indexOf(MODULE_TAG);
  if (moduleStart < 0) throw new Error('No module script: is this a live2d-from-image viewer?');
  const bodyStart = moduleStart + MODULE_TAG.length;
  const webUiMatch = WEB_UI_MARK.exec(html.slice(bodyStart));
  if (!webUiMatch) throw new Error('No WEB_UI in the viewer module');
  const webUiAt = bodyStart + webUiMatch.index;
  const p2lSource = html.slice(bodyStart, webUiAt).replace(/^\r?\n/, '') + '\n';
  if (!p2lSource.includes('export class P2LPlayer')) {
    throw new Error('No P2LPlayer class before WEB_UI');
  }
  const jsonStart = webUiAt + webUiMatch[0].length;
  const endMatch = /;\r?\n/.exec(html.slice(jsonStart));
  if (!endMatch) throw new Error('WEB_UI is not JSON');
  const jsonEnd = jsonStart + endMatch.index;
  let webUi;
  try {
    webUi = JSON.parse(html.slice(jsonStart, jsonEnd));
  } catch {
    throw new Error('WEB_UI is not JSON');
  }

  const wasmAt = html.indexOf(WASM_MARK, jsonEnd);
  if (wasmAt < 0) throw new Error('No embedded runtime (WebAssembly.instantiate(decode(…)))');
  const wasm = payloadAt(html, wasmAt + WASM_MARK.length);
  const rigMatch = RIG_MARK.exec(html.slice(wasmAt, wasmAt + 2_000_000));
  if (!rigMatch) throw new Error('No embedded rig (P2LPlayer.fromBytes(…, decode(…)))');
  const rig = payloadAt(html, wasmAt + rigMatch.index + rigMatch[0].length);

  if (!wasm.subarray(0, 4).equals(Buffer.from([0, 0x61, 0x73, 0x6d]))) {
    throw new Error('The runtime is not WebAssembly');
  }
  if (rig.subarray(0, 5).toString('latin1') !== 'P2LRT') throw new Error('The rig is not P2LRT');
  return { p2lSource, webUi, wasm, rig };
}

/**
 * Loads [rigBytes] in instantiated PSD2Live runtime [rt] and lists what it offers.
 * @param {any} rt WebAssembly exports of p2l_runtime.wasm
 * @param {Uint8Array} rigBytes
 * @returns {RigInventory}
 */
export function inventoryRig(rt, rigBytes) {
  const at = rt.p2l_alloc(rigBytes.length);
  new Uint8Array(rt.memory.buffer, at, rigBytes.length).set(rigBytes);
  const err = rt.p2l_alloc(512);
  const rig = rt.p2l_rig_load(at, rigBytes.length, err, 512);
  rt.p2l_dealloc(at, rigBytes.length);
  /** @param {number} pointer */
  const str = (pointer) => {
    const view = new Uint8Array(rt.memory.buffer, pointer);
    const end = view.indexOf(0);
    if (end < 0 || end > 4096) throw new Error('unterminated or oversized string in rig WASM');
    return new TextDecoder().decode(view.subarray(0, end));
  };
  if (!rig) {
    const message = str(err);
    rt.p2l_dealloc(err, 512);
    throw new Error('The rig could not be loaded: ' + message);
  }
  rt.p2l_dealloc(err, 512);
  /** @param {string} kind */
  const list = (kind) =>
    Array.from({ length: rt[`p2l_${kind}_count`](rig) }, (_, i) =>
      str(rt[`p2l_${kind}_id`](rig, i))
    );
  const out = rt.p2l_alloc(12);
  const round = (/** @type {number} */ x) => Math.round(x * 1000) / 1000;
  const parameters = list('parameter').map((id, i) => {
    rt.p2l_parameter_range(rig, i, out, out + 4, out + 8);
    const [min, max, def] = new Float32Array(rt.memory.buffer, out, 3);
    return { id, min: round(min), max: round(max), default: round(def) };
  });
  rt.p2l_canvas(rig, out, out + 4);
  const [width, height] = new Float32Array(rt.memory.buffer, out, 2);
  rt.p2l_dealloc(out, 12);
  const inventory = {
    canvas: { width, height },
    clips: list('clip'),
    expressions: list('expression'),
    hitAreas: list('hit_area'),
    parameters,
  };
  rt.p2l_rig_free(rig);
  return inventory;
}

/**
 * Names for runtime clip ids from model3.json motion groups. PSD2Live names a clip
 * `modifier:<key>:…` and its motion file `….modifier_<hex of key>.motion3.json`.
 * @param {any} model3
 * @param {string[]} clipIds
 * @returns {Record<string, string>}
 */
export function clipAliases(model3, clipIds) {
  /** @type {Record<string, string>} */
  const aliases = {};
  const groups = model3?.FileReferences?.Motions ?? {};
  for (const [name, entries] of Object.entries(groups)) {
    const file = /** @type {{ File?: string }[]} */ (entries)[0]?.File ?? '';
    const hex = /modifier_([0-9a-f]+)\.motion3\.json$/.exec(file)?.[1];
    if (!hex) continue;
    const key = Buffer.from(hex, 'hex').toString('latin1');
    const id = clipIds.find((c) => c.startsWith(`modifier:${key}:`));
    if (id) aliases[name] = id;
  }
  return aliases;
}

/**
 * Writes the model folder for viewer [htmlPath] into [outDir].
 * @param {{
 *   htmlPath: string, outDir: string, model3Path?: string, force?: boolean,
 *   instantiate?: (wasm: Buffer) => Promise<any>
 * }} options
 */
export async function importViewer({
  htmlPath,
  outDir,
  model3Path,
  force = false,
  instantiate = async (wasm) =>
    (await /** @type {any} */ (globalThis).WebAssembly.instantiate(wasm, {})).instance.exports,
}) {
  if (existsSync(path.join(outDir, 'rig.p2lrt')) && !force) {
    throw new Error(`${outDir} already holds a model; pass --force to replace it`);
  }
  const parts = extractViewer(readFileSync(htmlPath, 'utf8'));
  const inventory = inventoryRig(await instantiate(parts.wasm), parts.rig);
  const model3 = model3Path ? JSON.parse(readFileSync(model3Path, 'utf8')) : {};
  const rigJson = { ...inventory, clipAliases: clipAliases(model3, inventory.clips) };
  mkdirSync(outDir, { recursive: true });
  /** @type {[string, string | Buffer][]} */
  const files = [
    ['p2l.js', parts.p2lSource],
    ['p2l_runtime.wasm', parts.wasm],
    ['rig.p2lrt', parts.rig],
    ['web_ui.json', JSON.stringify(parts.webUi, null, 2) + '\n'],
    ['rig.json', JSON.stringify(rigJson, null, 2) + '\n'],
  ];
  for (const [name, data] of files) writeFileSync(path.join(outDir, name), data);
  return { outDir, files: files.map(([name]) => name), inventory: rigJson };
}
