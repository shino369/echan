// E-chan Companion Web / PWA Client (v1):
// Single WSS (JSON control + 12-byte big-endian PCM frames), Web Audio + StreamClock + LipSync,
// Live2D P2LPlayer with WebGL recovery, safe text-only captions, and Inbox replay.
import { ChunkSchedule, parseChunk } from '/src/shared/chunks.js';
import { LipSync, pcm16ToFloat, StreamClock } from '/src/shared/lipsync.js';
import { createAvatar } from '/src/renderer/avatar.js';
import { replyComposer } from './reply.js';

const el = (id) => document.getElementById(id);
const pairingScreen = el('pairing');
const companionScreen = el('companion');
const pairMsg = el('pair-msg');
const deviceNameInput = el('device-name');
const pairCodeInput = el('pair-code');
const pairSubmit = el('pair-submit');
const pairConfirm = el('pair-confirm');
const confirmCodeEl = el('confirm-code');

const hostStatus = el('host-status');
const sessionInfo = el('session-info');
const routePill = el('route-pill');
const inboxBtn = el('inbox-btn');
const unreadBadge = el('unread-badge');
const stage = el('stage');
let actor = el('actor');
const hint = el('hint');
const connDot = el('conn-dot');
const modeBadge = el('mode');
const unlockBtn = el('unlock-btn');
const cueEl = el('cue');
const stateText = el('state-text');
const captionEl = el('caption');
const replies = replyComposer(sendControl);
const sessionsById = new Map();
let captionOwner = null;
function caption(text, sessionId) {
  captionOwner = sessionId;
  captionEl.textContent = text;
  replies.caption(sessionId);
}
const pauseBtn = el('pause-btn');
const stopBtn = el('stop-btn');
const replayBtn = el('replay-btn');
const audioOnlyBtn = el('audio-only-btn');
const muteBtn = el('mute-btn');
const captionsBtn = el('captions-btn');
const wakeBtn = el('wake-btn');
const drawer = el('drawer');
const drawerClose = el('drawer-close');
const sessionList = el('session-list');
const inboxList = el('inbox-list');
const routeButtons = [...document.querySelectorAll('.routes button')];
const vowels = [...document.querySelectorAll('.orb span')];

const STATE_LABELS = {
  pre_tool: '作業中',
  post_tool: '作業中',
  post_tool_error: '直近ツールでエラー',
  approval: '許可確認が発生',
  stop: '返答あり',
};

let ws = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let revoked = false;
let currentRouteGen = 0;
let captionsEnabled = true;
let audioOnly = false;
let muted = false;
let wakeLock = null;
let lastItemId = null;
let reqSeq = 0;

// Live2D state
let player = null;
let avatar = null;
let modelModule = null;
let cachedRig = null;
let cachedMotions = null;
let speech = null;

// Streaming Web Audio playback state
let audioCtx = null;
let gainNode = null;
let audioUnlocked = false;
let activeStream = null; // { streamId, generation, routeGen, rate, itemId, clock, schedule, lip, pcmParts, totalSamples, sources, paused, ended, lastTime, raf, window }

function stripSpeechTags(raw) {
  return String(raw ?? '')
    .replace(/\[[^\]\n]*\]/g, '')
    .replace(/<\/?[a-zA-Z0-9_-]+>/g, '')
    .trim();
}

function nextReqId() {
  return `web-${++reqSeq}`;
}

function sendControl(msg) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ v: 1, ...msg }));
  }
}

function setMeter(open = 0, weights = {}) {
  stage.dataset.open = open.toFixed(3);
  vowels.forEach((v, i) => {
    const val = weights['Param' + 'AIUEO'[i]] ?? 0;
    v.style.transform = `translateY(${-open * 12}px) scale(${1 + val * 0.6})`;
    v.style.opacity = String(0.5 + Math.min(0.5, open + val));
  });
}

function cueAvatar(name) {
  if (avatar && name && Object.hasOwn(avatar.mixer.set.cues, name)) {
    avatar.run({ cue: name });
  }
}

function ensureAudioContext() {
  if (!audioCtx) {
    audioCtx = new AudioContext();
    gainNode = audioCtx.createGain();
    gainNode.gain.value = muted ? 0 : 1;
    gainNode.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'running') {
    audioUnlocked = true;
    unlockBtn.hidden = true;
  } else if (!audioUnlocked) {
    unlockBtn.hidden = false;
  }
  return audioCtx;
}

