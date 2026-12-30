// The E-chan model as a release asset: `echan pack-model` (maintainer) makes the archive and pins
// its SHA-256 in assets.json; `echan fetch` downloads it (or takes --file), refuses any other
// bytes, and installs only the known regular model files via a safe pure-Node tar.gz reader.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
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
import { gunzipSync } from 'node:zlib';
import { MODEL_FILES } from '../src/shared/assets.js';
import { assertModelSpelling } from '../src/tools/import-files.js';

/** Every model file but the optional web_ui.json. */
export const REQUIRED_FILES = MODEL_FILES.filter((f) => f !== 'web_ui.json');
export const MAX_ASSET_BYTES = 200 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const REPO = 'shino369/echan';

const ALLOWED_FILES = new Set([...MODEL_FILES, 'LICENSE']);
const VERSION_RE = /^\d+(\.\d+)*$/;
const TAG_RE = /^[A-Za-z0-9._-]+$/;
const NAME_RE = /^[A-Za-z0-9._-]+\.tar\.gz$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {{ version: string, name: string, tag: string, sha256: string, bytes: number }} ModelAsset
 * @typedef {{ schema: 1, model: ModelAsset | { [K in keyof ModelAsset]: null }, emma?: ModelAsset }} Assets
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

/**
 * On Windows, prefer System32\tar.exe (bsdtar) so GNU tar does not misread drive colons.
 * @param {NodeJS.Platform} [platform] @param {NodeJS.ProcessEnv} [env]
 * @param {(file: string) => boolean} [exists]
 */
export function tarBinary(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform === 'win32') {
    const sysTar = path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (exists(sysTar)) return sysTar;
  }
  return 'tar';
}

/** @param {string[]} args @param {string} [cwd] */
function tar(args, cwd) {
  const r = spawnSync(tarBinary(), args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`tar could not start (${r.error.message})`);
  if (r.status !== 0) throw new Error(`tar failed: ${(r.stderr || '').trim().slice(0, 300)}`);
}

/**
 * Parses a ustar/PAX `.tar.gz` archive in memory and extracts only allowed regular files into
 * [dest], refusing symlinks, hardlinks, path traversal, and oversized uncompressed archives.
 * @param {string} archive @param {string} dest
 */
