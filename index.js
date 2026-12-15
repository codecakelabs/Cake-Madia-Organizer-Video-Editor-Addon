'use strict';
// Extension entry point. Opens the editor in a window of its own.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startExport, partName } = require('./export');

const VIDEO_TYPES = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'ogv', '3gp'];
const CHANNELS = ['source', 'library', 'open-library', 'pick-file', 'export', 'cancel', 'reveal'];

function probe(ffprobe, file) {
  return new Promise((resolve, reject) => {
    execFile(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 20 * 1024 * 1024, timeout: 60000, windowsHide: true }, (err, out, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).trim().slice(-300)));
        const data = JSON.parse(out);
        const video = (data.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
        if (!video) return reject(new Error('This file has no video.'));
        const sideways = Math.abs(Number(video.side_data_list?.find((x) => x.rotation != null)?.rotation || 0)) % 180 === 90;
        const [n, d] = String(video.avg_frame_rate || '0/0').split('/').map(Number);
        resolve({
          duration: Number(data.format.duration || video.duration || 0),
          hasAudio: data.streams.some((s) => s.codec_type === 'audio'),
          width: sideways ? video.height : video.width,
          height: sideways ? video.width : video.height,
          fps: d ? n / d : 30,
        });
      });
  });
}

exports.activate = (host) => {
  const { BrowserWindow, ipcMain, dialog, shell } = host.electron;
  const ffprobe = host.ffprobe || 'ffprobe';
  let win = null;
  let source = null; // { path, name, ...probe }
  let job = null;
  let produced = new Set(); // only files this window made may be revealed

  const alive = () => win && !win.isDestroyed();

  async function load(file) {
    const info = await probe(ffprobe, file);
    if (!(info.duration > 0)) throw new Error('Could not read the length of this video.');
    source = { path: file, name: path.basename(file), ...info };
    return describe();
  }

  const describe = () => (source ? {
    name: source.name, url: pathToFileURL(source.path).href, duration: source.duration, hasAudio: source.hasAudio,
    width: source.width, height: source.height, fps: source.fps,
  } : null);

  const handlers = {
    source: () => describe(),
    library: () => host.getState().videos.filter((v) => !v.missing && v.durationMs)
      .map((v) => ({ id: v.id, name: v.name, durationMs: v.durationMs })),
    async 'open-library'(_, id) {
      const file = host.videoPath(Number(id));
      if (!file) throw new Error('That video is not in the library any more.');
      return load(file);
    },
    async 'pick-file'() {
      const r = await dialog.showOpenDialog(win, {
        properties: ['openFile'], filters: [{ name: 'Video', extensions: VIDEO_TYPES }, { name: 'All files', extensions: ['*'] }],
      });
      return r.canceled ? null : load(r.filePaths[0]);
    },
    async export(event, request) {
      if (!source) throw new Error('Open a video first.');
      if (job) throw new Error('An export is already running.');
      const { mode, fast, segments, adjust, deleteOriginal } = request || {};
      const ext = path.extname(source.path);
      const base = path.basename(source.path, ext);
      const copyExt = fast ? ext : '.mp4';
      let outputs;
      if (mode === 'merged') {
        const r = await dialog.showSaveDialog(win, {
          title: 'Save edited video', defaultPath: path.join(path.dirname(source.path), `${base} - edited${copyExt}`),
          filters: [{ name: 'Video', extensions: [copyExt.slice(1)] }],
        });
        if (r.canceled) return { canceled: true };
        outputs = r.filePath;
        // Never overwrite the video being edited.
        if (path.resolve(outputs).toLowerCase() === path.resolve(source.path).toLowerCase()) throw new Error('Choose a different file name than the original.');
      } else {
        const r = await dialog.showOpenDialog(win, {
          title: 'Choose a folder for the parts', defaultPath: path.dirname(source.path), properties: ['openDirectory', 'createDirectory'],
        });
        if (r.canceled) return { canceled: true };
        const taken = new Set();
        outputs = (i) => partName(r.filePaths[0], base, copyExt, i, taken);
      }
      const send = (value) => { if (alive()) win.webContents.send('ve:progress', value); };
      try {
        job = startExport({
          ffmpeg: host.ffmpeg, source: source.path, duration: source.duration, hasAudio: source.hasAudio,
          segments, adjust, mode, fast, outputs, onProgress: send,
        });
        const result = await job.done;
        if (result.files) result.files.forEach((f) => produced.add(f));
        if (!result.canceled && deleteOriginal) {
          try {
            await shell.trashItem(source.path);
            result.deletedOriginal = true;
            source = null; // the file is gone; the editor must open something else to continue
          } catch (e) {
            result.deleteError = e.message || String(e);
          }
        }
        return result;
      } finally {
        job = null;
      }
    },
    cancel: () => { job?.cancel(); },
    reveal(_, file) { if (produced.has(file)) shell.showItemInFolder(file); },
  };

  for (const name of CHANNELS) {
    ipcMain.handle(`ve:${name}`, (event, ...args) => {
      // Only our own window may drive the editor.
      if (!alive() || event.sender !== win.webContents) throw new Error('Untrusted sender');
      return handlers[name](event, ...args);
    });
  }

  function create() {
    win = new BrowserWindow({
      width: 1280, height: 820, minWidth: 900, minHeight: 600, backgroundColor: '#131418',
      title: 'Video Editor', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'editor', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.loadFile(path.join(__dirname, 'editor', 'editor.html'));
    win.on('close', (e) => {
      if (!job) return;
      // An export is running: closing now would throw the work away.
      const stay = dialog.showMessageBoxSync(win, {
        type: 'warning', buttons: ['Keep exporting', 'Cancel export and close'], defaultId: 0, cancelId: 0,
        message: 'An export is still running.',
      }) === 0;
      if (stay) e.preventDefault();
      else job.cancel();
    });
    win.on('closed', () => { win = null; source = null; });
  }

  return {
    ready: Promise.resolve(),
    status: () => ({ open: alive() }),
    /** From the rail button. `videoId` is the selected library video, if any. */
    async open(videoId) {
      const id = Number.isInteger(videoId) ? videoId : null;
      if (alive()) {
        if (win.isMinimized()) win.restore();
        win.focus();
        // The editor decides whether to replace work in progress.
        if (id) win.webContents.send('ve:open-request', id);
        return;
      }
      source = null;
      produced = new Set();
      create();
      if (id) {
        const file = host.videoPath(id);
        if (file) {
          await load(file).catch(() => { source = null; });
          if (alive()) win.webContents.send('ve:source-ready');
        }
      }
    },
    dispose() {
      job?.cancel();
      for (const name of CHANNELS) ipcMain.removeHandler(`ve:${name}`);
      if (alive()) win.destroy();
    },
  };
};
