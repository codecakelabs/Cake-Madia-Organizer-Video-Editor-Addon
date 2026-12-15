'use strict';
// Editor window. Data from the video only ever reaches the page as text.

const $ = (sel) => document.querySelector(sel);
const video = $('#video');

const state = {
  src: null, // { name, url, duration, hasAudio, fps }
  segs: [],
  selected: 0,
  undo: [],
  redo: [],
  adjust: { brightness: 0, contrast: 0, saturation: 0, vibrance: 0 },
  zoom: 1,
  exporting: false,
};

const SLIDERS = [['brightness', 'Brightness'], ['contrast', 'Contrast'], ['saturation', 'Saturation'], ['vibrance', 'Vibrance']];

const fmt = (s, decimals = 1) => {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

const dirty = () => state.undo.length > 0 || !Adjust.isNeutral(state.adjust);
const kept = () => Timeline.kept(state.segs);

// ---- editing ---------------------------------------------------------------

function commit(next) {
  if (next === state.segs) return;
  state.undo.push(state.segs);
  state.redo = [];
  state.segs = next;
  state.selected = Math.min(state.selected, next.length - 1);
  renderAll();
}

function undo() {
  if (!state.undo.length) return;
  state.redo.push(state.segs);
  state.segs = state.undo.pop();
  state.selected = Math.min(state.selected, state.segs.length - 1);
  renderAll();
}

function redo() {
  if (!state.redo.length) return;
  state.undo.push(state.segs);
  state.segs = state.redo.pop();
  state.selected = Math.min(state.selected, state.segs.length - 1);
  renderAll();
}

const now = () => video.currentTime;

function split() {
  if (!state.src) return;
  const next = Timeline.split(state.segs, now());
  if (next === state.segs) return toast('Too close to an edge to split here.');
  commit(next);
  state.selected = Timeline.indexAt(state.segs, now() + 0.001);
  renderAll();
}

function toggleSelected() {
  if (!state.src) return;
  commit(Timeline.toggle(state.segs, state.selected));
}

function select(i, seek) {
  state.selected = i;
  if (seek) video.currentTime = state.segs[i].start;
  renderAll();
}

// ---- rendering -------------------------------------------------------------

function renderAll() {
  renderTimeline();
  renderParts();
  renderSummary();
  renderTools();
}

function renderTools() {
  const has = Boolean(state.src);
  $('#split').disabled = !has;
  $('#cut-here').disabled = !has;
  $('#toggle').disabled = !has;
  $('#toggle').textContent = state.segs[state.selected]?.removed ? 'Restore part' : 'Remove part';
  $('#trim-before').disabled = !has;
  $('#trim-after').disabled = !has;
  $('#undo').disabled = !state.undo.length;
  $('#redo').disabled = !state.redo.length;
  $('#play').disabled = !has;
  $('#export').disabled = !has || !kept().length || state.exporting;
  $('#delete-original').disabled = !has || state.exporting;
  const fastActive = $('#fast').checked && !$('#fast').disabled;
  $('#encoder').disabled = !has || state.exporting || fastActive;
  $('#encoder').title = fastActive
    ? 'Not used in fast mode (no re-encoding happens).' : 'Encoder used to export.';
  const neutral = Adjust.isNeutral(state.adjust);
  $('#fast').disabled = !neutral;
  if (!neutral) $('#fast').checked = false;
  $('#fast-hint').textContent = neutral
    ? 'Instant and lossless, but cuts snap to the nearest keyframe.'
    : 'Not available while the colour is changed.';
}

function renderTimeline() {
  const D = state.src?.duration || 1;
  const pct = (t) => `${(t / D) * 100}%`;
  const segments = $('#segments');
  segments.replaceChildren();
  state.segs.forEach((s, i) => {
    segments.append(el('div', {
      class: `seg ${s.removed ? 'removed' : ''} ${i === state.selected ? 'selected' : ''}`,
      style: `left:${pct(s.start)};width:${((s.end - s.start) / D) * 100}%`,
    }, el('span', {}, `${i + 1} · ${fmt(s.end - s.start)}`)));
  });
  state.segs.forEach((s, i) => {
    if (i === 0) return;
    const cut = el('div', { class: 'cut', style: `left:${pct(s.start)}`, title: 'Drag to move this cut' });
    cut.addEventListener('pointerdown', (e) => dragCut(e, cut, i));
    segments.append(cut);
  });
  renderRuler();
  movePlayhead();
}

function renderRuler() {
  const D = state.src?.duration || 0;
  const ruler = $('#ruler');
  ruler.replaceChildren();
  if (!D) return;
  const width = $('#track').clientWidth || 1;
  const steps = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find((s) => (s / D) * width >= 90) || 3600;
  for (let t = 0; t <= D; t += step) {
    ruler.append(el('div', { class: 'tick', style: `left:${(t / D) * 100}%` }, fmt(t, step < 1 ? 1 : 0)));
  }
}

function movePlayhead() {
  const D = state.src?.duration || 1;
  $('#playhead').style.left = `${(Math.min(now(), D) / D) * 100}%`;
  $('#time').textContent = `${fmt(now())} / ${fmt(state.src?.duration || 0)}`;
}

function renderParts() {
  const list = $('#parts');
  list.replaceChildren();
  state.segs.forEach((s, i) => {
    list.append(el('li', { class: `part ${s.removed ? 'removed' : ''} ${i === state.selected ? 'selected' : ''}`, onclick: () => select(i, true) },
      el('span', {}, String(i + 1)),
      el('span', { class: 'range' }, `${fmt(s.start)} – ${fmt(s.end)}`),
      el('span', { class: 'muted' }, fmt(s.end - s.start)),
      el('button', { class: 'state', title: s.removed ? 'Put this part back' : 'Remove this part',
        onclick: (e) => { e.stopPropagation(); state.selected = i; commit(Timeline.toggle(state.segs, i)); } }, s.removed ? 'Restore' : 'Remove'),
      i > 0 && el('button', { title: 'Join with the part before it',
        onclick: (e) => { e.stopPropagation(); commit(Timeline.join(state.segs, i)); } }, 'Join')));
  });
}

function renderSummary() {
  const parts = kept();
  const total = Timeline.keptLength(state.segs);
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const D = state.src?.duration || 0;
  $('#summary').textContent = !state.src ? '' : !parts.length ? 'Every part is removed. Restore at least one to export.'
    : `${mode === 'parts' ? `${parts.length} file${parts.length === 1 ? '' : 's'}` : '1 file'} · keeping ${fmt(total)}, removing ${fmt(D - total)}`;
}

// ---- timeline mouse --------------------------------------------------------

const timeAt = (clientX) => {
  const r = $('#track').getBoundingClientRect();
  return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (state.src?.duration || 0);
};

function seek(t) {
  video.currentTime = Math.max(0, Math.min(state.src.duration, t));
  movePlayhead();
}

function dragCut(event, handle, index) {
  event.stopPropagation();
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  handle.classList.add('dragging');
  let working = state.segs;
  const move = (e) => {
    working = Timeline.moveCut(state.segs, index, timeAt(e.clientX));
    const t = working[index].start;
    handle.style.left = `${(t / state.src.duration) * 100}%`;
    seek(t);
  };
  const stop = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', stop);
    handle.removeEventListener('pointercancel', stop);
    commit(working);
    renderAll();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', stop);
  handle.addEventListener('pointercancel', stop);
}

$('#track').addEventListener('pointerdown', (e) => {
  if (!state.src || e.target.closest('.cut')) return;
  const track = $('#track');
  track.setPointerCapture(e.pointerId);
  const go = (ev) => {
    const t = timeAt(ev.clientX);
    seek(t);
    const i = Timeline.indexAt(state.segs, t);
    if (i !== state.selected) { state.selected = i; renderParts(); renderTimeline(); renderTools(); }
  };
  go(e);
  const stop = () => { track.removeEventListener('pointermove', go); track.removeEventListener('pointerup', stop); };
  track.addEventListener('pointermove', go);
  track.addEventListener('pointerup', stop);
});

// ---- playback --------------------------------------------------------------

let frame = 0;
function loop() {
  if (!state.src) return;
  if (!video.paused && $('#skip').checked) {
    const next = Timeline.skipRemoved(state.segs, now());
    if (next === null) {
      video.pause();
      seek(Math.max(0, state.src.duration - 0.001));
    } else if (next !== now()) {
      video.currentTime = next;
    }
  }
  movePlayhead();
  const scroller = $('#scroller');
  const x = (now() / state.src.duration) * $('#track').clientWidth;
  if (!video.paused && (x < scroller.scrollLeft || x > scroller.scrollLeft + scroller.clientWidth)) scroller.scrollLeft = x - 40;
  frame = video.paused ? 0 : requestAnimationFrame(loop);
}

function togglePlay() {
  if (!state.src) return;
  if (video.paused) {
    video.play().catch(() => {});
  } else {
    video.pause();
  }
}

video.addEventListener('play', () => { $('#play').textContent = 'Pause'; if (!frame) frame = requestAnimationFrame(loop); });
video.addEventListener('pause', () => { $('#play').textContent = 'Play'; });
video.addEventListener('seeked', movePlayhead);
video.addEventListener('timeupdate', () => { if (video.paused) movePlayhead(); });
video.addEventListener('ended', () => { $('#play').textContent = 'Play'; });
video.addEventListener('error', () => {
  if (!state.src) return;
  $('#empty').hidden = false;
  $('#empty').replaceChildren(el('p', {}, 'This video cannot be previewed here (its format or codec is not supported by the player).'),
    el('p', { class: 'muted' }, 'Choose another video.'),
    el('button', { class: 'btn primary', onclick: openMenu }, 'Open video…'));
});

// ---- colour ----------------------------------------------------------------

function applyAdjust() {
  const v = Adjust.values(state.adjust);
  const intercept = 0.5 - 0.5 * v.contrast + v.brightness;
  for (const id of ['fr', 'fg', 'fb']) {
    $(`#${id}`).setAttribute('slope', v.contrast);
    $(`#${id}`).setAttribute('intercept', intercept);
  }
  // Vibrance in the preview is a rough stand-in: a gentle overall saturation change.
  $('#sat').setAttribute('values', Math.max(0, v.saturation * (1 + v.vibrance * 0.25)));
  renderTools();
}

function buildSliders() {
  const box = $('#sliders');
  box.replaceChildren();
  for (const [key, label] of SLIDERS) {
    const out = el('output', {}, '0');
    const input = el('input', { type: 'range', min: '-100', max: '100', step: '1', value: '0', id: `s-${key}`, 'aria-label': label });
    input.addEventListener('input', () => {
      state.adjust[key] = Number(input.value);
      out.textContent = input.value;
      applyAdjust();
    });
    input.addEventListener('dblclick', () => { input.value = '0'; input.dispatchEvent(new Event('input')); });
    box.append(el('div', { class: 'slider' }, el('label', { for: `s-${key}` }, label), out, input));
  }
}

function resetColour() {
  for (const [key] of SLIDERS) {
    const input = $(`#s-${key}`);
    input.value = '0';
    input.dispatchEvent(new Event('input'));
  }
}

// ---- opening videos --------------------------------------------------------

function setSource(info) {
  if (!info) return;
  state.src = info;
  state.segs = Timeline.whole(info.duration);
  state.selected = 0;
  state.undo = [];
  state.redo = [];
  resetColour();
  $('#title').textContent = info.name;
  document.title = `${info.name} — Video Editor`;
  $('#empty').hidden = true;
  video.src = info.url;
  video.currentTime = 0;
  // A destructive option should never silently carry over to a video the user didn't choose it for.
  $('#delete-original').checked = false;
  renderAll();
}

/** The source file is gone (deleted after export): drop back to the empty state. */
function clearSource() {
  state.src = null;
  state.segs = [];
  state.undo = [];
  state.redo = [];
  video.removeAttribute('src');
  video.load();
  $('#title').textContent = 'No video open';
  document.title = 'Video Editor';
  $('#empty').replaceChildren(
    el('p', {}, 'The original was moved to the Recycle Bin. Open another video to continue.'),
    el('button', { class: 'btn primary', onclick: openMenu }, 'Open video…'));
  $('#empty').hidden = false;
  renderAll();
}

const sure = () => !dirty() || confirm('Discard the edits on the current video?');

async function openFromLibrary(id) {
  if (!sure()) return;
  try { setSource(await window.editor.openLibrary(id)); } catch (e) { showError(e); }
}

async function openFile() {
  if (!sure()) return;
  try { setSource(await window.editor.pickFile()); } catch (e) { showError(e); }
}

function dialog(title, ...body) {
  const veil = el('div', { class: 'veil' }, el('div', { class: 'dialog', role: 'dialog', 'aria-label': title }, el('h3', {}, title), ...body));
  $('#layer').append(veil);
  return { veil, close: () => veil.remove() };
}

function showError(e) {
  const message = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const d = dialog('Something went wrong', el('p', { class: 'error' }, message),
    el('footer', {}, el('button', { class: 'btn primary', onclick: () => d.close() }, 'OK')));
}

async function openMenu() {
  let videos = [];
  try { videos = await window.editor.library(); } catch { /* library unavailable: file only */ }
  const filter = el('input', { type: 'search', placeholder: 'Search your library…', 'aria-label': 'Search your library' });
  const list = el('div', { class: 'list' });
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const rows = videos.filter((v) => v.name.toLowerCase().includes(q)).slice(0, 200);
    list.replaceChildren(...(rows.length ? rows.map((v) => el('button', { onclick: () => { d.close(); openFromLibrary(v.id); } },
      el('span', {}, v.name), el('span', { class: 'muted' }, fmt(v.durationMs / 1000, 0))))
      : [el('p', { class: 'muted' }, 'No videos found.')]));
  };
  filter.addEventListener('input', draw);
  const d = dialog('Open video', filter, list, el('footer', {},
    el('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'),
    el('button', { class: 'btn primary', onclick: () => { d.close(); openFile(); } }, 'Choose a file…')));
  d.veil.addEventListener('keydown', (e) => { if (e.key === 'Escape') d.close(); });
  draw();
  filter.focus();
}