function extractSafeTarGz(archive, dest) {
  let buf;
  try {
    buf = gunzipSync(readFileSync(archive), { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch (error) {
    throw new Error(`tar failed: ${error instanceof Error ? error.message : error}`, {
      cause: error,
    });
  }
  let offset = 0;
  let seenHeader = false;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    seenHeader = true;
    const chksumText = header.subarray(148, 156).toString('latin1').replace(/\0.*$/, '').trim();
    if (!/^[0-7]+$/.test(chksumText)) throw new Error('tar failed: invalid header checksum');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    if (parseInt(chksumText, 8) !== sum) throw new Error('tar failed: header checksum mismatch');
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const isUstar = header.subarray(257, 263).toString('latin1') === 'ustar\0';
    const prefix = isUstar ? header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '') : '';
    const fullRaw = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeText = header.subarray(124, 136).toString('latin1').replace(/\0.*$/, '').trim();
    if (!/^[0-7]*$/.test(sizeText)) {
      throw new Error(`tar failed: invalid entry size for "${fullRaw}"`);
    }
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > buf.length) {
      throw new Error(`tar failed: invalid entry size for "${fullRaw}"`);
    }
    const typeflag = header[156];
    const dataStart = offset + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    // Skip PAX extended headers (x/g) and macOS AppleDouble metadata entries.
    if (typeflag === 0x78 || typeflag === 0x67) continue;

    const clean = fullRaw.replace(/^\.\//, '');
    if (clean === '' || clean === '.') continue;
    if (
      clean.includes('/') ||
      clean.includes('\\') ||
      clean.includes('..') ||
      clean.includes('\0')
    ) {
      throw new Error(`the archive contains an unsafe path "${fullRaw}"`);
    }
    if (!ALLOWED_FILES.has(clean)) {
      if (typeflag !== 0 && typeflag !== 0x30 && typeflag !== 0x35) {
        throw new Error(`the archive's ${clean} is not a regular file`);
      }
      continue;
    }
    if (typeflag !== 0 && typeflag !== 0x30) {
      throw new Error(`the archive's ${clean} is not a regular file`);
    }
    writeFileSync(path.join(dest, clean), data, { mode: 0o600 });
  }
  if (!seenHeader) throw new Error('tar failed: empty archive');
}

/**
 * Pack only the allowed runtime files and LICENSE. Preserve the other model pin.
 * @param {{ modelDir: string, licenseFile: string, outDir: string, version: string, assetsFile: string, emma?:boolean }} o
 */
export async function packModel({
  modelDir,
  licenseFile,
  outDir,
  version,
  assetsFile,
  emma = false,
}) {
  if (!VERSION_RE.test(version)) throw new Error(`version must look like 2.2, got "${version}"`);
  for (const f of REQUIRED_FILES) {
    if (!existsSync(path.join(modelDir, f)))
      throw new Error(`${modelDir} has no ${f}; import the model first`);
  }
  const stage = mkdtempSync(path.join(outDir, '.pack-'));
  try {
    const files = MODEL_FILES.filter((f) => existsSync(path.join(modelDir, f)));
    for (const f of files) copyFileSync(path.join(modelDir, f), path.join(stage, f));
    copyFileSync(licenseFile, path.join(stage, 'LICENSE'));
    const name = `${emma ? 'emma' : 'echan'}-model-${version}.tar.gz`;
    const out = path.join(outDir, name);
    tar(['-czf', out, ...files, 'LICENSE'], stage);
    /** @type {ModelAsset} */
    const model = {
      version,
      name,
      tag: emma ? `v${version}` : `model-v${version}`,
      sha256: await sha256File(out),
      bytes: statSync(out).size,
    };
    const pins = existsSync(assetsFile) ? JSON.parse(readFileSync(assetsFile, 'utf8')) : {};
    pins.schema = 1;
    pins[emma ? 'emma' : 'model'] = model;
    writeFileSync(assetsFile, JSON.stringify(pins, null, 2) + '\n');
    return { file: out, model };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** @param {string | Assets} source @param {'model'|'emma'} [key] @returns {ModelAsset} */
export function pinnedModel(source, key = 'model') {
  /** @type {Assets} */
  const assets = typeof source === 'string' ? JSON.parse(readFileSync(source, 'utf8')) : source;
  const m = assets[key];
  if (!m?.sha256 || !m.name || !m.tag || !m.version || !m.bytes) {
    throw new Error(
      'no model release is pinned in assets.json yet\nFix: git pull for a newer assets.json, or bring your own model: echan import <Model.html>'
    );
  }
  if (
    typeof m.version !== 'string' ||
    !VERSION_RE.test(m.version) ||
    typeof m.tag !== 'string' ||
    !TAG_RE.test(m.tag) ||
    typeof m.name !== 'string' ||
    !NAME_RE.test(m.name) ||
    typeof m.sha256 !== 'string' ||
    !SHA256_RE.test(m.sha256) ||
    typeof m.bytes !== 'number' ||
    !Number.isSafeInteger(m.bytes) ||
    m.bytes <= 0 ||
    m.bytes > MAX_ASSET_BYTES
  ) {
    throw new Error('assets.json has an invalid pinned model entry');
  }
  return /** @type {ModelAsset} */ (m);
}

/** Recovery flags target one model even when the initial command fetched both.
 * @param {ModelAsset} model
 */
function fetchCommand(model) {
  return model.name.startsWith('emma-model-') ? 'echan fetch --model emma' : 'echan fetch';
}

/**
 * Downloads the pinned asset into [file], following HTTPS-only redirects, streaming up to its
 * pinned size.
 * @param {ModelAsset} model @param {string} file @param {typeof fetch} [fetchImpl]
 */
export async function download(model, file, fetchImpl = fetch) {
  let url = `https://github.com/${REPO}/releases/download/${model.tag}/${model.name}`;
  const signal = AbortSignal.timeout(10 * 60_000);
  /** @type {Response | undefined} */
  let res;
  for (let hops = 0; hops <= 5; hops++) {
    res = await fetchImpl(url, { redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc || hops === 5) throw new Error(`download redirect failed from ${url}`);
      const next = new URL(loc, url);
      if (next.protocol !== 'https:') {
        throw new Error(`refused non-HTTPS redirect to ${next.origin}`);
      }
      url = next.toString();
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) {
    const status = res?.status ?? 0;
    const recovery =
      status === 404
        ? `\nFor a private release, run gh release download ${model.tag} -R ${REPO} -p ${model.name}, then ${fetchCommand(model)} --file ${model.name}`
        : '';
    throw new Error(`download failed (HTTP ${status}) from ${url}${recovery}`);
  }
  const limit = Math.min(model.bytes, MAX_ASSET_BYTES);
  const out = createWriteStream(file, { mode: 0o600 });
  /** @type {Error | null} */
  let streamError = null;
  /** @type {((err: Error) => void) | null} */
  let rejectPending = null;
  out.on('error', (error) => {
    streamError = error;
    rejectPending?.(error);
  });
  let size = 0;
  try {
    for await (const part of /** @type {AsyncIterable<Uint8Array>} */ (res.body)) {
      if (streamError) throw streamError;
      size += part.length;
      if (size > limit) throw new Error(`download is larger than the pinned ${model.bytes} bytes`);
      const buf = Buffer.from(part);
      if (!out.write(buf)) {
        await new Promise((resolve, reject) => {
          rejectPending = reject;
          out.once('drain', () => {
            rejectPending = null;
            resolve(undefined);
          });
        });
      }
    }
    if (streamError) throw streamError;
    await new Promise((resolve, reject) => {
      rejectPending = reject;
      out.once('finish', () => {
        rejectPending = null;
        if (streamError) reject(streamError);
        else resolve(undefined);
      });
      out.end();
    });
  } catch (error) {
    await new Promise((resolve) => {
      if (out.closed) return resolve(undefined);
      out.once('close', () => resolve(undefined));
      out.destroy();
    });
    try {
      rmSync(file, { force: true });
    } catch {
      // best-effort cleanup on Windows
    }
    throw error;
  }
}

/** @typedef {{modelDir:string,model:ModelAsset,library?:boolean,force?:boolean}} InstallTarget */

/** Check before downloading and again before replacing any existing files.
 * @param {InstallTarget} target */
export function checkInstallTarget({ modelDir, model, force, library }) {
  if (library) assertModelSpelling(modelDir);
  if (existsSync(modelDir) && !force) {
    throw new Error(
      `${modelDir} already exists. Run ${fetchCommand(model)} --force to replace it (the old folder is kept)`
    );
  }
}

/**
 * Checks [archive] against the pin and installs its model files into [modelDir]. An existing
 * model is backed up with --force, else refused. The returned kept path points
 * to the old folder or link, outside the set of selectable models.
 * @param {InstallTarget & {archive:string,maxBytes?:number,now?:()=>Date}} o
 */
export async function installModel({
  archive,
  model,
  modelDir,
  library = false,
  force = false,
  maxBytes = MAX_ASSET_BYTES,
  now = () => new Date(),
}) {
  const target = { modelDir, model, force, library };
  checkInstallTarget(target);
  const info = statSync(archive);
  if (!info.isFile()) {
    throw new Error(`${archive} is not a regular file`);
  }
  if (info.size > maxBytes) {
    throw new Error(`${archive} exceeds the ${maxBytes}-byte size limit`);
  }
  const parent = path.dirname(modelDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(path.join(parent, '.fetch-'));
  try {
    // Copy to a private staging file first so SHA-256 verification and extraction read the same bytes.
    const stagedArchive = path.join(stage, 'archive.tar.gz');
    copyFileSync(archive, stagedArchive);
    const sha = await sha256File(stagedArchive);
    if (sha !== model.sha256) {
      throw new Error(
        `${archive} is not the pinned model ${model.version} (SHA-256 ${sha.slice(0, 12)}…, expected ${model.sha256.slice(0, 12)}…)`
      );
    }
    const ready = path.join(stage, 'model');
    mkdirSync(ready, { mode: 0o700 });
    extractSafeTarGz(stagedArchive, ready);
    for (const f of REQUIRED_FILES) {
      if (!existsSync(path.join(ready, f))) throw new Error(`the archive has no ${f}`);
    }
    /** @type {string | undefined} */
    let kept;
    if (existsSync(modelDir)) {
      checkInstallTarget(target);
      const name = `${path.basename(modelDir)}.old-${now().toISOString().replace(/[:.]/g, '-')}`;
      // Keep ordinary backups outside avatars. Relative links and separately
      // mounted libraries need a sibling, hidden from the model picker by its dot.
      const sibling = path.join(parent, '.' + name);
      kept = !library
        ? path.join(parent, name)
        : lstatSync(modelDir).isSymbolicLink()
          ? sibling
          : path.join(path.dirname(parent), name);
      try {
        renameSync(modelDir, kept);
      } catch (error) {
        if (
          !library ||
          kept === sibling ||
          /** @type {NodeJS.ErrnoException} */ (error).code !== 'EXDEV'
        )
          throw error;
        renameSync(modelDir, sibling);
        kept = sibling;
      }
    }
    try {
      renameSync(ready, modelDir);
    } catch (error) {
      if (kept) renameSync(kept, modelDir);
      throw error;
    }
    return { modelDir, ...(kept && { kept }) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
