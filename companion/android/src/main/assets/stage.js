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

// Only local actions from the visible Android surface can drive a walk.
// Sampled tracks use the existing rig. Imported models can omit individual joints.
let motion = null;
let walkingTracks = [];
let walkJoints = new Set();

function setMotion(next) {
  if (next === motion) return;
  if (walkingTracks.length) {
    avatar.run({ op: 'release', params: walkingTracks, fade: 0.22 });
    walkingTracks = [];
  }
  if (motion) {
    const { cues } = avatar.mixer.set;
    if (Object.hasOwn(cues, motion) && cues[motion].clip) {
      // A replacement cue with no clip leaves the old clip running. Restore the rig's idle layer.
      avatar.run({ op: 'clip', id: null });
      const idle = avatar.mixer.set.idleClip;
      if (idle && avatar.mixer.flags.idle) avatar.mixer.apply({ kind: 'clip', id: idle });
    }
    if (motion === 'walk-left' || motion === 'walk-right') {
      avatar.run({ look: cues.idle.look ?? 'cursor' });
    }
    avatar.run({ cue: 'idle' });
  }
  motion = next;
  status.motion = motion || 'idle';
  if (!next) return;
  if (next !== 'walk-left' && next !== 'walk-right') {
    if (Object.hasOwn(avatar.mixer.set.cues, next)) avatar.run({ cue: next });
    return;
  }
  const direction = next === 'walk-left' ? -1 : 1;
  const look = direction < 0 ? 'left' : 'right';
  if (Object.hasOwn(avatar.mixer.set.looks, look)) avatar.run({ look });
  const values = {
    ParamKnee: [0, 0.56, 0, 0.56, 0],
    ParamBodyLean: [0, 1.6, 0, -1.6, 0],
    ParamBodyAngleZ: [0, -2.1, 0, 2.1, 0],
    ParamHandSwayL: [0, 0.62, 0, -0.62, 0],
    ParamHandSwayR: [0, -0.62, 0, 0.62, 0],
    ParamHemSwing: [-0.25, 0.12, 0.25, -0.12, -0.25],
    ParamTailX: [0.16, -0.12, -0.16, 0.12, 0.16],
  };
  const tracks = Object.fromEntries(
    Object.entries(values)
      .filter(([name]) => walkJoints.has(name))
      .map(([name, steps]) => [
        name,
        steps.map((v, i) => [i * 0.21, v * (name === 'ParamKnee' ? 1 : direction), 'easeInOut']),
      ])
  );
  const names = Object.keys(tracks);
  if (names.length) {
    avatar.run({ op: 'timeline', loop: true, duration: 0.84, tracks });
    walkingTracks = names;
  }
}

window.echanFrame = (pcm, rate, name, action = null) => {
  if (!avatar) return;
  setMotion(pcm || name ? null : action);
  const now = performance.now();
  if (pcm) {
    if (!lip || lip.rate !== rate) lip = new LipSync(rate);
    const bytes = Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0));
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
  walkingTracks = [];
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
    // Metadata and the runtime model are fetched separately. Only drive joints shared by both.
    const metadata = new Set((rig.parameters ?? []).map((joint) => joint.id));
    walkJoints = new Set((player.parameters ?? []).filter((name) => metadata.has(name)));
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
