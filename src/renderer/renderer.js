// Renderer entry: loads the PSD2Live player, the rig, and the motion set, then wires the mixer,
// the pointer, and the dialogue box.
import { artBounds, faceOrigin, fitView, needsFraming } from '../shared/framing.js';
import { visibleArea } from '../shared/geometry.js';
import { createAudio } from './audio.js';
import { createAvatar } from './avatar.js';
import { createBubble } from './bubble.js';
import { attachPointer } from './pointer.js';

const E2E = new URLSearchParams(location.search).has('e2e');
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));
const errorEl = /** @type {HTMLElement} */ (document.getElementById('error'));
/** @type {any} */
const host = /** @type {any} */ (window).echanHost;

/** Measure once before the mixer applies saved states or cursor motion.
 * @param {any} player
 */
function frameStage(player) {
  if (!player.view) return;
  player.update(0);
  const rest = artBounds(player);
  if (!rest || !needsFraming(player, rest)) return;

  canvas.classList.add('expanded');
  /** @type {import('../shared/geometry.js').Rect|undefined} */
  let area;
  const viewport = () => {
    const width = canvas.clientWidth,
      height = canvas.clientHeight;
    const stage = { x: 0, y: window.innerHeight - height, width, height };
    return { stage, visible: area && visibleArea(stage, area) };
  };
  const draw = player.draw.bind(player);
  player.draw = () => {
    const { stage, visible } = viewport();
    if (stage.width && stage.height) {
      Object.assign(player.view, fitView(player, stage, rest, artBounds(player) ?? rest, visible));
    }
    draw();
  };
  // The authored canvas centre is the gaze origin, even for asymmetric silhouettes.
  return (/** @type {import('../shared/geometry.js').Rect} */ next) => {
    area = next;
    const { stage, visible } = viewport();
    if (stage.width && stage.height) return faceOrigin(player, stage, rest, visible);
  };
}

async function load() {
  const config = await host.config();
  if (!config?.motions) throw new Error('no motions.json');
  // A variable specifier: p2l.js lives in the user's model folder, not in this repository.
  // A model switch reuses the same origin. Scope the module cache to this renderer load.
  const playerUrl = '../model/p2l.js' + location.search;
  const { P2LPlayer } = await import(playerUrl);
  const rig = await (await fetch('../model/rig.json')).json();
  const player = await P2LPlayer.create(canvas, '../model/p2l_runtime.wasm', '../model/rig.p2lrt');
  const frame = frameStage(player);
  const bubble = createBubble(/** @type {HTMLElement} */ (document.getElementById('bubble')));
  // Electron can send the final work area before Chromium lays out the resized stage.
  // Reproject the same area after layout even if main sends no more IPC.
  /** @type {Parameters<typeof bubble.setArea>[0]} */
  let area = null;
  /** @type {import('../shared/geometry.js').Point | undefined} */
  let lastHead;
  function syncArea() {
    const head = area ? frame?.(area.desktop ?? area) : undefined;
    if (head && (!lastHead || head.x !== lastHead.x || head.y !== lastHead.y))
      host.changed({ head });
    lastHead = head;
    bubble.setArea(area, head);
  }
  host.onBubbleArea((/** @type {typeof area} */ next) => {
    area = next;
    syncArea();
  });
  window.addEventListener('resize', () => {
    if (area) syncArea();
  });
  /** @type {ReturnType<typeof createAvatar> | null} */
  let ref = null;
  const audio = createAudio({
    muted: () => ref?.mixer.ui.mute === true,
    // A sentence is heard now: its line goes in the bubble and its tag's cue plays.
    onChunk: (chunk) => {
      if (chunk.cue) ref?.run({ cue: chunk.cue });
      if (chunk.text) bubble.say(chunk.text, 600, true);
    },
    onEnd: bubble.endSpeech,
  });
  host.onAudio((/** @type {any} */ msg) => {
    if (msg.type === 'start') audio.start(msg.id, msg.rate, msg.generation ?? null);
    else if (msg.type === 'data') audio.data(msg.id, msg.bytes);
    else if (msg.type === 'abort') audio.abort(msg.id);
  });
  const avatar = createAvatar({ player, rig, config, host, bubble, audio });
  ref = avatar;
  attachPointer({
    player,
    host,
    run: avatar.run,
    hasCue: (name) => Object.hasOwn(avatar.mixer.set.cues, name),
  });
  return { player, rig, bubble, audio, ...avatar };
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
