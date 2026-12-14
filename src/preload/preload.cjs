// The only bridge between the sandboxed renderer and the main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echanHost', {
  /** Tells main the avatar loaded (or failed) so it can report readiness. */
  ready: (/** @type {unknown} */ info) => ipcRenderer.send('avatar:ready', info),
});
