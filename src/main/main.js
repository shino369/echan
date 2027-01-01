// Electron main process: the transparent, always-on-top avatar window, its tray menu, mouse and
// drag handling, cursor gaze, persistence, and the control server that forwards commands to the
// renderer (where the mixer runs).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, watch } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
} from 'electron';
import { resolveAsset } from '../shared/assets.js';
import {
  avatarArea,
  clampScale,
  gazeFromCursor,
  placeWindow,
  resizeAnchored,
  visibleArea,
  windowSize,
} from '../shared/geometry.js';
import { MotionError } from '../shared/motions.js';
import {
  avatarsDir,
  companionPath,
  dataDir,
  ensureAuthToken,
  modelDir,
  modelsDir,
  samePath,
  settingsPath,
  socketPath,
  statePath,
  userMotionsPath,
  userVoicesDir,
} from '../shared/paths.js';
import { loadFlags, migrateLegacyConfigSafely, setFlag } from '../shared/config.js';
import {
  configuredModelName,
  initialModel,
  isModelDir,
  modelChoices,
  modelDirFor,
  resolveModel,
  selectModel,
  validModelName,
} from '../shared/models.js';
import { debounce, loadJson, saveJson, saveUserCue } from '../shared/store.js';
import { openModelsFolder } from './folders.js';
import {
  companionMenuItems,
  emptyCompanionStatus,
  readCompanionStatus,
  runCompanionTrayAction,
} from './companion.js';
import { createReadiness } from './readiness.js';
import { relayAudio } from './relay.js';
import { startControlServer } from './server.js';
import { openSummarySettings } from './summary-window.js';
import { showVoiceSetup } from './voice-setup-window.js';
import { readCatalog, voiceChoices } from './voices.js';
import { loadConfig, VOICE_LANGUAGES } from '../voice/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(HERE, '..');
const REPO_DIR = path.join(SRC_DIR, '..');
const PRELOAD = path.join(SRC_DIR, 'preload', 'preload.cjs');
const E2E = process.env.ECHAN_E2E === '1';
// Set by startApp() for `avatar on` and daemon launches; a direct `pnpm start` has no marker.
const CLI_LAUNCHED = process.env.ECHAN_LAUNCHED === '1';
// Test instances render but show no window, Dock, or tray icon, so an e2e run never puts extra
// E-chans next to the real one; ECHAN_E2E_SHOW=1 shows them for debugging.
const HIDDEN = E2E && process.env.ECHAN_E2E_SHOW !== '1';
// A menu-bar app on macOS. Hide the Dock tile now, before ready: hidden later, every launch
// (each e2e test is one) flashes a tile in the Dock first.
const NO_DOCK = process.platform === 'darwin' && (!E2E || HIDDEN);
if (NO_DOCK) app.dock?.hide();
const ASSETS = path.join(REPO_DIR, 'assets');
/** The app icon (window and dock): her default-outfit silhouette (see LICENSE for its terms). */
const APP_ICON = path.join(ASSETS, 'icon.png');
// macOS tints a template image to fit the menu bar (trayTemplate@2x.png is picked up for Retina).
const trayIcon = nativeImage.createFromPath(
  path.join(ASSETS, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')
);
if (process.platform === 'darwin') trayIcon.setTemplateImage(true);
/** Active model folder (updated by model switches); initially resolved from env/config. */
let MODEL_DIR = modelDir();
/** Name of the active library model, or null for an ECHAN_MODEL path outside the library. */
let activeModelName = /** @type {string | null} */ (null);
/** Real and resolved paths of the active model folder, for echan:// asset containment. */
let modelRoots = { resolved: '', real: '' };
const VERSION = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version;

protocol.registerSchemesAsPrivileged([
  { scheme: 'echan', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.setPath('userData', dataDir());
// She needs no network: no name resolves, and only echan: URLs load (see start()).
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/**
 * @typedef {{
 *   window?: { x: number, y: number }, scale: number, locked: boolean, clickThrough: boolean,
 *   avatar: { state?: Record<string, string>, ui?: Record<string, boolean>, look?: string }
 * }} Store
 */

const VOICE_DIR = process.env.ECHAN_VOICE_DIR ?? path.join(SRC_DIR, 'voice');
await migrateLegacyConfigSafely(settingsPath(), {
  legacyVoiceFile: path.join(VOICE_DIR, 'config.json'),
  stateFile: statePath(),
});

/** @type {Store} */
const store = {
  scale: 1,
  locked: false,
  clickThrough: false,
  avatar: {},
  ...loadJson(statePath(), {}),
};
store.scale = clampScale(store.scale);
const persist = debounce(() => saveJson(statePath(), store), 500);

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** What the renderer last reported, mirrored for the tray menu. */
let avatar = {
  state: {},
  ui: { bubble: loadFlags(settingsPath()).bubble, hooks: true, mute: false },
  look: 'cursor',
  looks: ['cursor'],
  options: /** @type {Record<string, string[]>} */ ({}),
};
const readiness = createReadiness();
const READY_TIMEOUT_MS = 20000;

/** URL for a fresh renderer load; a new load id keeps an abandoned page's ready from settling it. */
function nextAvatarUrl() {
  const load = readiness.beginLoad();
  const query = new URLSearchParams({ load, ...(E2E ? { e2e: '1' } : {}) });
  return `echan://app/renderer/index.html?${query}`;
}

/** Resolves the real and canonical paths of a model folder. @param {string} dir */
async function modelRootPaths(dir) {
  const resolved = path.resolve(dir);
  const real = await realpath(resolved).catch(() => resolved);
  return { resolved, real };
}

/** Load id carried by an echan URL's query, or '' when there is none. @param {unknown} url */
function loadIdOf(url) {
  try {
    return new URL(String(url)).searchParams.get('load') ?? '';
  } catch {
    return '';
  }
}

/** The renderer's load result, or a failure when it never reports. */
async function loaded() {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, error: `no answer within ${READY_TIMEOUT_MS / 1000} s` }),
      READY_TIMEOUT_MS
    );
  });
  const info = /** @type {{ ok: boolean, error?: string }} */ (
    await Promise.race([readiness.waited(), late])
  );
  clearTimeout(timer);
  return info;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Any failure while starting (no control socket, no window) ends the app with a visible error
  // instead of leaving an avatar nobody can control.
  app
    .whenReady()
    .then(start)
    .catch((error) => {
      console.error('E-chan could not start:', error);
      if (!E2E) dialog.showErrorBox('E-chan could not start', String(error?.message ?? error));
      app.exit(1);
    });
}

// ---- renderer bridge ----

