// The E-chan model as a release asset: `echan pack-model` (maintainer) makes the archive and pins
// its SHA-256 in assets.json; `echan fetch` downloads it (or takes --file), refuses any other
// bytes, and installs only the known model files. tar ships with macOS, Linux, and Windows 10+.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** The files of an imported model (echan import) that make up the asset. */
export const MODEL_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt', 'web_ui.json'];
export const REQUIRED_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt'];
export const MAX_ASSET_BYTES = 200 * 1024 * 1024;
export const REPO = 'shino369/echan';

/**
 * @typedef {{ version: string, name: string, tag: string, sha256: string, bytes: number }} ModelAsset
 * @typedef {{ schema: 1, model: ModelAsset | { [K in keyof ModelAsset]: null } }} Assets
 */

/** @param {string} file @returns {Promise<string>} */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** @param {string[]} args @param {string} [cwd] */
function tar(args, cwd) {
  const r = spawnSync('tar', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`tar could not start (${r.error.message})`);
  if (r.status !== 0) throw new Error(`tar failed: ${(r.stderr || '').trim().slice(0, 300)}`);
}

/**
 * Packs [modelDir] and LICENSE into `echan-model-<version>.tar.gz` in [outDir] and pins it in
 * [assetsFile].
 * @param {{ modelDir: string, licenseFile: string, outDir: string, version: string, assetsFile: string }} o
 */
export async function packModel({ modelDir, licenseFile, outDir, version, assetsFile }) {
  if (!/^\d+(\.\d+)*$/.test(version))
    throw new Error(`version must look like 2.2, got "${version}"`);
  for (const f of REQUIRED_FILES) {
    if (!existsSync(path.join(modelDir, f)))
      throw new Error(`${modelDir} has no ${f}; import the model first`);
  }
  const stage = mkdtempSync(path.join(outDir, '.pack-'));
  try {
    const files = MODEL_FILES.filter((f) => existsSync(path.join(modelDir, f)));
    for (const f of files) copyFileSync(path.join(modelDir, f), path.join(stage, f));
    copyFileSync(licenseFile, path.join(stage, 'LICENSE'));
    const name = `echan-model-${version}.tar.gz`;
    const out = path.join(outDir, name);
    tar(['-czf', out, ...files, 'LICENSE'], stage);
    /** @type {ModelAsset} */
    const model = {
      version,
      name,
      tag: `model-v${version}`,
      sha256: await sha256File(out),
      bytes: statSync(out).size,
    };
    writeFileSync(assetsFile, JSON.stringify({ schema: 1, model }, null, 2) + '\n');
    return { file: out, model };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** @param {string} assetsFile @returns {ModelAsset} */
export function pinnedModel(assetsFile) {
  /** @type {Assets} */
  const assets = JSON.parse(readFileSync(assetsFile, 'utf8'));
  const m = assets.model;
  if (!m?.sha256 || !m.name || !m.tag || !m.version || !m.bytes) {
    throw new Error(
      'no model release is pinned in assets.json yet\nFix: git pull for a newer assets.json, or bring your own model: echan import <Model.html>'
    );
  }
  return /** @type {ModelAsset} */ (m);
}

/**
 * Downloads the pinned asset into [file], following GitHub's redirect, up to its pinned size.
 * @param {ModelAsset} model @param {string} file @param {typeof fetch} [fetchImpl]
 */
export async function download(model, file, fetchImpl = fetch) {
  const url = `https://github.com/${REPO}/releases/download/${model.tag}/${model.name}`;
  const res = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(
      `download failed (HTTP ${res.status}) from ${url}${res.status === 404 ? '; a private repo needs: gh release download ' + model.tag + ' -R ' + REPO + ' -p ' + model.name + ', then echan fetch --file <it>' : ''}`
    );
  }
  const limit = Math.min(model.bytes, MAX_ASSET_BYTES);
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  for await (const part of /** @type {AsyncIterable<Uint8Array>} */ (res.body)) {
    size += part.length;
    if (size > limit) throw new Error(`download is larger than the pinned ${model.bytes} bytes`);
    parts.push(Buffer.from(part));
  }
  writeFileSync(file, Buffer.concat(parts), { mode: 0o600 });
}

/**
 * Checks [archive] against the pin and installs its model files into [modelDir]. An existing
 * model is kept as `model.old-<time>` with --force, else refused.
 * @param {{ archive: string, model: ModelAsset, modelDir: string, force?: boolean, now?: () => Date }} o
 */
export async function installModel({
  archive,
  model,
  modelDir,
  force = false,
  now = () => new Date(),
}) {
  const sha = await sha256File(archive);
  if (sha !== model.sha256) {
    throw new Error(
      `${archive} is not the pinned model ${model.version} (SHA-256 ${sha.slice(0, 12)}…, expected ${model.sha256.slice(0, 12)}…)`
    );
  }
  if (existsSync(modelDir) && !force) {
    throw new Error(
      `${modelDir} already has a model; pass --force to replace it (the old one is kept)`
    );
  }
  const parent = path.dirname(modelDir);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(path.join(parent, '.fetch-'));
  try {
    tar(['-xzf', path.resolve(archive), '-C', stage]);
    for (const f of REQUIRED_FILES) {
      if (!existsSync(path.join(stage, f))) throw new Error(`the archive has no ${f}`);
    }
    const ready = path.join(stage, 'model');
    mkdirSync(ready);
    // Only the known files move on, and only as regular files (a link could point anywhere).
    for (const f of [...MODEL_FILES, 'LICENSE']) {
      const from = path.join(stage, f);
      const stat = lstatSync(from, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error(`the archive's ${f} is not a regular file`);
      copyFileSync(from, path.join(ready, f));
    }
    /** @type {string | undefined} */
    let kept;
    if (existsSync(modelDir)) {
      kept = `${modelDir}.old-${now().toISOString().replace(/[:.]/g, '-')}`;
      renameSync(modelDir, kept);
    }
    renameSync(ready, modelDir);
    return { modelDir, ...(kept && { kept }) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
