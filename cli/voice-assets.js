// Only the explicit voice setup flow downloads optional runtimes and weights.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, lstatSync } from 'node:fs';
import { link, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { tarBinary } from './assets.js';

/** @typedef {{url:string, bytes:number, hash:string}} Asset */
/** @typedef {{signal:AbortSignal, report:(message:string)=>void}} Progress */

/** @param {string} repo @param {string} name @param {number} bytes @param {string} hash */
const model = (repo, name, bytes, hash) => ({
  url: 'https://huggingface.co/' + repo + '/' + name,
  bytes,
  hash,
});
const vox = 'ggml-org/VoxCPM2-GGUF/resolve/7ea3060b0878d56dc14325b24daadd18de7a943c';
export const weights = [
  model(
    vox,
    'VoxCPM2-BF16.gguf',
    2945414624,
    '64443012f0818a4397af4834d0203414103f97b2f8d3508f34a77f750d796eb8'
  ),
  model(
    vox,
    'mmproj-VoxCPM2-BF16.gguf',
    2007741504,
    '2d0be367461d11e12a8544487491936a8f1d61d70d5313bb25dd50a4693be2ee'
  ),
  model(
    'sakasegawa/drama-3-GGUF/resolve/9a01354d04ab6eb521bc9cdfc56ab6824c474af2',
    'Drama-35B-A3B-v3-Q4_K.gguf',
    20787264352,
    '2a57b14c9b208a2ff833ab7305b920ca8f154ad807004a52d96a86a90a55523e'
  ),
];

/** GitHub release digests. Never extract an archive before verifying it.
 * @param {string} name @param {number} bytes @param {string} hash */
function release(name, bytes, hash) {
  const tag = name.startsWith('uv-')
    ? 'astral-sh/uv/releases/download/0.11.6'
    : 'ggml-org/llama.cpp/releases/download/b13494';
  return { url: 'https://github.com/' + tag + '/' + name, bytes, hash };
}
/** @type {Record<string, {uv: Asset, vox:Asset}>} */
export const builds = {
  'win32-x64': {
    uv: release(
      'uv-x86_64-pc-windows-msvc.zip',
      23498773,
      '99aa60edd017a256dbf378f372d1cff3292dbc6696e0ea01716d9158d773ab77'
    ),
    vox: release(
      'llama-b13494-bin-win-vulkan-x64.zip',
      31021038,
      '8f818781ad7e71cd4456761a57a8dde9b070dc4ec925d8aa76fc5ba84985452f'
    ),
  },
  'darwin-arm64': {
    uv: release(
      'uv-aarch64-apple-darwin.tar.gz',
      20807020,
      '4b69a4e366ec38cd5f305707de95e12951181c448679a00dce2a78868dfc9f5b'
    ),
    vox: release(
      'llama-b13494-bin-macos-arm64.tar.gz',
      17850180,
      '053381b49aa55299ff5027523268c7b7f9ead1b5be71856a2ba221b5f4ee2318'
    ),
  },
  'linux-x64': {
    uv: release(
      'uv-x86_64-unknown-linux-gnu.tar.gz',
      24284812,
      '0c6bab77a67a445dc849ed5e8ee8d3cb333b6e2eba863643ce1e228075f27943'
    ),
    vox: release(
      'llama-b13494-bin-ubuntu-vulkan-x64.tar.gz',
      29358883,
      '02f80114263ec5af6f4f63a2d981d592a878aba49e28a331ba198afcb650f2a2'
    ),
  },
};

/** Never send raw tool output (potentially including signed URLs) to the UI.
 * @param {string} bin @param {string[]} args @param {Progress} ui @param {string} label @param {NodeJS.ProcessEnv} [env] */
export function run(bin, args, ui, label, env = {}) {
  ui.signal.throwIfAborted();
  ui.report(label);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: 'ignore',
      signal: ui.signal,
      timeout: 30 * 60_000,
      env: {
        ...process.env,
        HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
        ...env,
      },
    });
    // spawn's AbortError precedes close. Staging cleanup must wait until the
    // tool has actually stopped using files (in particular on Windows).
    let failed = false;
    child.on('error', () => {
      failed = true;
    });
    const force = () => child.kill('SIGKILL');
    const onAbort = () => {
      const timer = setTimeout(force, 1500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    };
    ui.signal.addEventListener('abort', onAbort, { once: true });
    child.once('close', (code) => {
      ui.signal.removeEventListener('abort', onAbort);
      if (ui.signal.aborted) reject(new Error('Voice setup cancelled.'));
      else if (failed || code !== 0)
        reject(new Error(label + ' failed. Check disk space, network and docs/voice.md.'));
      else resolve(undefined);
    });
  });
}