let progressHandler = null;

// ---- encoder selection -------------------------------------------------------

/** GPU options only ever appear once the main process has confirmed they actually work. */
async function loadEncoders() {
  let options = [{ id: 'cpu', label: 'CPU (x264)' }];
  try { options = await window.editor.encoders(); } catch { /* fall back to CPU only */ }
  $('#encoder').replaceChildren(...options.map((o) => el('option', { value: o.id }, o.label)));
}

// ---- export ----------------------------------------------------------------

async function doExport() {
  if (!state.src || state.exporting || !kept().length) return;
  video.pause();
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const bar = el('i');
  const label = el('span', { class: 'muted' }, 'Choose where to save…');
  const count = el('span', { class: 'muted' });
  const status = el('div', { class: 'status' }, label, count);
  const cancel = el('button', { class: 'btn', onclick: () => window.editor.cancel() }, 'Cancel');
  const d = dialog('Exporting', status, el('div', { class: 'bar-outer' }, bar), el('footer', {}, cancel));
  state.exporting = true;
  renderTools();
  progressHandler = ({ fraction, part, parts, recovering }) => {
    bar.style.width = `${Math.round(fraction * 100)}%`;
    // Encoder startup (GPU init especially) can take a few seconds with nothing to report yet.
    label.textContent = recovering ? 'The first attempt failed — retrying with error-tolerant decoding…'
      : fraction > 0 ? `${Math.round(fraction * 100)}%` : 'Starting the encoder…';
    // Separate parts: which file is being written, out of how many (e.g. 4/10).
    count.textContent = parts ? `${part}/${parts}` : '';
  };
  try {
    const result = await window.editor.export({
      mode, fast: $('#fast').checked && !$('#fast').disabled, adjust: state.adjust,
      segments: kept(), deleteOriginal: $('#delete-original').checked, encoder: $('#encoder').value,
    });
    d.close();
    if (result.canceled) return;
    const first = result.files[0];
    const note = result.deletedOriginal ? 'The original file was moved to the Recycle Bin.'
      : result.deleteError ? `Could not delete the original: ${result.deleteError}` : '';
    const done = dialog('Export finished',
      el('p', {}, result.files.length === 1 ? `Saved ${first.split(/[\\/]/).pop()}` : `Saved ${result.files.length} files.`),
      note && el('p', { class: result.deleteError ? 'error' : 'muted' }, note),
      el('footer', {}, el('button', { class: 'btn', onclick: () => window.editor.reveal(first) }, 'Show in folder'),
        el('button', { class: 'btn primary', onclick: () => done.close() }, 'Done')));
    if (result.deletedOriginal) clearSource();
  } catch (e) {
    d.close();
    showError(e);
  } finally {
    state.exporting = false;
    progressHandler = null;
    renderTools();
  }
}

