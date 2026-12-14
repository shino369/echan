// Renderer entry: loads the PSD2Live player, the rig, and the motion set, then wires the mixer,
// the pointer, and the dialogue box.
import { createAudio } from './audio.js';
import { createAvatar } from './avatar.js';
import { createBubble } from './bubble.js';
import { attachPointer } from './pointer.js';

const E2E = new URLSearchParams(location.search).has('e2e');
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));
const errorEl = /** @type {HTMLElement} */ (document.getElementById('error'));
/** @type {any} */
const host = /** @type {any} */ (window).echanHost;

async function load() {
  const config = await host.config();
  if (!config?.motions) throw new Error('no motions.json');
  // A variable specifier: p2l.js lives in the user's model folder, not in this repository.
  const playerUrl = '../model/p2l.js';
  const { P2LPlayer } = await import(playerUrl);
  const rig = await (await fetch('../model/rig.json')).json();
  const player = await P2LPlayer.create(canvas, '../model/p2l_runtime.wasm', '../model/rig.p2lrt');
  const bubble = createBubble(/** @type {HTMLElement} */ (document.getElementById('bubble')));
  /** @type {ReturnType<typeof createAvatar> | null} */
  let ref = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideLater;
  const audio = createAudio({
    muted: () => ref?.mixer.ui.mute === true,
    // A sentence is heard now: its line goes in the bubble and its tag's cue plays.
    onChunk: (chunk) => {
      clearTimeout(hideLater);
      if (chunk.cue) ref?.run({ cue: chunk.cue });
      if (chunk.text) bubble.say(chunk.text, 600);
    },
    onEnd: () => {
      clearTimeout(hideLater);
      hideLater = setTimeout(() => bubble.hide(), 1500);
    },
  });
  host.onAudio((/** @type {any} */ msg) => {
    if (msg.type === 'start') audio.start(msg.id, msg.rate, msg.generation ?? null);
    else if (msg.type === 'data') audio.data(msg.id, msg.bytes);
    else if (msg.type === 'abort') audio.abort(msg.id);
  });
  const avatar = createAvatar({ player, rig, config, host, bubble, audio });
  ref = avatar;
  attachPointer({ player, host, run: avatar.run, hasCue: (name) => name in avatar.mixer.set.cues });
  requestTrayIcon(player);
  return { player, rig, bubble, audio, ...avatar };
}

/** Crops her face from the next frame for the tray icon. @param {any} player */
function requestTrayIcon(player) {
  setTimeout(() => {
    const draw = player.draw.bind(player);
    player.draw = () => {
      draw();
      player.draw = draw;
      const { scale, left, top } = player.layout();
      const ratio = canvas.width / canvas.getBoundingClientRect().width;
      // Her face in rig pixels (1530 x 2720 canvas): a square around the head.
      const [x, y, size] = [465, 120, 600].map((v, i) =>
        i === 0 ? left + v * scale : i === 1 ? top + v * scale : v * scale
      );
      const icon = document.createElement('canvas');
      icon.width = icon.height = 64;
      /** @type {CanvasRenderingContext2D} */ (icon.getContext('2d')).drawImage(
        canvas,
        x * ratio,
        y * ratio,
        size * ratio,
        size * ratio,
        0,
        0,
        64,
        64
      );
      host.trayIcon(icon.toDataURL('image/png'));
    };
  }, 800);
}

try {
  const avatar = await load();
  if (E2E) /** @type {any} */ (window).__echan = avatar;
  host.ready({ ok: true });
} catch (error) {
  const message = /** @type {Error} */ (error).message;
  errorEl.textContent = `E-chan could not load: ${message}. Fix: echan import <Echan.html>`;
  errorEl.hidden = false;
  if (E2E) /** @type {any} */ (window).__echanError = message;
  host?.ready({ ok: false, error: message });
}