/** @param {Asset} asset @param {string} file @param {Progress} ui */
async function transfer(asset, file, ui) {
  const name = path.basename(asset.url);
  const signal = AbortSignal.any([ui.signal, AbortSignal.timeout(2 * 60 * 60_000)]);
  ui.report('Downloading ' + name);
  const response = await fetch(asset.url, { signal });
  if (!response.ok || !response.body)
    throw Error(name + ': download failed (HTTP ' + response.status + ').');
  const hash = createHash('sha256');
  let count = 0,
    percent = -1;
  async function* checked() {
    for await (const bytes of /** @type {ReadableStream<Uint8Array>} */ (response.body)) {
      count += bytes.length;
      if (count > asset.bytes) throw Error(name + ': unexpected download size.');
      hash.update(bytes);
      const next = Math.floor((100 * count) / asset.bytes);
      if (next !== percent) ui.report(name + ' · ' + (percent = next) + '%');
      yield bytes;
    }
  }
  await pipeline(checked(), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (count !== asset.bytes || hash.digest('hex') !== asset.hash)
    throw Error(name + ': incomplete download or SHA-256 mismatch.');
}

/** @param {string} dest */
export function requireVacant(dest) {
  if (lstatSync(dest, { throwIfNoEntry: false }))
    throw Error(
      'Voice setup destination already exists: ' +
        dest +
        '. Check the existing installation before retrying.'
    );
}

/** @param {string} prefix @param {Progress} ui @param {(tmp:string)=>Promise<void>} work */
export async function withStage(prefix, ui, work) {
  ui.signal.throwIfAborted();
  const tmp = await mkdtemp(prefix);
  return withCleanup(
    tmp,
    ui,
    () => work(tmp),
    () => rm(tmp, { recursive: true, force: true, maxRetries: 3 })
  );
}

/** @param {string} folder @param {Progress} ui @param {()=>Promise<void>} work @param {()=>Promise<void>} cleanup */
export async function withCleanup(folder, ui, work, cleanup) {
  try {
    await work();
  } catch (error) {
    await cleanup().catch(() => ui.report('Could not clean up the temporary folder: ' + folder));
    if (ui.signal.aborted) throw Error('Voice setup cancelled.', { cause: error });
    throw error;
  }
  await cleanup();
}

/** Check the same filesystem before fetching potentially tens of GB.
 * Keep link() for exclusive publication even if the destination appears mid-transfer.
 * @param {string} tmp @param {string} dest */
async function checkLinks(tmp, dest) {
  const probe = path.join(tmp, 'probe');
  await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
  try {
    await link(probe, path.join(tmp, 'probe-link'));
  } catch (error) {
    throw Error(
      'Cannot create hard links in ' +
        path.dirname(dest) +
        '. Choose a writable location supporting hard links before downloading ' +
        path.basename(dest) +
        '.',
      { cause: error }
    );
  }
}

/** Stage on the destination volume. Publishing never replaces an existing file.
 * @param {Asset} asset @param {string} dest @param {Progress} ui @param {boolean} [archive] */
export async function installAsset(asset, dest, ui, archive = false) {
  const target = archive ? path.dirname(dest) : dest;
  requireVacant(target);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await withStage(path.join(parent, '.voice-'), ui, async (tmp) => {
    if (!archive) await checkLinks(tmp, dest);
    const file = path.join(tmp, 'download');
    await transfer(asset, file, ui);
    ui.signal.throwIfAborted();
    if (!archive) return await link(file, dest);
    const folder = path.join(tmp, 'bin');
    await mkdir(folder);
    await run(tarBinary(), ['-xf', file, '-C', folder], ui, 'Extracting ' + path.basename(dest));
    const files = await readdir(folder, { recursive: true });
    const found = files.find((f) => path.basename(f) === path.basename(dest));
    if (!found) throw Error('Missing ' + path.basename(dest) + ' in runtime archive.');
    ui.signal.throwIfAborted();
    requireVacant(target);
    await rename(path.dirname(path.join(folder, found)), target);
  });
}