let nextId = 1;
/** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout }>} */
const pending = new Map();

/** Rejects every in-flight renderer request, e.g. when the model window reloads. @param {Error} error */
function rejectPending(error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

/**
 * Asks the renderer and waits for its answer.
 * @param {string} kind @param {unknown} [payload] @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
async function ask(kind, payload, timeoutMs = 3000) {
  const info = await loaded();
  if (!info.ok)
    throw new Error(`the avatar did not load: ${info.error}. Fix: echan import <Echan.html>`);
  if (!win || win.isDestroyed()) throw new Error('the avatar window is closed');
  const target = win;
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the avatar did not answer "${kind}" within ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    target.webContents.send('avatar:request', { id, kind, payload });
  });
}

/**
 * Asks the renderer and turns its refusal into an error, so the server never sends a failed
 * answer as a success.
 * @param {string} kind @param {unknown} [payload]
 */
async function answer(kind, payload) {
  const result = await ask(kind, payload);
  if (!result?.ok) throw new MotionError(String(result?.error ?? `${kind} failed`), result?.fix);
  return result;
}

/** Only the avatar window may talk to main. @param {Electron.IpcMainEvent | Electron.IpcMainInvokeEvent} event */
const fromAvatar = (event) => win !== null && event.sender === win.webContents;

/** @type {import('../voice/config.js').VoiceLanguage} */
let bubbleLanguage = 'ja';
/** The last bubble layout sent to the renderer. Moving on the same screen rarely changes it. */
let sentBubbleArea = '';
function sendBubbleArea() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const bounds = win.getBounds();
  const area = visibleArea(bounds, screen.getDisplayMatching(bounds).workArea);
  const desktop = avatarArea(
    bounds,
    screen.getAllDisplays().map((d) => d.workArea)
  );
  const key = JSON.stringify([area, desktop, bubbleLanguage]);
  if (key === sentBubbleArea) return;
  sentBubbleArea = key;
  win.webContents.send('bubble:area', { ...area, desktop, language: bubbleLanguage });
}

ipcMain.on('avatar:reply', (event, msg) => {
  if (!fromAvatar(event)) return;
  const entry = pending.get(msg?.id);
  if (!entry) return;
  pending.delete(msg.id);
  clearTimeout(entry.timer);
  entry.resolve(msg.result);
});
/** @type {import('../shared/geometry.js').Point|undefined} */
let avatarHead;
ipcMain.on('avatar:ready', (event, info) => {
  if (!fromAvatar(event)) return;
  const result = readiness.report(info);
  if (!result) return;
  if (result.ok) {
    avatarHead = undefined;
    sentBubbleArea = '';
    sendBubbleArea();
  }
});
ipcMain.handle('avatar:config', (event) => {
  if (!fromAvatar(event)) return null;
  const own = path.join(MODEL_DIR, 'motions.json');
  const flags = loadFlags(settingsPath());
  const savedUi = isRecord(store.avatar?.ui) ? store.avatar.ui : {};
  return {
    motions: loadJson(existsSync(own) ? own : path.join(REPO_DIR, 'motions.json'), null),
    ownMotions: existsSync(own),
    userMotions: loadJson(userMotionsPath(), null),
    saved: {
      ...store.avatar,
      ui: { ...savedUi, bubble: flags.bubble },
    },
    e2e: E2E,
  };
});
/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CUE_NAME_RE = /^[\p{L}\p{N}_.-]{1,40}$/u;
const LOOK_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const isLookName = (/** @type {unknown} */ v) => typeof v === 'string' && LOOK_NAME_RE.test(v);

const MAX_AVATAR_KEY = 64;
const MAX_AVATAR_VALUE = 256;
const MAX_OPTION_ITEMS = 64;