function stopPlayback({ sendStop = false } = {}) {
  if (sendStop) sendControl({ type: 'stop', requestId: nextReqId() });
  const st = activeStream;
  activeStream = null;
  if (st) {
    if (st.raf) cancelAnimationFrame(st.raf);
    for (const src of st.sources) {
      try {
        src.disconnect();
        src.stop();
      } catch {
        // already ended
      }
    }
  }
  speech = null;
  setMeter(0);
  cueAvatar('idle');
  pauseBtn.disabled = true;
  pauseBtn.textContent = '一時停止';
  stopBtn.disabled = true;
  cueEl.textContent = '待機中';
  if (audioCtx && audioUnlocked && audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
}

function startStream(meta) {
  stopPlayback();
  const ctx = ensureAudioContext();
  const rate = Number(meta.rate) || 24000;
  const st = {
    streamId: meta.streamId,
    generation: meta.generation,
    routeGen: meta.routeGen,
    rate,
    itemId: meta.itemId ?? null,
    replay: Boolean(meta.replay),
    sessionId: meta.sessionId,
    clock: new StreamClock(rate, 0.12),
    schedule: new ChunkSchedule(),
    lip: new LipSync(rate),
    pcmParts: [],
    totalSamples: 0,
    sources: [],
    paused: ctx.state === 'suspended',
    ended: false,
    lastTime: 0,
    raf: 0,
    window: new Float32Array(2048),
  };
  activeStream = st;
  st.schedule.start(meta.generation);
  pauseBtn.disabled = false;
  pauseBtn.textContent = st.paused ? '再開' : '一時停止';
  stopBtn.disabled = false;
  if (st.paused && audioUnlocked) {
    void ctx
      .resume()
      .then(() => {
        if (activeStream !== st || !st.paused) return;
        st.paused = false;
        unlockBtn.hidden = true;
        pauseBtn.textContent = '一時停止';
        tickPlayback(st);
      })
      .catch(() => {
        unlockBtn.hidden = false;
      });
  } else if (!st.paused) {
    tickPlayback(st);
  }
}

function sampleSlice(st, endSample) {
  const size = Math.min(2048, endSample);
  const startSample = endSample - size;
  st.window.fill(0);
  let pos = 0;
  let written = 0;
  for (const part of st.pcmParts) {
    const partEnd = pos + part.length;
    if (partEnd > startSample && pos < endSample) {
      const from = Math.max(0, startSample - pos);
      const to = Math.min(part.length, endSample - pos);
      st.window.set(part.subarray(from, to), 2048 - size + written);
      written += to - from;
    }
    pos = partEnd;
    if (pos >= endSample) break;
  }
  return st.window;
}

function tickPlayback(st) {
  if (activeStream !== st || st.paused || !audioCtx) return;
  const heard = audioCtx.currentTime - (audioCtx.outputLatency || 0);
  if (st.ended && heard >= st.clock.end) {
    const completedItemId = st.itemId;
    stopPlayback();
    if (completedItemId) {
      sendControl({ type: 'played', itemId: completedItemId, requestId: nextReqId() });
    }
    return;
  }
  const sample = st.clock.sampleAt(heard);
  if (sample >= 0) {
    const end = Math.min(st.totalSamples, sample + 1);
    const dt = Math.min(0.1, Math.max(0, heard - st.lastTime));
    st.lastTime = heard;
    speech = st.lip.analyze(sampleSlice(st, end), dt);
    setMeter(speech.open, speech.vowels);
    const due = st.schedule.due(st.generation, sample).at(-1);
    if (due) {
      if (captionsEnabled && due.text) caption(due.text, st.sessionId);
      if (due.cue) {
        cueEl.textContent = due.cue;
        cueAvatar(due.cue);
      }
    }
  }
  st.raf = requestAnimationFrame(() => tickPlayback(st));
}

function pushAudioFrame(buf) {
  if (buf.byteLength < 12) return;
  const view = new DataView(buf);
  const routeGen = view.getUint32(0, false);
  const streamId = view.getUint32(4, false);
  if (!activeStream || activeStream.streamId !== streamId || routeGen < currentRouteGen) return;
  const bytes = new Uint8Array(buf, 12);
  const { samples } = pcm16ToFloat(bytes);
  if (!samples.length) return;
  const st = activeStream;
  st.pcmParts.push(samples);
  st.totalSamples += samples.length;
  const ctx = ensureAudioContext();
  const audioBuf = ctx.createBuffer(1, samples.length, st.rate);
  audioBuf.copyToChannel(samples, 0);
  const src = ctx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(gainNode);
  const when = st.clock.schedule(samples.length, ctx.currentTime);
  src.start(when);
  st.sources.push(src);
}

async function loadAvatar() {
  if (audioOnly) return;
  try {
    modeBadge.textContent = 'Live2D 読込中';
    if (!modelModule) modelModule = await import('/model/p2l.js');
    if (!cachedRig) cachedRig = await (await fetch('/model/rig.json')).json();
    if (!cachedMotions) cachedMotions = await (await fetch('/motions.json')).json();
    player = await modelModule.P2LPlayer.create(
      actor,
      '/model/p2l_runtime.wasm',
      '/model/rig.p2lrt'
    );
    const noop = () => {};
    avatar = createAvatar({
      player,
      rig: cachedRig,
      config: { motions: cachedMotions },
      host: { onCursor: noop, onRequest: noop, changed: noop },
      bubble: { setEnabled: noop, say: noop },
      audio: { speech: () => speech },
    });
    if (document.hidden) player.stop();
    stage.dataset.mode = 'avatar';
    modeBadge.textContent = 'Live2D';
    actor.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        player?.dispose();
        player = avatar = null;
        stage.dataset.mode = 'meter';
        modeBadge.textContent = 'WebGL 復旧中';
        const next = actor.cloneNode(false);
        actor.replaceWith(next);
        actor = next;
        void loadAvatar();
      },
      { once: true }
    );
  } catch {
    player?.dispose();
    player = avatar = null;
    stage.dataset.mode = 'meter';
    modeBadge.textContent = '音声と字幕';
    hint.textContent = 'モデル未導入のため音声と字幕のみ';
  }
}