// ---- wiring ----------------------------------------------------------------

$('#open').addEventListener('click', openMenu);
$('#empty-open').addEventListener('click', openMenu);
$('#play').addEventListener('click', togglePlay);
$('#split').addEventListener('click', split);
// The round button on the playhead. The timeline would treat a press as a seek, so keep it away.
$('#cut-here').addEventListener('pointerdown', (e) => e.stopPropagation());
$('#cut-here').addEventListener('click', split);
$('#toggle').addEventListener('click', toggleSelected);
$('#trim-before').addEventListener('click', () => state.src && commit(Timeline.trimBefore(state.segs, now())));
$('#trim-after').addEventListener('click', () => state.src && commit(Timeline.trimAfter(state.segs, now())));
$('#undo').addEventListener('click', undo);
$('#redo').addEventListener('click', redo);
$('#export').addEventListener('click', doExport);
$('#reset').addEventListener('click', resetColour);
$('#skip').addEventListener('change', () => { if (!video.paused && !frame) frame = requestAnimationFrame(loop); });
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', renderSummary));
$('#zoom').addEventListener('input', (e) => {
  const scroller = $('#scroller');
  const centre = (scroller.scrollLeft + scroller.clientWidth / 2) / $('#track').clientWidth;
  state.zoom = Number(e.target.value);
  $('#track').style.width = `${state.zoom * 100}%`;
  scroller.scrollLeft = centre * $('#track').clientWidth - scroller.clientWidth / 2;
  renderRuler();
});
new ResizeObserver(() => requestAnimationFrame(renderRuler)).observe($('#scroller'));