ipcMain.on('avatar:changed', (event, info) => {
  if (!fromAvatar(event) || !isRecord(info)) return;
  // A work-area change can move the model without changing any saved state.
  if (isRecord(info.head)) {
    const { x, y } = info.head;
    if ([x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) avatarHead = { x, y };
    return;
  }
  const next = { ...avatar };
  if (isRecord(info.state)) {
    /** @type {[string, string][]} */
    const entries = [];
    let seen = 0;
    for (const k in info.state) {
      if (!Object.hasOwn(info.state, k)) continue;
      if (++seen > 256 || entries.length >= 32) break;
      const v = info.state[k];
      if (k.length > MAX_AVATAR_KEY || typeof v !== 'string' || v.length > MAX_AVATAR_VALUE) {
        continue;
      }
      entries.push([k, v]);
    }
    next.state = Object.fromEntries(entries);
  }
  if (isRecord(info.options)) {
    /** @type {[string, string[]][]} */
    const entries = [];
    let seen = 0;
    for (const k in info.options) {
      if (!Object.hasOwn(info.options, k)) continue;
      if (++seen > 256 || entries.length >= 32) break;
      const v = info.options[k];
      if (k.length > MAX_AVATAR_KEY || !Array.isArray(v) || v.length > MAX_OPTION_ITEMS) continue;
      const items = Array.from(v, (/** @type {unknown} */ x) => x);
      if (!items.every((x) => typeof x === 'string' && x.length <= MAX_AVATAR_VALUE)) continue;
      entries.push([k, /** @type {string[]} */ (items)]);
    }
    next.options = Object.fromEntries(entries);
  }
  if (isRecord(info.ui)) {
    next.ui = {
      bubble: typeof info.ui.bubble === 'boolean' ? info.ui.bubble : next.ui.bubble,
      hooks: typeof info.ui.hooks === 'boolean' ? info.ui.hooks : next.ui.hooks,
      mute: typeof info.ui.mute === 'boolean' ? info.ui.mute : next.ui.mute,
    };
  }
  if (isLookName(info.look)) {
    next.look = info.look;
  }
  if (Array.isArray(info.looks) && info.looks.length <= 32) {
    const looks = Array.from(info.looks, (/** @type {unknown} */ x) => x);
    if (looks.every(isLookName)) {
      next.looks = /** @type {string[]} */ (looks);
    }
  }
  avatar = next;
  store.avatar = {
    state: avatar.state,
    ui: { hooks: avatar.ui.hooks, mute: avatar.ui.mute },
    look: avatar.look,
  };
  persist();
  buildMenu();
});
ipcMain.on('avatar:define', (event, cue) => {
  if (
    !fromAvatar(event) ||
    !isRecord(cue) ||
    typeof cue.name !== 'string' ||
    cue.name === 'idle' ||
    !CUE_NAME_RE.test(cue.name) ||
    !isRecord(cue.spec)
  )
    return;
  if (JSON.stringify(cue.spec).length > 16 * 1024) return;
  saveUserCue(userMotionsPath(), cue.name, cue.spec);
});

// ---- mouse, drag, scale ----

let over = false;
/** @type {NodeJS.Timeout | undefined} */
let dragTimer;
function updateMouse() {
  win?.setIgnoreMouseEvents(store.clickThrough || !over, { forward: true });
}
ipcMain.on('pointer:over', (event, value) => {
  if (!fromAvatar(event)) return;
  over = value === true;
  updateMouse();
});
ipcMain.on('drag:start', (event) => {
  if (!fromAvatar(event) || !win || store.locked) return;
  const start = screen.getCursorScreenPoint();
  const [x, y] = win.getPosition();
  let lastX = x;
  let lastY = y;
  clearInterval(dragTimer);
  dragTimer = setInterval(() => {
    if (!win) return;
    const p = screen.getCursorScreenPoint();
    const nextX = x + p.x - start.x;
    const nextY = y + p.y - start.y;
    if (nextX === lastX && nextY === lastY) return;
    lastX = nextX;
    lastY = nextY;
    // setBounds with the explicit size: setPosition() reads the window size back, which Windows
    // rounds up at fractional display scales, growing the window on every tick of the drag.
    win.setBounds({ x: nextX, y: nextY, ...windowSize(store.scale) });
  }, 16);
});
function stopDrag() {
  if (!dragTimer) return;
  clearInterval(dragTimer);
  dragTimer = undefined;
}
ipcMain.on('drag:end', (event) => {
  if (!fromAvatar(event) || !win) return;
  stopDrag();
  const [x, y] = win.getPosition();
  store.window = { x, y };
  persist();
});
ipcMain.on('window:scale', (event, direction) => {
  if (fromAvatar(event) && typeof direction === 'number')
    setScale(store.scale + 0.1 * Math.sign(direction));
});
ipcMain.on('window:menu', (event) => {
  if (!fromAvatar(event)) return;
  void (
    existsSync(companionPath()) ? refreshCompanion({ rebuild: false }) : Promise.resolve()
  ).then(() => {
    if (quitting) return;
    Menu.buildFromTemplate(menuTemplate()).popup({
      callback: () => {
        if (process.platform === 'win32') ensureOnTop(true);
      },
    });
  });
});

/**
 * Re-asserts floating always-on-top when Windows strips WS_EX_TOPMOST behind Electron's back
 * (taskbar, Win+D, lock screen, display changes, or switching to another app). When [force] is
 * false, skips the call if the window is already topmost.
 * @param {boolean} [force]
 */
function ensureOnTop(force = false) {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  if (force || !win.isAlwaysOnTop()) win.setAlwaysOnTop(true, 'floating');
}

/**
 * Sets [bounds] on [target], toggling resizable on Windows so a non-resizable window accepts the
 * new size cleanly.
 * @param {BrowserWindow} target
 * @param {import('../shared/geometry.js').Rect} bounds
 */
function applyBounds(target, bounds) {
  if (process.platform === 'win32') target.setResizable(true);
  target.setBounds(bounds);
  if (process.platform === 'win32') target.setResizable(false);
}

/** @param {number} scale */
function setScale(scale) {
  if (!win) return;
  const next = clampScale(scale);
  const [x, y] = win.getPosition();
  const bounds = resizeAnchored({ x, y, ...windowSize(store.scale) }, next);
  store.scale = next;
  applyBounds(win, bounds);
  const [ax, ay] = win.getPosition();
  store.window = { x: ax, y: ay };
  persist();
  buildMenu();
}

// ---- tray ----

/** Sends a command as if from the CLI, for tray items. @param {unknown} command */
function send(command) {
  ask('command', command).catch((error) => console.error('tray command failed:', error.message));
}

/** @returns {Electron.MenuItemConstructorOptions[]} */
function menuTemplate() {
  const ui = avatar.ui;
  const outfits = avatar.options.outfit ?? [];
  const offLook = avatar.looks.includes('user') ? 'user' : avatar.looks.find((l) => l !== 'cursor');
  const followingCursor = avatar.look === 'cursor';
  const flags = loadFlags(settingsPath());
  const voices = currentVoices();
  return [
    {
      label: 'Voice',
      type: 'checkbox',
      checked: flags.voice,
      enabled: !voiceBusy && !importBusy,
      click: () => runVoice([loadFlags(settingsPath()).voice ? 'off' : 'on']),
    },
    {
      label: 'Speech bubble',
      type: 'checkbox',
      checked: flags.bubble,
      click: () => {
        const next = !loadFlags(settingsPath()).bubble;
        setFlag(settingsPath(), 'bubble', next);
        send({ op: 'ui', bubble: next });
        buildMenu();
      },
    },
    {
      label: 'Progress notes',
      type: 'checkbox',
      checked: flags.progress,
      click: () => {
        const next = !loadFlags(settingsPath()).progress;
        setFlag(settingsPath(), 'progress', next);
        buildMenu();
      },
    },
    { label: 'Summary settings…', click: () => openSummarySettings(HIDDEN) },
    ...modelSubmenu(),
    ...voiceSubmenu(
      'Voice language',
      'language',
      Object.entries(VOICE_LANGUAGES).map(([name, label]) => ({
        name,
        label,
        active: name === voices.language,
      }))
    ),
    ...voiceSubmenu('Voice model', 'model', voices.models),
    ...voiceSubmenu('Speaking voice', 'voice', voices.voices),
    ...companionMenuItems({
      status: companionStatus,
      busy: companionBusy,
      onAction: (action) => void handleCompanionAction(action),
    }),
    {
      label: win?.isVisible() ? 'Hide E-chan' : 'Show E-chan',
      click: () => {
        if (win?.isVisible()) win.hide();
        else win?.showInactive();
        buildMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Hook reactions',
      type: 'checkbox',
      checked: ui.hooks,
      click: () => send({ op: 'ui', hooks: !ui.hooks }),
    },
    {
      label: 'Mute',
      type: 'checkbox',
      checked: ui.mute,
      click: () => send({ op: 'ui', mute: !ui.mute }),
    },
    {
      label: 'Follow cursor',
      type: 'checkbox',
      checked: followingCursor,
      enabled: !followingCursor || Boolean(offLook),
      click: () => send({ look: followingCursor ? offLook : 'cursor' }),
    },
    {
      label: 'Outfit',
      enabled: outfits.length > 0,
      submenu: outfits.map((o) => ({
        label: o,
        type: 'radio',
        checked: /** @type {Record<string, string>} */ (avatar.state).outfit === o,
        click: () => send({ state: { outfit: o } }),
      })),
    },
    {
      label: 'Size',
      submenu: [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5, 4].map((s) => ({
        label: `${Math.round(s * 100)}%`,
        type: 'radio',
        checked: Math.abs(store.scale - s) < 0.01,
        click: () => setScale(s),
      })),
    },
    { type: 'separator' },
    {
      label: 'Lock position',
      type: 'checkbox',
      checked: store.locked,
      click: () => {
        store.locked = !store.locked;
        persist();
        buildMenu();
      },
    },
    {
      label: 'Always click through',
      type: 'checkbox',
      checked: store.clickThrough,
      click: () => {
        store.clickThrough = !store.clickThrough;
        updateMouse();
        persist();
        buildMenu();
      },
    },
    {
      label: 'Reset position',
      click: () => {
        delete store.window;
        const primary = screen.getPrimaryDisplay().workArea;
        win?.setBounds(placeWindow(undefined, [primary], primary, store.scale));
        persist();
      },
    },
    {
      label: 'Import',
      enabled: !importBusy && !modelBusy && !voiceBusy,
      submenu: [
        { label: 'Avatar model folder…', click: () => startImportPicker('model-folder') },
        { label: 'Avatar viewer HTML…', click: () => startImportPicker('viewer-html') },
        {
          label: voices.language === 'ja' ? 'Voice sample…' : 'Japanese voice sample…',
          click: () => startImportPicker('voice'),
        },
      ],
    },
    {
      label: 'Open models folder',
      click: () => {
        void openModelsFolder(shell)
          .then(() => {
            ensureModelWatchers();
            buildMenu();
          })
          .catch((error) =>
            console.error('open models folder:', /** @type {Error} */ (error).message)
          );
      },
    },
    { label: 'Open data folder', click: () => shell.openPath(dataDir()) },
    { type: 'separator' },
    {
      // Quitting from the tray turns the avatar off, so the daemon does not start her again.
      label: 'Quit E-chan',
      click: () => {
        setFlag(settingsPath(), 'avatar', false);
        app.quit();
      },
    },
  ];
}

/** @type {ReturnType<typeof voiceChoices> & {language: import('../voice/config.js').VoiceLanguage}} */
let voiceMenu = { language: 'ja', models: [], voices: [] };
/** Last `speech models --json` catalog; voice files are re-read on every menu build. */
/** @type {unknown} */
let voiceCatalog = null;
let queryVoiceCatalog = readCatalog;
let voiceBusy = false;
let modelBusy = false;
let activeAudio = 0;
let importBusy = false;
let runningImport = false;
let quitting = false;
let companionStatus = emptyCompanionStatus();
let companionBusy = false;
/** @type {ReturnType<typeof setInterval> | null} */
let companionPollTimer = null;
const MAX_STDERR = 16 * 1024;

/** @param {import('./companion.js').CompanionTrayStatus} s */
function companionSig(s) {
  return JSON.stringify([
    s.running,
    s.connected,
    s.peers.map((p) => [p.id, p.replies]),
    s.replyTargets,
    s.candidates,
    s.policy.autoShareNew,
    s.policy.sharedSessions,
    s.policy.route,
    s.policy.captions,
    s.pairing?.confirmCode ?? null,
    s.pairing?.claim?.claimId ?? null,
    s.devices.filter((d) => d.revokedAt === null).map((d) => d.id),
  ]);
}

function syncCompanionPoller() {
  const active = !quitting && (companionStatus.running || Boolean(companionStatus.pairing));
  if (active && !companionPollTimer) {
    companionPollTimer = setInterval(() => {
      if (!companionBusy && !quitting) void refreshCompanion({ onlyIfChanged: true });
    }, 2000);
    companionPollTimer.unref?.();
  } else if (!active && companionPollTimer) {
    clearInterval(companionPollTimer);
    companionPollTimer = null;
  }
}

/**
 * Refreshes live or persisted Companion status for the tray submenu.
 * @param {{ rebuild?: boolean, onlyIfChanged?: boolean }} [opts]
 */
async function refreshCompanion({ rebuild = true, onlyIfChanged = false } = {}) {
  const prevSig = companionSig(companionStatus);
  try {
    companionStatus = await readCompanionStatus();
  } catch (error) {
    console.error('companion status:', /** @type {Error} */ (error).message);
  }
  syncCompanionPoller();
  if (!quitting && rebuild && (!onlyIfChanged || companionSig(companionStatus) !== prevSig)) {
    buildMenu();
  }
}

/** @param {import('./companion.js').CompanionTrayAction} action */
async function handleCompanionAction(action) {
  if (companionBusy || quitting) return;
  companionBusy = true;
  buildMenu();
  try {
    if (action.kind === 'allow-replies' || action.kind === 'allow-desktop-replies') {
      const desktop = action.kind === 'allow-desktop-replies';
      const decision = await dialog.showMessageBox({
        type: 'warning',
        title: 'E-chan Companion',
        message: desktop
          ? 'Allow this device to queue instructions in Codex Desktop for 15 minutes?'
          : 'Allow this device to send instructions to Codex CLI for 15 minutes?',
        detail: [
          `Device ID: ${action.deviceId}`,
          `Thread: ${action.key}`,
          `Device: ${action.name}`,
          `Conversation: ${action.label}`,
          '',
          'Messages can trigger tools under the existing session permissions. This replaces any previous reply grant.',
          desktop
            ? 'E-chan tries to withdraw undelivered messages after 15 seconds. They may arrive later, even after you close the app or disable replies.'
            : 'Closing the CLI may leave the session running. Choose Disable replies to end access.',
        ].join('\n'),
        buttons: ['Cancel', 'Allow replies'],
        defaultId: 0,
        cancelId: 0,
      });
      if (decision.response !== 1 || quitting) return;
    }
    const res = await runCompanionTrayAction(action);
    companionStatus = await readCompanionStatus();
    if (action.kind === 'stop' && res.ok && companionStatus.running) {
      for (let i = 0; i < 10 && companionStatus.running; i++) {
        await new Promise((r) => setTimeout(r, 50));
        companionStatus = await readCompanionStatus();
      }
    }
    if (!res.ok) {
      console.error('companion tray action failed:', res.error);
      if (!E2E) dialog.showErrorBox('E-chan Companion', res.error);
      return;
    }
    if (res.pairing) {
      const copyTarget = res.pairing.url ?? res.pairing.code;
      if (!E2E) {
        if (copyTarget) clipboard.writeText(copyTarget);
        const lines = [
          res.pairing.url ? `Pairing URL (copied): ${res.pairing.url}` : null,
          `Pairing code: ${res.pairing.code}`,
          `Confirm code: ${res.pairing.confirmCode} (expires in 90s)`,
          '',
          'Open the URL on your phone, tap Pair, then click Approve in the Companion tray menu.',
        ].filter((l) => l !== null);
        void dialog.showMessageBox({
          type: 'info',
          title: 'E-chan Companion Pairing',
          message: `Confirm code: ${res.pairing.confirmCode}`,
          detail: lines.join('\n'),
        });
      }
    }
  } catch (error) {
    const message = /** @type {Error} */ (error).message;
    console.error('companion tray action failed:', message);
    if (!E2E) dialog.showErrorBox('E-chan Companion', message);
  } finally {
    companionBusy = false;
    syncCompanionPoller();
    if (!quitting) buildMenu();
  }
}

/** Native-picker import actions wired from the tray. @param {'model-folder' | 'viewer-html' | 'voice'} kind */
function startImportPicker(kind) {
  void chooseImport(kind).catch((error) =>
    console.error('import picker:', /** @type {Error} */ (error).message)
  );
}

/**
 * Shows the native picker for a tray import and runs the matching CLI import on the chosen path
 * (`echan import <path>` for avatars, `echan voice import <audio> --use` for voices).
 * @param {'model-folder' | 'viewer-html' | 'voice'} kind
 */
async function chooseImport(kind) {
  if (!win || win.isDestroyed() || importBusy || modelBusy || voiceBusy || quitting) return;
  importBusy = true;
  buildMenu();
  try {
    await pickAndImport(kind);
  } finally {
    if (!runningImport) {
      importBusy = false;
      refreshVoices();
    }
  }
}

/** @param {'model-folder' | 'viewer-html' | 'voice'} kind */
async function pickAndImport(kind) {
  /** @type {Electron.OpenDialogOptions} */
  const options =
    kind === 'model-folder'
      ? { title: 'Import a Live2D Cubism model folder', properties: ['openDirectory'] }
      : kind === 'viewer-html'
        ? {
            title: 'Import a Live2D viewer HTML',
            properties: ['openFile'],
            filters: [{ name: 'Live2D viewer HTML', extensions: ['html', 'htm'] }],
          }
        : {
            title: 'Import a voice sample',
            properties: ['openFile'],
            filters: [
              { name: 'Audio', extensions: ['wav', 'mp3', 'm4a', 'flac', 'ogg', 'opus', 'aac'] },
            ],
          };
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  const picked = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  const file = picked.filePaths[0];
  if (picked.canceled || !file || quitting || !win || win.isDestroyed()) return;
  runImportCli(
    kind === 'voice' ? ['voice', 'import', '--use', '--', file] : ['import', '--', file]
  );
}

/**
 * Runs a tray import CLI (`echan <args>` with Electron as Node), keeping the import, model, and
 * voice menus disabled until it exits; a failure is logged and shown in an error dialog.
 * @param {string[]} args
 */
function runImportCli(args) {
  const child = spawn(process.execPath, [path.join(REPO_DIR, 'cli', 'echan.js'), ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  runningImport = true;
  importBusy = true;
  buildMenu();
  let stderr = '';
  let finished = false;
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < MAX_STDERR) {
      stderr += String(chunk).slice(0, MAX_STDERR - stderr.length);
    }
  });
  /** @param {number | null} code */
  const done = (code) => {
    if (finished) return;
    finished = true;
    runningImport = false;
    importBusy = false;
    if (quitting) return;
    refreshVoices();
    if (code !== 0) {
      const message = stderr.trim() || `echan ${args.join(' ')} failed`;
      console.error('tray import failed:', message);
      if (!E2E) dialog.showErrorBox('E-chan could not import', message);
    }
  };
  child.once('error', (error) => {
    stderr += error.message;
    done(1);
  });
  child.once('close', (code) => done(code));
}

/**
 * Radio submenu of installed models; a click switches config.json and reloads the window with
 * the chosen folder. None when no runnable model is installed.
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
function modelSubmenu() {
  const choices = modelChoices({ active: activeModelName });
  if (choices.length === 0) return [];
  return [
    {
      label: 'Model',
      enabled: !modelBusy && !importBusy,
      submenu: choices.map((c) => ({
        label: c.name,
        type: 'radio',
        checked: c.active,
        click: () => {
          if (!c.active) void switchModelFromMenu(c.name);
        },
      })),
    },
  ];
}

/**
 * Loads the renderer window against the current MODEL_DIR and waits for it to report ready.
 * Rejects in-flight renderer requests so they fail fast instead of hanging across the reload.
 */
async function reloadAvatar() {
  if (!win || win.isDestroyed()) throw new Error('the avatar window is closed');
  rejectPending(new Error('the model changed'));
  const url = nextAvatarUrl();
  try {
    await win.loadURL(url);
  } catch (error) {
    const err = /** @type {NodeJS.ErrnoException & { errno?: number }} */ (error);
    if (err?.code !== 'ERR_ABORTED' && err?.errno !== -3) {
      readiness.fail(String(/** @type {Error} */ (error)?.message ?? error), loadIdOf(url));
    }
    throw error;
  }
  const info = await loaded();
  if (!info.ok) throw new Error(`the avatar did not load: ${info.error}`);
}

/**
 * Switches the active model to [name] and reloads the renderer window against its folder. Only a
 * model that loads is saved in config.json; on any failure the previous folder and window are
 * restored. The active folder and its canonical roots are swapped together after resolving them.
 * @param {string | null} name null reloads the current folder without saving
 */
async function applyModel(name) {
  if (modelBusy) throw new Error('a model switch is already in progress');
  if (activeAudio) throw new MotionError('the avatar is speaking', 'retry after speech finishes');
  modelBusy = true;
  buildMenu();
  const previous = { dir: MODEL_DIR, name: activeModelName, roots: modelRoots };
  try {
    if (name === null) {
      await reloadAvatar();
      return { name: activeModelName, dir: MODEL_DIR };
    }
    const { dir } = resolveModel(name);
    const roots = await modelRootPaths(dir);
    MODEL_DIR = dir;
    activeModelName = name;
    modelRoots = roots;
    try {
      await reloadAvatar();
      selectModel(name, { configFile: settingsPath() });
    } catch (error) {
      MODEL_DIR = previous.dir;
      activeModelName = previous.name;
      modelRoots = previous.roots;
      await reloadAvatar().catch((/** @type {any} */ rollback) =>
        console.error('model rollback failed:', rollback?.message ?? rollback)
      );
      throw error;
    }
    return { name, dir };
  } finally {
    modelBusy = false;
    buildMenu();
  }
}

/** @param {string} name */
async function switchModelFromMenu(name) {
  try {
    await applyModel(name);
  } catch (error) {
    const message = /** @type {Error} */ (error).message;
    console.error('model switch failed:', message);
    if (!E2E) dialog.showErrorBox('E-chan could not switch model', message);
  }
}

// A tray popup also rereads the config if the file watcher missed a CLI change.
function readMenuConfig() {
  const config = loadConfig(settingsPath(), { voiceDir: VOICE_DIR });
  if (bubbleLanguage !== config.language) {
    bubbleLanguage = config.language;
    sendBubbleArea();
  }
  return config;
}

/**
 * Voice choices for the menu from the current config, cached model catalog, and the voice folders
 * as they are now (so a voice copied into models/voices shows without a restart).
 */
function currentVoices() {
  try {
    const previous = bubbleLanguage;
    const config = readMenuConfig();
    // If a menu read caught a missed external switch, the language has
    // already changed in readMenuConfig, so rebuilding cannot loop.
    if (previous !== 'ja' && config.language === 'ja' && voiceCatalog === null)
      void refreshVoices();
    voiceMenu = {
      language: config.language,
      ...voiceChoices({
        config,
        catalog: voiceCatalog,
        voiceDir: VOICE_DIR,
        exists: existsSync,
        userVoicesDir: userVoicesDir(),
      }),
    };
  } catch {
    // Keep the last complete selection if the config cannot be read.
  }
  return voiceMenu;
}

/** Rereads the voice config and which models are on this machine, then rebuilds the menu. */
async function refreshVoices() {
  try {
    const config = readMenuConfig();
    if (config.language === 'ja') voiceCatalog = await queryVoiceCatalog(config.speech);
  } catch (error) {
    console.error('voice menu:', /** @type {Error} */ (error).message);
  }
  buildMenu();
}

/**
 * Japanese presets and languages use radio buttons. Fixed routes are informational.
 * @param {string} label @param {'model' | 'voice'|'language'} command
 * @param {{ name: string, active: boolean, label?:string, readOnly?:boolean, summary?:string }[]} choices
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
function voiceSubmenu(label, command, choices) {
  if (choices.length === 0) return [];
  return [
    {
      label,
      enabled: !voiceBusy && !importBusy,
      submenu: choices.map((c) =>
        c.readOnly
          ? { label: c.name + ' (' + c.summary + ')', enabled: false }
          : {
              label: c.label ?? c.name,
              type: 'radio',
              checked: c.active,
              click: () => {
                // A CLI switch can leave an old native popup open.
                const language = currentVoices().language;
                if (command === 'language' ? language === c.name : language !== 'ja' || c.active)
                  return;
                runVoice([command, c.name]);
              },
            }
      ),
    },
  ];
}

/**
 * Runs `echan voice <args>` (switch, engine, model, or voice) with Electron as Node; the voice
 * items stay disabled until it ends, since a switch restarts the engine.
 * @param {string[]} args
 */
function runVoice(args) {
  if (voiceBusy || importBusy) return;
  voiceBusy = true;
  buildMenu();
  const setup =
    (args[0] === 'language' && args[1] !== 'ja' && loadFlags(settingsPath()).voice) ||
    (args[0] === 'on' && currentVoices().language !== 'ja');
  const selecting = !setup;
  const child = spawn(
    process.execPath,
    [path.join(REPO_DIR, 'cli', 'echan.js'), 'voice', ...args],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: setup
        ? ['ignore', 'ignore', 'ignore', 'ipc']
        : ['ignore', 'ignore', selecting ? 'pipe' : 'ignore'],
      windowsHide: true,
    }
  );
  if (setup) showVoiceSetup(child, HIDDEN);
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < MAX_STDERR) stderr += String(chunk).slice(0, MAX_STDERR - stderr.length);
  });
  let finished = false;
  /** @param {number | null} code */
  const done = (code) => {
    if (finished) return;
    finished = true;
    voiceBusy = false;
    if (quitting) return;
    refreshVoices();
    if (selecting && code !== 0) {
      const hint =
        args[0] === 'language'
          ? 'Check the voice settings and try again.'
          : /server\.pid|previous engine did not stop/.test(stderr)
            ? 'Stop the speech engine from the E-chan installation that started it, then try again.'
            : 'Check the installed model and voice files, then try again.';
      const target =
        args[0] === 'model'
          ? 'voice model'
          : args[0] === 'language'
            ? 'voice language'
            : args[0] === 'voice'
              ? 'speaking voice'
              : 'voice ' + args[0];
      dialog.showErrorBox('E-chan could not switch ' + target, hint);
    }
  };
  child.once('error', () => done(null));
  child.once('close', done);
}