function unloadAvatar() {
  player?.dispose();
  player = avatar = null;
  stage.dataset.mode = 'meter';
  modeBadge.textContent = '音声のみ';
  hint.textContent = '省電力（音声と字幕のみ）';
}

function renderRoute(route, routeGen) {
  currentRouteGen = routeGen;
  routePill.textContent = route.toUpperCase();
  routeButtons.forEach((b) => b.classList.toggle('active', b.dataset.route === route));
}

function renderSessions(sessions) {
  sessionList.textContent = '';
  if (!sessions.length) {
    sessionInfo.textContent = '';
    stateText.textContent = ws?.readyState === 1 ? '接続中' : '未接続';
    const li = document.createElement('li');
    li.className = 'row-item';
    li.textContent = '共有中のセッションはまだないよ';
    sessionList.appendChild(li);
    return;
  }
  for (const s of sessions) {
    const li = document.createElement('li');
    li.className = 'row-item';
    const left = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = s.label;
    const sub = document.createElement('small');
    sub.textContent = STATE_LABELS[s.kind] ?? s.kind;
    left.append(title, sub);
    li.appendChild(left);
    replies.addButton(li, s.sessionId);
    sessionList.appendChild(li);
  }
  const latest = sessions[sessions.length - 1];
  stateText.textContent = STATE_LABELS[latest.kind] ?? latest.kind;
  sessionInfo.textContent = `${latest.label} · ${STATE_LABELS[latest.kind] ?? latest.kind}`;
}

function renderInbox(items) {
  inboxList.textContent = '';
  const unread = items.filter((i) => !i.played && i.playable).length;
  unreadBadge.textContent = String(unread);
  const firstPlayable = items.find((i) => i.playable);
  lastItemId = firstPlayable ? firstPlayable.id : null;
  replayBtn.disabled = !lastItemId;
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'row-item';
    li.textContent = '履歴はまだないよ';
    inboxList.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'row-item';
    const left = document.createElement('div');
    const text = document.createElement('strong');
    const firstLine = item.lines?.find((l) => l.text)?.text ?? `(${item.status})`;
    text.textContent = firstLine.slice(0, 60);
    const meta = document.createElement('small');
    const time = new Date(item.createdAt).toLocaleTimeString('ja-JP', {
      hour: '2-digit',
      minute: '2-digit',
    });
    meta.textContent = `${time} · ${item.playable ? (item.played ? '再生済み' : '未再生') : item.status}`;
    left.append(text, meta);
    li.appendChild(left);
    if (item.playable) {
      const btn = document.createElement('button');
      btn.className = 'chip';
      btn.textContent = '▶ 再生';
      btn.onclick = () => {
        ensureAudioContext();
        audioUnlocked = true;
        unlockBtn.hidden = true;
        void audioCtx?.resume();
        drawer.hidden = true;
        sendControl({ type: 'replay', itemId: item.id, requestId: nextReqId() });
      };
      li.appendChild(btn);
    }
    replies.addButton(li, item.sessionId);
    inboxList.appendChild(li);
  }
}

