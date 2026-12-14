// Renderer entry: loads the PSD2Live player and the rig from the model folder and starts drawing.

const E2E = new URLSearchParams(location.search).has('e2e');
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));
const errorEl = /** @type {HTMLElement} */ (document.getElementById('error'));
/** @type {any} */
const host = /** @type {any} */ (window).echanHost;

async function load() {
  // A variable specifier: p2l.js lives in the user's model folder, not in this repository.
  const playerUrl = './model/p2l.js';
  const { P2LPlayer } = await import(playerUrl);
  const rig = await (await fetch('./model/rig.json')).json();
  const player = await P2LPlayer.create(canvas, './model/p2l_runtime.wasm', './model/rig.p2lrt');
  if (rig.clipAliases?.Idle) player.play(rig.clipAliases.Idle);
  return { player, rig };
}

try {
  const avatar = await load();
  if (E2E) /** @type {any} */ (window).__echan = avatar;
  host?.ready({ ok: true });
} catch (error) {
  const message = /** @type {Error} */ (error).message;
  errorEl.textContent = `E-chan could not load: ${message}. Fix: echan import <Echan.html>`;
  errorEl.hidden = false;
  if (E2E) /** @type {any} */ (window).__echanError = message;
  host?.ready({ ok: false, error: message });
}
