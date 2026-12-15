'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (name) => (...args) => ipcRenderer.invoke(`ve:${name}`, ...args);

contextBridge.exposeInMainWorld('editor', {
  source: invoke('source'),
  encoders: invoke('encoders'),
  library: invoke('library'),
  openLibrary: invoke('open-library'),
  pickFile: invoke('pick-file'),
  export: invoke('export'),
  cancel: invoke('cancel'),
  reveal: invoke('reveal'),
  onProgress: (fn) => ipcRenderer.on('ve:progress', (_, value) => fn(value)),
  onOpenRequest: (fn) => ipcRenderer.on('ve:open-request', (_, id) => fn(id)),
  onSourceReady: (fn) => ipcRenderer.on('ve:source-ready', () => fn()),
});