function clearCaptions() {
  caption('返答を待っているよ', null);
  // Keep expression cues and their offsets. Re-enabling captions cannot restore old text.
  for (const chunk of activeStream?.schedule.pending ?? []) chunk.text = '';
}

function handleServerMessage(msg) {
  if (msg.type?.startsWith('reply.')) return replies.handle(msg);
  switch (msg.type) {
    case 'welcome':
      if (msg.modelAvailable && !audioOnly && !player) void loadAvatar();
      break;
    case 'snapshot': {
      replies.snapshot(msg.reply);
      renderRoute(msg.route, msg.routeGen);
      captionsEnabled = msg.captions !== false;
      captionsBtn.classList.toggle('active', captionsEnabled);
      captionsBtn.textContent = captionsEnabled ? '字幕 ON' : '字幕 OFF';
      sessionsById.clear();
      for (const s of msg.sessions ?? []) sessionsById.set(s.sessionId, s);
      const selected = (id) => msg.selectionMode === 'all-shared' || msg.selectedSession === id;
      const st = activeStream;
      if (
        st &&
        (st.routeGen !== msg.routeGen ||
          !sessionsById.has(st.sessionId) ||
          (!st.replay && !selected(st.sessionId)))
      )
        stopPlayback();
      if (!captionsEnabled) clearCaptions();
      else if (
        captionOwner &&
        (!sessionsById.has(captionOwner) ||
          (!selected(captionOwner) &&
            !(activeStream?.replay && activeStream.sessionId === captionOwner)))
      ) {
        caption('返答を待っているよ', null);
      }
      renderSessions([...sessionsById.values()]);
      renderInbox(msg.inbox ?? []);
      break;
    }
    case 'route':
      if (msg.routeGen > currentRouteGen) stopPlayback();
      renderRoute(msg.route, msg.routeGen);
      break;
    case 'session.retired':
      if (activeStream?.sessionId === msg.sessionId) stopPlayback();
      if (captionOwner === msg.sessionId) caption('返答を待っているよ', null);
      sessionsById.delete(msg.sessionId);
      renderSessions([...sessionsById.values()]);
      break;
    case 'state':
      sessionsById.delete(msg.sessionId);
      sessionsById.set(msg.sessionId, msg);
      renderSessions([...sessionsById.values()]);
      break;
    case 'speech.begin':
      if (msg.routeGen >= currentRouteGen) startStream(msg);
      break;
    case 'speech.line':
      if (activeStream && activeStream.streamId === msg.streamId) {
        const set = avatar?.mixer?.set ?? { tags: {}, cues: {} };
        const safeCue =
          msg.cue === null || (typeof msg.cue === 'string' && Object.hasOwn(set.cues, msg.cue))
            ? msg.cue
            : undefined;
        try {
          const chunk = parseChunk(
            {
              generation: msg.generation,
              offset: msg.offset,
              text: captionsEnabled ? (msg.text ?? '') : '',
              ...(msg.tag ? { tag: msg.tag } : {}),
              ...(safeCue !== undefined ? { cue: safeCue } : {}),
            },
            set
          );
          activeStream.schedule.add(chunk);
        } catch {
          // Malformed markup/offset falls back to tag-stripped caption scheduled safely (T10).
          const cleanText = captionsEnabled ? stripSpeechTags(msg.text) : '';
          if (cleanText) {
            const rawOffset = Number(msg.offset);
            const safeOffset =
              Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
            try {
              const fallback = parseChunk(
                { generation: activeStream.generation, offset: safeOffset, text: cleanText },
                { tags: {}, cues: {} }
              );
              activeStream.schedule.add(fallback);
            } catch {
              caption(cleanText, activeStream.sessionId);
            }
          }
        }
      }
      break;
    case 'speech.end':
      if (activeStream && activeStream.streamId === msg.streamId) {
        activeStream.itemId ??= msg.itemId ?? null;
        activeStream.ended = true;
      }
      break;
    case 'speech.cancel':
      if (activeStream && activeStream.streamId === msg.streamId) stopPlayback();
      break;
    case 'speech.caption': {
      const first = msg.lines?.find((l) => typeof l.text === 'string' && l.text);
      if (captionsEnabled && first) caption(first.text, msg.sessionId);
      break;
    }
    case 'inbox.page':
      renderInbox(msg.items ?? []);
      break;
    case 'revoked':
      revoked = true;
      replies.revoke();
      drawer.hidden = true;
      stopPlayback();
      showPairing('PC からこの端末の許可が解除されたよ。再登録してね。');
      break;
    case 'unavailable':
      caption('この履歴は期限切れまたは再生できないよ。', null);
      break;
  }
}

