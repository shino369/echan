const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('summarySettings', {
  read: () => ipcRenderer.invoke('summary:read'),
  save: (draft) => ipcRenderer.invoke('summary:save', draft),
});
