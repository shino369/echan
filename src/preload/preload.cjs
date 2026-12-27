// The only bridge between the sandboxed renderer and the main process. Every call is a fixed
// channel with plain data; the renderer never sees ipcRenderer itself.
const { contextBridge, ipcRenderer } = require('electron');

// The load id main put in this page's URL, echoed with ready so main ignores a stale page's
// avatar:ready after a model switch or failed load.
const LOAD_ID = new URLSearchParams(globalThis.location?.search ?? '').get('load') ?? '';

contextBridge.exposeInMainWorld('echanHost', {
  /** @param {{ ok: boolean, error?: string }} info */
  ready: (info) => ipcRenderer.send('avatar:ready', { ...info, load: LOAD_ID }),
  config: () => ipcRenderer.invoke('avatar:config'),
  /** @param {(kind: string, payload: unknown) => Promise<unknown>} handler */
  onRequest: (handler) => {
    ipcRenderer.on('avatar:request', async (_event, msg) => {
      let result;
      try {
        result = await handler(msg.kind, msg.payload);
      } catch (error) {
        result = { ok: false, error: String(error && error.message ? error.message : error) };
      }
      ipcRenderer.send('avatar:reply', { id: msg.id, result });
    });
  },
  /** @param {(gaze: [number, number]) => void} callback */
  // Listeners return nothing: ipcRenderer.on() returns ipcRenderer itself, which must not reach
  // the page.
  onCursor: (callback) => {
    ipcRenderer.on('cursor', (_event, gaze) => callback(gaze));
  },
  /** @param {(msg: unknown) => void} callback */
  onAudio: (callback) => {
    ipcRenderer.on('audio', (_event, msg) => callback(msg));
  },
  /** @param {(area: { x: number, y: number, width: number, height: number, language: 'ja' | 'en' | 'zh' }) => void} callback */
  onBubbleArea: (callback) => {
    ipcRenderer.on('bubble:area', (_event, area) => callback(area));
  },
  changed: (/** @type {unknown} */ info) => ipcRenderer.send('avatar:changed', info),
  defined: (/** @type {unknown} */ cue) => ipcRenderer.send('avatar:define', cue),
  pointer: (/** @type {boolean} */ over) => ipcRenderer.send('pointer:over', over === true),
  dragStart: () => ipcRenderer.send('drag:start'),
  dragEnd: () => ipcRenderer.send('drag:end'),
  scale: (/** @type {number} */ direction) =>
    ipcRenderer.send('window:scale', Math.sign(direction)),
  menu: () => ipcRenderer.send('window:menu'),
});