function connectWs() {
  if (revoked) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  if (ws) {
    replies.disconnect();
    stopPlayback();
    caption('返答を待っているよ', null);
    renderSessions([]);
    renderInbox([]);
  }
  clearTimeout(reconnectTimer);
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const sock = new WebSocket(`${proto}${location.host}/ws`);
  ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => {
    if (sock !== ws) return;
    reconnectDelay = 1000;
    hostStatus.textContent = '接続中';
    connDot.dataset.state = 'online';
    stateText.textContent = '接続中';
    sendControl({ type: 'hello', codecs: ['pcm_s16le'] });
  };
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    if (typeof e.data === 'string') {
      try {
        handleServerMessage(JSON.parse(e.data));
      } catch {
        // ignore malformed server frame
      }
    } else if (e.data instanceof ArrayBuffer) {
      pushAudioFrame(e.data);
    }
  };
  sock.onclose = (e) => {
    if (sock !== ws) return;
    replies.disconnect();
    stopPlayback();
    clearCaptions();
    sessionsById.clear();
    renderSessions([]);
    renderInbox([]);
    hostStatus.textContent = '未接続';
    connDot.dataset.state = 'offline';
    stateText.textContent = '未接続';
    if (revoked || e.code === 4001 || e.code === 4000) return;
    const jitter = Math.round(Math.random() * 400);
    reconnectTimer = setTimeout(connectWs, reconnectDelay + jitter);
    reconnectDelay = Math.min(30_000, reconnectDelay * 2);
  };
}

let pollTimer = null;

function showPairing(message) {
  clearInterval(pollTimer);
  pollTimer = null;
  pairSubmit.disabled = false;
  pairConfirm.hidden = true;
  confirmCodeEl.textContent = '---';
  pairCodeInput.value = '';
  companionScreen.hidden = true;
  pairingScreen.hidden = false;
  if (message) pairMsg.textContent = message;
}

function showCompanion() {
  clearInterval(pollTimer);
  pollTimer = null;
  pairSubmit.disabled = false;
  pairConfirm.hidden = true;
  pairingScreen.hidden = true;
  companionScreen.hidden = false;
  connectWs();
}

// Pairing flow
pairSubmit.onclick = async () => {
  const code = pairCodeInput.value.trim();
  const deviceName = deviceNameInput.value.trim() || 'Pixel 8a';
  if (!code) return;
  pairSubmit.disabled = true;
  try {
    const res = await fetch('/api/pair/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      pairMsg.textContent = `申請失敗: ${data.error ?? res.status}`;
      pairSubmit.disabled = false;
      return;
    }
    pairConfirm.hidden = false;
    confirmCodeEl.textContent = data.confirmCode;
    const claimId = data.claimId;
    clearInterval(pollTimer);
    const pollStartedAt = Date.now();
    let pollInFlight = false;
    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      if (Date.now() - pollStartedAt > 95_000) {
        showPairing('ペアリングが期限切れになったよ。PC で新しいコードを発行してね。');
        return;
      }
      pollInFlight = true;
      try {
        const ex = await fetch('/api/pair/exchange', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ claimId }),
        });
        if (!pollTimer) return;
        if (ex.status === 200) {
          revoked = false;
          showCompanion();
        } else if (ex.status !== 202) {
          showPairing('ペアリングが期限切れまたはやり直しになったよ。もう一度コードを入力してね。');
        }
      } catch {
        // transient network error; retry until timeout
      } finally {
        pollInFlight = false;
      }
    }, 800);
  } catch {
    pairMsg.textContent = '通信エラーだよ。接続を確認してね。';
    pairSubmit.disabled = false;
  }
};