/**
 * Watches the imported-assets folders for tray menu updates. Windows fs.watch floods rename events
 * without an error when its watched folder is deleted, so each watcher records the folder's
 * device/inode identity: when the path now names a different directory (deleted and recreated,
 * or renamed and recreated) the stale watcher is closed and the menu rebuild re-arms the new one.
 */
/** @type {Map<string, { watcher: import('node:fs').FSWatcher, id: string, stop: () => void }>} */
const modelWatchers = new Map();
const rebuildMenuSoon = debounce(buildMenu, 150);
/** @param {string} dir @returns {string | null} */
function dirId(dir) {
  try {
    const s = statSync(dir, { bigint: true });
    return s.isDirectory() ? `${s.dev}:${s.ino}` : null;
  } catch {
    return null;
  }
}
function ensureModelWatchers() {
  if (quitting) return;
  for (const dir of [modelsDir(), avatarsDir(), userVoicesDir()]) {
    const id = dirId(dir);
    const existing = modelWatchers.get(dir);
    if (!id) {
      existing?.stop();
      continue;
    }
    if (existing) {
      if (existing.id === id) continue;
      existing.stop();
    }
    try {
      let closed = false;
      /** @type {import('node:fs').FSWatcher} */
      let watcher;
      const stop = () => {
        if (closed) return;
        closed = true;
        try {
          watcher.close();
        } catch {
          // already closed
        }
        if (modelWatchers.get(dir)?.watcher === watcher) modelWatchers.delete(dir);
      };
      watcher = watch(dir, { recursive: dir === avatarsDir() }, () => {
        if (closed) return;
        if (dirId(dir) !== id) {
          stop();
          buildMenu();
          return;
        }
        if (dir === modelsDir()) ensureModelWatchers();
        rebuildMenuSoon();
      });
      watcher.on('error', stop);
      modelWatchers.set(dir, { watcher, id, stop });
    } catch {
      // Watching is best-effort; every menu build still re-reads the folders.
    }
  }
}