document.addEventListener('keydown', (e) => {
  if (document.querySelector('#layer .veil')) return;
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox' && e.target.type !== 'radio') return;
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (mod && key === 'o') { e.preventDefault(); return openMenu(); }
  if (mod && key === 'e') { e.preventDefault(); return doExport(); }
  if (mod && key === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (mod && key === 'y') { e.preventDefault(); return redo(); }
  if (mod || !state.src) return;
  if (tag === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return; // the button handles it
  const step = e.shiftKey ? 5 : 1 / (state.src.fps || 30);
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  else if (key === 's') split();
  else if (e.key === 'Delete' || e.key === 'Backspace') toggleSelected();
  else if (key === 'q') commit(Timeline.trimBefore(state.segs, now()));
  else if (key === 'w') commit(Timeline.trimAfter(state.segs, now()));
  else if (e.key === 'ArrowLeft' && tag !== 'INPUT') { e.preventDefault(); seek(now() - step); }
  else if (e.key === 'ArrowRight' && tag !== 'INPUT') { e.preventDefault(); seek(now() + step); }
  else if (e.key === 'Home') seek(0);
  else if (e.key === 'End') seek(state.src.duration);
});

window.editor.onProgress((p) => progressHandler?.(p));
window.editor.onOpenRequest((id) => openFromLibrary(id));
window.editor.onSourceReady(async () => { if (!state.src) setSource(await window.editor.source()); });

buildSliders();
applyAdjust();
renderAll();
loadEncoders().then(renderTools); // may finish after renderAll(); re-apply the fast-mode disable to it
window.editor.source().then((info) => { if (info && !state.src) setSource(info); });
