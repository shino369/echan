// Maps echan://app/ URLs to files on one origin, so the renderer CSP stays at 'self':
//   echan://app/renderer/…  and  echan://app/shared/…  files under src/ (the UI and the pure modules)
//   echan://app/model/<file> one of a fixed list of files in the model folder
// Everything else (main process, preload, tools, traversal, other hosts) is refused.
import path from 'node:path';

/** The files of an imported model (echan import): the app serves them, echan fetch installs them. */
export const MODEL_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt', 'web_ui.json'];
const PUBLIC_DIRS = ['renderer', 'shared'];

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.p2lrt': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};

/**
 * @param {string} url
 * @param {{ srcDir: string, modelDir: string }} roots
 * @returns {{ file: string, type: string } | null}
 */
export function resolveAsset(url, { srcDir, modelDir }) {
  let parsed;
  /** @type {string[]} */
  let parts;
  try {
    parsed = new URL(url);
    // Decode each segment on its own: an encoded "/" or "\\" must never become a separator.
    parts = parsed.pathname.replace(/^\/+/, '').split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'echan:' || parsed.host !== 'app') return null;
  if (parts.some((p) => p === '' || p === '.' || p === '..' || /[\\/\0]/.test(p))) return null;
  const relative = parts.join('/');
  const type = TYPES[path.extname(relative)];
  if (!type) return null;
  const [dir, ...rest] = parts;
  if (dir === 'model') {
    const name = rest.join('/');
    return MODEL_FILES.includes(name) ? { file: path.join(modelDir, name), type } : null;
  }
  if (!PUBLIC_DIRS.includes(dir) || rest.length === 0) return null;
  return { file: path.join(srcDir, ...parts), type };
}