// Controls
unlockBtn.onclick = async () => {
  ensureAudioContext();
  await audioCtx.resume();
  audioUnlocked = true;
  unlockBtn.hidden = true;
  if (activeStream && activeStream.paused) {
    activeStream.paused = false;
    pauseBtn.textContent = '一時停止';
    tickPlayback(activeStream);
  }
};
pauseBtn.onclick = async () => {
  const st = activeStream;
  if (!st || !audioCtx) return;
  st.paused = !st.paused;
  if (st.paused) {
    cancelAnimationFrame(st.raf);
    speech = null;
    setMeter(0);
    await audioCtx.suspend();
    if (activeStream === st && st.paused) pauseBtn.textContent = '再開';
  } else {
    await audioCtx.resume();
    if (activeStream !== st || st.paused) return;
    audioUnlocked = true;
    unlockBtn.hidden = true;
    pauseBtn.textContent = '一時停止';
    tickPlayback(st);
  }
};

stopBtn.onclick = () => stopPlayback({ sendStop: true });

replayBtn.onclick = () => {
  if (!lastItemId) return;
  ensureAudioContext();
  audioUnlocked = true;
  unlockBtn.hidden = true;
  void audioCtx?.resume();
  sendControl({ type: 'replay', itemId: lastItemId, requestId: nextReqId() });
};

audioOnlyBtn.onclick = () => {
  audioOnly = !audioOnly;
  audioOnlyBtn.classList.toggle('active', audioOnly);
  if (audioOnly) unloadAvatar();
  else void loadAvatar();
};

muteBtn.onclick = () => {
  muted = !muted;
  muteBtn.classList.toggle('active', muted);
  if (gainNode) gainNode.gain.value = muted ? 0 : 1;
};

captionsBtn.onclick = () => {
  captionsEnabled = !captionsEnabled;
  if (!captionsEnabled) clearCaptions();
  captionsBtn.classList.toggle('active', captionsEnabled);
  captionsBtn.textContent = captionsEnabled ? '字幕 ON' : '字幕 OFF';
  sendControl({ type: 'subscribe', captions: captionsEnabled, requestId: nextReqId() });
};

wakeBtn.onclick = async () => {
  if (wakeLock) {
    await wakeLock.release();
    wakeLock = null;
    wakeBtn.classList.remove('active');
    return;
  }
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeBtn.classList.add('active');
    }
  } catch {
    wakeBtn.classList.remove('active');
  }
};

for (const btn of routeButtons) {
  btn.onclick = () => {
    const route = btn.dataset.route;
    if (route) sendControl({ type: 'route.request', route, requestId: nextReqId() });
  };
}

inboxBtn.onclick = () => {
  drawer.hidden = false;
  sendControl({ type: 'inbox.list' });
};
drawerClose.onclick = () => {
  drawer.hidden = true;
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (activeStream && !activeStream.paused) void pauseBtn.onclick();
    player?.stop();
  } else {
    if (player && !player.animation) player.start();
    if (!activeStream && audioUnlocked && audioCtx?.state === 'suspended') {
      void audioCtx.resume().catch(() => {});
    }
    if (!revoked && (!ws || ws.readyState > 1)) connectWs();
  }
});

// Extract one-time pairing code from URL fragment (#pair=<hex>) without sending it to server.
function takeHashPairingCode() {
  const m = location.hash.match(/^#pair=([0-9a-f]{16,128})$/i);
  if (!m) return '';
  try {
    history.replaceState(null, '', location.pathname + location.search);
  } catch {
    // ignore history API errors
  }
  return m[1];
}

// Boot: check authentication via /api/me
async function boot() {
  const hashCode = takeHashPairingCode();
  try {
    const res = await fetch('/api/me');
    if (res.status === 200) {
      showCompanion();
      return;
    }
  } catch {
    // fall through to pairing
  }
  showPairing();
  if (hashCode) {
    pairCodeInput.value = hashCode;
    pairMsg.textContent = 'QR からコードを読み取ったよ！「ペアリングを申請」を押してね。';
    pairSubmit.focus();
  }
}
void boot();