let trayBuilds = 0;
function buildMenu() {
  ensureModelWatchers();
  trayBuilds += 1;
  tray?.setContextMenu(Menu.buildFromTemplate(menuTemplate()));
}
// The e2e suite reads and clicks the tray items here (a native tray menu cannot be driven).
if (E2E) {
  Object.assign(globalThis, {
    __echanTray: menuTemplate,
    // Test the next catalog refresh independently of installed models.
    __echanUseCatalog: (/** @type {unknown} */ catalog) => {
      voiceCatalog = null;
      queryVoiceCatalog = async () => catalog;
    },
    __echanTrayBuilds: () => trayBuilds,
    __echanTrayIcon: () => ({
      empty: trayIcon.isEmpty(),
      template: trayIcon.isTemplateImage(),
      size: trayIcon.getSize(),
    }),
  });
}

// ---- start ----

async function start() {
  const selected = initialModel();
  MODEL_DIR = selected.dir;
  activeModelName = selected.name;
  if (selected.override) {
    const match = modelChoices().find((c) => samePath(c.dir, MODEL_DIR));
    if (match) activeModelName = match.name;
  }
  if (!isModelDir(MODEL_DIR)) {
    throw new Error(
      `no runnable model in ${MODEL_DIR}\nFix: echan fetch, echan import <model>, or echan model <name>`
    );
  }
  modelRoots = await modelRootPaths(MODEL_DIR);
  const rendererRoot = path.join(SRC_DIR, 'renderer');
  const sharedRoot = path.join(SRC_DIR, 'shared');
  const [realRenderer, realShared] = await Promise.all([
    realpath(rendererRoot).catch(() => path.resolve(rendererRoot)),
    realpath(sharedRoot).catch(() => path.resolve(sharedRoot)),
  ]);
  const within = (/** @type {string} */ root, /** @type {string} */ target) => {
    const rel = path.relative(root, target);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  const resolvedRenderer = path.resolve(rendererRoot);
  const resolvedShared = path.resolve(sharedRoot);
  const expectedRoot = (/** @type {string} */ file) => {
    const resolved = path.resolve(file);
    if (within(modelRoots.resolved, resolved)) return modelRoots.real;
    if (within(resolvedRenderer, resolved)) return realRenderer;
    if (within(resolvedShared, resolved)) return realShared;
    return null;
  };
  protocol.handle('echan', async (request) => {
    const asset = resolveAsset(request.url, { srcDir: SRC_DIR, modelDir: MODEL_DIR });
    if (!asset) return new Response('Not found', { status: 404 });
    const root = expectedRoot(asset.file);
    if (!root) return new Response('Not found', { status: 404 });
    try {
      const real = await realpath(asset.file);
      if (!within(root, real)) return new Response('Not found', { status: 404 });
      if (!(await stat(real)).isFile()) return new Response('Not found', { status: 404 });
      return new Response(await readFile(real), {
        headers: { 'content-type': asset.type, 'x-content-type-options': 'nosniff' },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  // The avatar needs no camera, microphone, notifications, or other permissions.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false)
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setDevicePermissionHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !/^(echan|devtools|data|blob):/.test(details.url) })
  );
  if (!NO_DOCK) app.dock?.setIcon(APP_ICON);

  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const bounds = placeWindow(
    store.window,
    displays,
    screen.getPrimaryDisplay().workArea,
    store.scale
  );
  win = new BrowserWindow({
    ...bounds,
    icon: APP_ICON,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  // Windows clamps initial BrowserWindow dimensions to the display workArea; re-apply the
  // requested bounds before showing so large saved scales restore at full size.
  const initial = win.getBounds();
  if (initial.width !== bounds.width || initial.height !== bounds.height) {
    applyBounds(win, bounds);
  }
  win.setAlwaysOnTop(true, 'floating');
  // Without skipTransformProcessType, macOS turns the app back into a Dock app.
  win.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // A failed main-frame load settles the readiness promise instead of waiting for the timeout;
  // ERR_ABORTED (-3) is a superseded navigation (a newer load or a model switch).
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    readiness.fail(`${description} (${code})`, loadIdOf(url));
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    const message = `the avatar renderer stopped (${details.reason})`;
    readiness.fail(message);
    rejectPending(new Error(message));
  });
  // No WebRTC route around the network block.
  win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (HIDDEN) win.setOpacity(0); // the suite still reads her pixels
  win.once('ready-to-show', () => (E2E ? win?.showInactive() : win?.show()));
  win.on('show', () => {
    ensureOnTop(true);
    buildMenu();
  });
  win.on('hide', buildMenu);
  win.on('blur', () => {
    stopDrag();
    if (process.platform === 'win32') ensureOnTop();
  });
  const onDisplayChange = () => {
    sendBubbleArea();
    if (process.platform === 'win32') ensureOnTop(true);
  };
  const onTopGuard = () => ensureOnTop(true);
  /** @type {NodeJS.Timeout | undefined} */
  let onTopTimer;
  if (process.platform === 'win32') {
    powerMonitor.on('unlock-screen', onTopGuard);
    powerMonitor.on('resume', onTopGuard);
    // Windows can silently strip WS_EX_TOPMOST while another app is active (without firing blur
    // on E-chan); checking isAlwaysOnTop() only calls setAlwaysOnTop() when demoted.
    onTopTimer = setInterval(() => ensureOnTop(), 1000).unref();
  }
  const stopTopmostWatch = () => {
    clearInterval(onTopTimer);
    onTopTimer = undefined;
    screen.off('display-metrics-changed', onDisplayChange);
    screen.off('display-added', onDisplayChange);
    screen.off('display-removed', onDisplayChange);
    if (process.platform === 'win32') {
      powerMonitor.off('unlock-screen', onTopGuard);
      powerMonitor.off('resume', onTopGuard);
    }
  };
  win.on('closed', () => {
    stopDrag();
    stopTopmostWatch();
    readiness.fail('the avatar window closed');
    rejectPending(new Error('the avatar window is closed'));
    win = null;
  });
  win.on('move', sendBubbleArea);
  win.on('resize', sendBubbleArea);
  screen.on('display-metrics-changed', onDisplayChange);
  screen.on('display-added', onDisplayChange);
  screen.on('display-removed', onDisplayChange);
  updateMouse();
  const initialUrl = nextAvatarUrl();
  win.loadURL(initialUrl).catch((error) => {
    const err = /** @type {NodeJS.ErrnoException & { errno?: number }} */ (error);
    if (err?.code === 'ERR_ABORTED' || err?.errno === -3) return;
    readiness.fail(String(/** @type {Error} */ (error)?.message ?? error), loadIdOf(initialUrl));
  });

  tray = new Tray(HIDDEN ? nativeImage.createEmpty() : trayIcon);
  tray.setToolTip('E-chan');
  if (process.platform === 'win32') {
    tray.on('click', () => {
      void (
        existsSync(companionPath()) ? refreshCompanion({ rebuild: false }) : Promise.resolve()
      ).then(() => {
        if (quitting) return;
        buildMenu();
        tray?.popUpContextMenu();
      });
    });
  }
  try {
    mkdirSync(userVoicesDir(), { recursive: true, mode: 0o700 });
  } catch {
    // Watching is best-effort; every menu build still re-reads the folders.
  }
  buildMenu();
  refreshVoices();
  if (existsSync(companionPath())) void refreshCompanion();

  // Cursor gaze: where the mouse is relative to her face, anywhere on the screen.
  /** @type {[number, number]} */
  let lastGaze = [0, 0];
  setInterval(() => {
    if (!win || !win.isVisible()) return;
    const p = screen.getCursorScreenPoint();
    const gaze = gazeFromCursor(
      p,
      win.getBounds(),
      screen.getDisplayNearestPoint(p).bounds,
      avatarHead
    );
    if (gaze[0] !== lastGaze[0] || gaze[1] !== lastGaze[1]) {
      lastGaze = gaze;
      win.webContents.send('cursor', gaze);
    }
  }, 33).unref();

  const token = ensureAuthToken(dataDir());
  const server = await startControlServer({
    socketPath: socketPath({ token }),
    token,
    handlers: {
      health: async () => ({
        ok: true,
        version: VERSION,
        pid: process.pid,
        model: MODEL_DIR,
        modelName: activeModelName,
      }),
      rig: () => answer('rig'),
      cues: () => answer('cues'),
      state: async () => {
        const result = await answer('state');
        return {
          ...result,
          flags: loadFlags(settingsPath()),
          window: {
            bounds: win?.getBounds(),
            scale: store.scale,
            visible: win?.isVisible(),
            locked: store.locked,
            clickThrough: store.clickThrough,
          },
        };
      },
      snapshot: async (query) => {
        const result = await answer('snapshot', { scale: Number(query.get('scale') ?? 1) });
        const png = Buffer.from(
          String(result.png).replace(/^data:image\/png;base64,/, ''),
          'base64'
        );
        if (
          png.length < 8 ||
          !png.subarray(0, 8).equals(PNG_MAGIC) ||
          png.length > 32 * 1024 * 1024
        ) {
          throw new Error('renderer returned an invalid PNG snapshot');
        }
        return png;
      },
      command: async (body) => {
        const res = await answer('command', body);
        if (isRecord(body) && body.op === 'ui' && typeof body.bubble === 'boolean') {
          setFlag(settingsPath(), 'bubble', body.bubble);
          buildMenu();
        }
        return res;
      },
      chunk: (body) => answer('chunk', body),
      model: async (body) => {
        const input = isRecord(body) ? body : {};
        let name = null;
        if ('reload' in input) {
          if (!validModelName(input.reload)) {
            throw new MotionError('invalid model redraw target', 'use an installed model name');
          }
          const restored = dirId(modelDirFor(input.reload));
          if (!restored || restored !== dirId(MODEL_DIR)) {
            return { ok: true, model: activeModelName, dir: MODEL_DIR };
          }
        } else {
          name = typeof input.name === 'string' ? input.name : configuredModelName(settingsPath());
        }
        try {
          const result = await applyModel(name);
          return { ok: true, model: result.name, dir: result.dir };
        } catch (error) {
          const message = /** @type {Error} */ (error).message;
          const [problem, ...fix] = message.split('\nFix: ');
          if (fix.length) throw new MotionError(problem, fix.join('\n'));
          throw error;
        }
      },
      quit: async () => {
        setImmediate(() => app.quit());
        return { ok: true };
      },
      audio: async (stream, query) => {
        if (modelBusy) {
          stream.resume();
          throw new MotionError('a model switch is in progress', 'retry after the model loads');
        }
        activeAudio += 1;
        try {
          const info = await loaded();
          if (!info.ok || !win || win.isDestroyed()) {
            stream.resume();
            throw new Error(`the avatar did not load: ${info.error ?? 'window closed'}`);
          }
          const target = win.webContents;
          return await relayAudio(stream, query, {
            send: (msg) => {
              if (!target.isDestroyed()) target.send('audio', msg);
            },
            waitEnd: (id, timeoutMs) => ask('audioEnd', { id }, timeoutMs),
          });
        } finally {
          activeAudio -= 1;
        }
      },
    },
  });
  // An `echan off` that ran while this process was still starting could not reach the socket
  // yet; for a CLI/daemon launch the avatar switch decides once the socket is up, so she quits
  // instead of appearing after `off` already returned. A direct `pnpm start` stays open.
  if (CLI_LAUNCHED && !loadFlags(settingsPath()).avatar) {
    server.close();
    app.quit();
    return;
  }

  /** @type {import('node:fs').FSWatcher | null} */
  let configWatcher = null;
  const syncConfig = debounce(() => {
    const flags = loadFlags(settingsPath());
    if (flags.bubble !== avatar.ui.bubble) {
      send({ op: 'ui', bubble: flags.bubble });
    }
    void refreshVoices();
  }, 150);
  try {
    mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    configWatcher = watch(dataDir(), (_event, name) => {
      if (!name || name === 'config.json') syncConfig();
      else if (/^companion[.-]/.test(name)) {
        void refreshCompanion({ onlyIfChanged: true });
      } else if (name === 'models') {
        ensureModelWatchers();
        rebuildMenuSoon();
      }
    });
    configWatcher.on('error', () => {});
  } catch {
    // Watching is best-effort; menu clicks and tray popups re-read config.json directly.
  }

  app.on('before-quit', () => {
    quitting = true;
    stopTopmostWatch();
    if (companionPollTimer) {
      clearInterval(companionPollTimer);
      companionPollTimer = null;
    }
    configWatcher?.close();
    for (const entry of [...modelWatchers.values()]) entry.stop();
    persist.flush();
    server.close();
  });
  app.on('second-instance', () => {
    win?.showInactive();
    ensureOnTop(true);
  });
}

app.on('window-all-closed', () => app.quit());
