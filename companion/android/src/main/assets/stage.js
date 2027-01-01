/* global document, window, requestAnimationFrame, cancelAnimationFrame */
// This page only draws the bundled player. Native code supplies a short window
// of already-played mono samples and a cue name. It never exposes a JS bridge.
import { P2LPlayer } from './player/p2l.js';
import { createAvatar } from './src/renderer/avatar.js';
import { LipSync, pcm16ToFloat } from './src/shared/lipsync.js';

const status = document.documentElement.dataset;
let player, avatar, lip, speech, lastCue, animation;
const frameMs = 1000 / 60;
let nextDraw = 0;
let last = 0;
let lastAudio = 0;
let losses = 0;
let floating = false;

// A WebView may give its initial containing block zero height while the
// actual AndroidView is already laid out. Keep the CSS root in sync with it.
window.echanLayout = (width, height, fullBody = false) => {
  if (!(width > 0 && height > 0)) return;
  floating = fullBody;
  const px = Math.round(height / (window.devicePixelRatio || 1));
  document.documentElement.style.height = px + 'px';
};

let motion = null;

function setMotion(next) {
  if (next === motion) return;
  if (motion) {
    const { cues } = avatar.mixer.set;
    if (Object.hasOwn(cues, motion) && cues[motion].clip) {
      // A replacement cue with no clip leaves the old clip running. Restore the rig's idle layer.
      avatar.run({ op: 'clip', id: null });
      const idle = avatar.mixer.set.idleClip;
      if (idle && avatar.mixer.flags.idle) avatar.mixer.apply({ kind: 'clip', id: idle });
    }
    avatar.run({ cue: 'idle' });
  }
  motion = next;
  status.motion = motion || 'idle';
  if (next && Object.hasOwn(avatar.mixer.set.cues, next)) avatar.run({ cue: next });
}

// A full 4 KiB window can arrive on every speech frame. Older WebViews only have atob.
function decodePcm(pcm) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(pcm);
  const binary = atob(pcm);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

window.echanFrame = (pcm, rate, name, action = null) => {
  if (!avatar) return;
  setMotion(pcm || name ? null : action);
  const now = performance.now();
  if (pcm) {
    if (!lip || lip.rate !== rate) lip = new LipSync(rate);
    const bytes = decodePcm(pcm);
    speech = lip.analyze(pcm16ToFloat(bytes).samples, Math.min(0.1, (now - lastAudio) / 1000));
    lastAudio = now;
  } else {
    speech = lip = null;
  }
  status.open = String(speech?.open ?? 0);
  if (name !== lastCue) {
    lastCue = name;
    const { tags, cues } = avatar.mixer.set;
    const cue = Object.hasOwn(tags, name) ? tags[name] : name;
    if (cue && Object.hasOwn(cues, cue)) {
      avatar.run({ cue });
      status.cue = cue;
    }
  }
};

function tick(now) {
  if (document.hidden || !player || status.status === 'error') return;
  animation = requestAnimationFrame(tick);
  // Accumulate deadlines so fractional vsync intervals don't halve the
  // frame rate. Skip missed frames after a stall instead of catching up.
  if (now + 1 < nextDraw) return;
  nextDraw = (now - nextDraw > frameMs ? now : nextDraw) + frameMs;
  if (now - lastAudio > 180) speech = null;
  const canvas = player.canvas;
  const height = canvas.clientHeight;
  const fit = Math.min(canvas.clientWidth / player.width, height / player.height);
  if (!(fit > 0)) return;
  if (floating) {
    player.view.zoom = 1;
    player.view.y = 0;
  } else {
    const target = Math.min(1.62 * height, 2.1 * canvas.clientWidth);
    player.view.zoom = Math.min(3, target / (fit * player.height));
    player.view.y = (fit * player.height * player.view.zoom - height) / 2;
  }
  try {
    player.update(Math.min(0.1, (now - last) / 1000));
    player.draw();
    if (player.gl.isContextLost()) return recover(canvas);
    last = now;
    if (status.status !== 'ready') status.status = 'ready';
  } catch {
    // A failed frame can leave the canvas fully transparent. Let native teardown remove it.
    status.status = 'error';
    cancelAnimationFrame(animation);
  }
}

function recover(canvas) {
  if (player?.canvas !== canvas) return;
  cancelAnimationFrame(animation);
  status.status = 'loading';
  player.dispose();
  player = avatar = speech = lip = lastCue = motion = null;
  status.motion = 'idle';
  if (++losses > 2) {
    status.status = 'error';
    return;
  }
  canvas.replaceWith(canvas.cloneNode(false));
  void load();
}

async function load() {
  status.status = 'loading';
  const canvas = document.querySelector('canvas');
  try {
    const rig = await (await fetch('/model/rig.json')).json();
    const motions = await (await fetch('./motions.json')).json();
    player = await P2LPlayer.create(canvas, './player/p2l_runtime.wasm', '/model/rig.p2lrt');
    player.stop();
    // Texture decoding can yield before the loss listener is registered.
    if (player.gl.isContextLost()) return recover(canvas);
    const noop = () => {};
    avatar = createAvatar({
      player,
      rig,
      config: { motions },
      host: { onCursor: noop, onRequest: noop, changed: noop },
      bubble: { setEnabled: noop, say: noop },
      audio: { speech: () => speech },
    });
    canvas.addEventListener(
      'webglcontextlost',
      (event) => {
        event.preventDefault();
        recover(canvas);
      },
      { once: true }
    );
    status.recovered = String(losses > 0);
    status.motion = 'idle';
    if (!document.hidden) animation = requestAnimationFrame(tick);
  } catch {
    player?.dispose();
    player = avatar = null;
    status.status = 'error';
  }
}

document.addEventListener('visibilitychange', () => {
  cancelAnimationFrame(animation);
  nextDraw = 0;
  if (!document.hidden && player) animation = requestAnimationFrame(tick);
});
void load();
