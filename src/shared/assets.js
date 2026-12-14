// Maps echan:// URLs to files. `echan://app/model/<file>` is one of a fixed list of model files;
// any other `echan://app/…` path is the renderer folder. One origin keeps the CSP at 'self'.
// Anything else, including traversal, is refused.
import path from 'node:path';

export const MODEL_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.p2lrt', 'web_ui.json', 'rig.json'];

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.p2lrt': 'application/octet-stream',
};

/**
 * @param {string} url
 * @param {{ appDir: string, modelDir: string }} roots
 * @returns {{ file: string, type: string } | null}
 */
export function resolveAsset(url, { appDir, modelDir }) {
  let parsed;
  let relative;
  try {
    parsed = new URL(url);
    relative = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (parsed.protocol !== 'echan:') return null;
  const type = TYPES[path.extname(relative)];
  if (!type || relative.includes('\\')) return null;
  if (parsed.host !== 'app') return null;
  if (relative.startsWith('model/')) {
    const name = relative.slice('model/'.length);
    return MODEL_FILES.includes(name) ? { file: path.join(modelDir, name), type } : null;
  }
  // new URL() has already removed dot segments, including encoded ones; refuse empty segments.
  const parts = relative.split('/');
  if (parts.includes('')) return null;
  return { file: path.join(appDir, ...parts), type };
}
