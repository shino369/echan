// Imports a standard Live2D Cubism model folder (model3.json + .moc3 + companions) into a model
// folder echan can play: converts the package to P2LRT with the bundled MIT PSD2Live runtime, then
// writes the runtime, the rig, rig.json and a minimal web_ui.json.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishModelDir } from './import-files.js';
import { inventoryRig } from './import-viewer.js';
import { convertModel } from './cubism/convert.js';

const RUNTIME_DIR = fileURLToPath(new URL('./cubism/runtime/', import.meta.url));

/**
 * Finds the model folder and model3.json name for an import path (a folder or a model3.json file).
 * @param {string} modelPath
 * @returns {{ modelDir: string, model3Name: string }}
 */
export function locateModel3(modelPath) {
  if (!existsSync(modelPath)) {
    throw new Error(`${modelPath} not found\nFix: pass a Cubism model folder or its .model3.json`);
  }
  const st = statSync(modelPath);
  if (st.isFile()) {
    return {
      modelDir: path.dirname(path.resolve(modelPath)),
      model3Name: path.basename(modelPath),
    };
  }
  /** @param {string} file */
  const isFile = (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const hits = readdirSync(modelPath).filter(
    (f) => f.toLowerCase().endsWith('.model3.json') && isFile(path.join(modelPath, f))
  );
  if (hits.length === 0) {
    throw new Error(
      `no *.model3.json in ${modelPath}\nFix: pass the Cubism model's .model3.json file`
    );
  }
  if (hits.length > 1) {
    throw new Error(
      `several model3.json files in ${modelPath}: ${hits.join(', ')}\nFix: pass the one to import`
    );
  }
  return { modelDir: path.resolve(modelPath), model3Name: hits[0] };
}

/**
 * Names for runtime clip ids from converted clips: each named motion group maps to its first clip
 * id (`Idle` for a single entry, `Idle#0` for a multi-entry group); clips from an unnamed group
 * (their ids come from the motion file stems) get no alias.
 * @param {{ group: string, id: string }[]} clips
 * @returns {Record<string, string>}
 */
export function clipAliasesFromClips(clips) {
  /** @type {[string, string][]} */
  const entries = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const clip of clips) {
    if (!clip.group || seen.has(clip.group)) continue;
    seen.add(clip.group);
    entries.push([clip.group, clip.id]);
  }
  return Object.fromEntries(entries);
}

/**
 * Converts Cubism package [modelPath] (folder or .model3.json) and writes the echan model folder
 * [outDir]. Throws on unsafe paths, missing required files, or a rig the runtime rejects.
 * @param {{
 *   modelPath: string, outDir: string, force?: boolean, activate?: () => Promise<void>,
 *   instantiate?: (wasm: Buffer) => Promise<any>
 * }} options
 */
export async function importModel({
  modelPath,
  outDir,
  force = false,
  activate,
  instantiate = async (wasm) =>
    (await /** @type {any} */ (globalThis).WebAssembly.instantiate(wasm, {})).instance.exports,
}) {
  if (existsSync(path.join(outDir, 'rig.p2lrt')) && !force) {
    throw new Error(`${outDir} already holds a model; pass --force to replace it`);
  }
  const { modelDir, model3Name } = locateModel3(modelPath);
  const converted = convertModel(modelDir, model3Name);
  const wasm = readFileSync(path.join(RUNTIME_DIR, 'p2l_runtime.wasm'));
  const p2lSource = readFileSync(path.join(RUNTIME_DIR, 'p2l.js'));
  const inventory = inventoryRig(await instantiate(wasm), converted.bytes);
  const rigJson = {
    ...inventory,
    clipAliases: clipAliasesFromClips(converted.data.clips),
  };
  const webUi = { title: path.basename(modelDir), sliders: {} };
  /** @type {[string, string | Buffer][]} */
  const files = [
    ['p2l.js', p2lSource],
    ['p2l_runtime.wasm', wasm],
    ['rig.p2lrt', converted.bytes],
    ['web_ui.json', JSON.stringify(webUi, null, 2) + '\n'],
    ['rig.json', JSON.stringify(rigJson, null, 2) + '\n'],
  ];
  await publishModelDir(outDir, files, { force, activate });
  return {
    outDir,
    files: files.map(([name]) => name),
    inventory: rigJson,
    report: converted.report,
  };
}
