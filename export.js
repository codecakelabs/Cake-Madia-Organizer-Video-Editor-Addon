'use strict';
// Cuts, adjusts and joins video with FFmpeg. Always argument arrays, never a shell.
// No Electron imports, so it can be tested on its own.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ffmpegFilter } = require('./adjust');

const MAX_SEGMENTS = 500;
const MIN_LENGTH = 0.05; // seconds

/** Kept ranges, sorted, checked against the real duration. Throws on anything odd. */
function cleanSegments(segments, duration) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('Nothing is selected to keep.');
  if (segments.length > MAX_SEGMENTS) throw new Error(`Too many parts (the limit is ${MAX_SEGMENTS}).`);
  const out = segments.map((s) => ({ start: Number(s.start), end: Number(s.end) })).sort((a, b) => a.start - b.start);
  let previousEnd = 0;
  for (const s of out) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end > duration + 0.5 || s.end - s.start < MIN_LENGTH) {
      throw new Error('A part has an invalid start or end time.');
    }
    if (s.start < previousEnd - 0.001) throw new Error('Parts overlap.');
    previousEnd = s.end;
  }
  return out.map((s) => ({ start: s.start, end: Math.min(s.end, duration) }));
}

/** Kept ranges that touch are one continuous piece: no need to cut between them. */
function coalesce(segments) {
  const out = [];
  for (const s of segments) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < 0.002) last.end = s.end;
    else out.push({ ...s });
  }
  return out;
}

const t = (n) => n.toFixed(3);
const AUDIO = ['-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'];
// Tolerant demux/decode: skip bad packets and fix broken timestamps instead of giving up.
// Only used on a retry, after a first attempt with normal (strict) flags has failed.
const RECOVERY_FLAGS = ['-err_detect', 'ignore_err', '-fflags', '+discardcorrupt+genpts'];

/** CPU (libx264) is the default and the only option guaranteed to work everywhere. GPU choices
 * are only ever offered after `detectEncoders` has actually confirmed they work (see index.js). */
function videoEncoderArgs(choice) {
  const [kind, gpu] = String(choice || 'cpu').split(':');
  if (kind === 'nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '20', '-b:v', '0',
      '-pix_fmt', 'yuv420p', ...(gpu !== undefined ? ['-gpu', gpu] : [])];
  }
  if (kind === 'qsv') return ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '20', '-pix_fmt', 'yuv420p'];
  if (kind === 'amf') return ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20', '-qp_b', '20', '-pix_fmt', 'yuv420p'];
  return ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p'];
}
const encoderArgs = (choice) => [...videoEncoderArgs(choice), ...AUDIO];

/**
 * One re-encoded file holding every kept range, in order. Each range gets its own input with
 * fast, input-side `-ss`/`-t` seeking (like `partArgs`), rather than one input decoded from the
 * start and cut with a `trim` filter. For a long source — hours of footage is normal for this
 * app — decoding everything before a late-starting kept range, especially with a CPU-heavy codec
 * like AV1, can easily take longer than the encoder-stall watchdog allows, with zero progress
 * output the whole time; it looks exactly like a hang even though nothing is actually stuck.
 */
function mergedArgs({ source, hasAudio, segments, adjust, encoder, recover, out }) {
  const inputArgs = [];
  const chains = [];
  const labels = [];
  segments.forEach((s, i) => {
    inputArgs.push('-ss', t(s.start), '-t', t(s.end - s.start), ...(recover ? RECOVERY_FLAGS : []), '-i', source);
    chains.push(`[${i}:v:0]setpts=PTS-STARTPTS[v${i}]`);
    labels.push(`[v${i}]`);
    if (hasAudio) {
      chains.push(`[${i}:a:0]asetpts=PTS-STARTPTS[a${i}]`);
      labels.push(`[a${i}]`);
    }
  });
  const colour = ffmpegFilter(adjust);
  chains.push(`${labels.join('')}concat=n=${segments.length}:v=1:a=${hasAudio ? 1 : 0}[vj]${hasAudio ? '[a]' : ''}`);
  chains.push(`[vj]${colour || 'null'}[v]`);
  return [...inputArgs, '-filter_complex', chains.join(';'), '-map', '[v]',
    ...(hasAudio ? ['-map', '[a]'] : []), ...encoderArgs(encoder), out];
}

/** One re-encoded file for a single range. */
function partArgs({ source, hasAudio, segment, adjust, encoder, recover, out }) {
  const colour = ffmpegFilter(adjust);
  return ['-ss', t(segment.start), '-t', t(segment.end - segment.start), ...(recover ? RECOVERY_FLAGS : []), '-i', source,
    '-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0'] : []), ...(colour ? ['-vf', colour] : []), ...encoderArgs(encoder), out];
}

/** Stream copy: instant and lossless, but cuts land on the nearest keyframe. */
function copyArgs({ source, segment, recover, out }) {
  return ['-ss', t(segment.start), '-to', t(segment.end), ...(recover ? RECOVERY_FLAGS : []), '-i', source, '-map', '0:v:0', '-map', '0:a:0?',
    '-c', 'copy', '-avoid_negative_ts', 'make_zero', out];
}

const listLine = (file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;

/**
 * Starts an export. `outputs` is one path (merged) or a function index -> path (parts).
 * Returns { done, cancel }. `done` resolves to { files } or { canceled: true }.
 */
function startExport({ ffmpeg, source, duration, hasAudio, segments, adjust, mode, fast, encoder, outputs, onProgress = () => {} }) {
  const kept = cleanSegments(segments, duration);
  if (mode !== 'merged' && mode !== 'parts') throw new Error('Unknown export mode.');
  const copy = Boolean(fast) && !ffmpegFilter(adjust);
  const pieces = mode === 'merged' ? coalesce(kept) : kept;
  const total = pieces.reduce((sum, s) => sum + (s.end - s.start), 0);

  let child = null;
  let canceled = false;
  let part = 0; // which file of a separate-parts export is being written (1-based)
  const parts = mode === 'parts' ? pieces.length : 0;
  const report = (fraction) => onProgress({ fraction, part, parts });
  const made = []; // temporary files, removed if anything goes wrong
  // A unique suffix per attempt: a file a killed/stalled encoder process still has locked
  // (e.g. a GPU driver releasing its handle slowly) must never collide with a later retry.
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const temp = (file) => {
    const ext = path.extname(file);
    const tmp = `${file.slice(0, -ext.length || undefined)}.cmo-tmp-${runId}${ext}`;
    made.push(tmp);
    return tmp;
  };

  // A GPU encoder can hang during initialization on some driver/hybrid-GPU setups, producing
  // no output at all. Kill it and report a clear, actionable error instead of waiting forever.
  const STALL_MS = 30000;
  const gpuHint = String(encoder || 'cpu').split(':')[0] !== 'cpu'
    ? ' This can happen with a GPU encoder on some systems — try CPU (x264), or a different GPU if more than one is available.'
    : '';

  /** Runs FFmpeg; `weight` seconds of output are reported as progress from `base`. */
  const run = (args, base, weight) => new Promise((resolve, reject) => {
    child = spawn(ffmpeg, ['-v', 'error', '-y', '-nostdin', '-progress', 'pipe:1', '-nostats', ...args], { windowsHide: true });
    let errors = '';
    let buffer = '';
    let lastActivity = Date.now();
    const watchdog = setInterval(() => {
      if (canceled) return clearInterval(watchdog);
      if (Date.now() - lastActivity < STALL_MS) return;
      clearInterval(watchdog);
      child?.kill();
      reject(new Error(`The encoder stopped responding.${gpuHint}`));
    }, 2000);
    child.stdout.on('data', (chunk) => {
      lastActivity = Date.now();
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m) report(Math.min(1, (base + Math.min(weight, Number(m[1]) / 1e6)) / total));
      }
    });
    child.stderr.on('data', (chunk) => { lastActivity = Date.now(); errors = (errors + chunk).slice(-1500); });
    child.on('error', (e) => { clearInterval(watchdog); reject(new Error(e.code === 'ENOENT' ? 'FFmpeg was not found. Install it or set FFMPEG_PATH.' : e.message)); });
    child.on('close', (code) => {
      clearInterval(watchdog);
      child = null;
      if (canceled) resolve();
      else if (code === 0) resolve();
      else reject(new Error(errors.trim().split('\n').slice(-3).join('\n') || `FFmpeg stopped with code ${code}.`));
    });
  });

  /**
   * Runs `buildArgs(false)`; on any real failure (not a cancel) tries once more with
   * `buildArgs(true)` — tolerant decode flags, for a source file that may be damaged. This
   * includes a stall: a hang can look identical across CPU and every GPU encoder when the
   * actual problem is the decoder getting stuck on malformed input, not the encoder itself.
   * If the retry still fails, the error says so plainly instead of leaving the normal failure
   * message, which would otherwise look identical to any other export error.
   */
  async function runWithRecovery(buildArgs, base, weight) {
    try {
      await run(buildArgs(false), base, weight);
    } catch (e) {
      if (canceled) throw e;
      report(base / total);
      onProgress({ fraction: base / total, part, parts, recovering: true });
      try {
        await run(buildArgs(true), base, weight);
      } catch {
        if (canceled) return;
        throw new Error(`${e.message}\n\nThis video may be damaged: a second attempt with error-tolerant decoding was also unable to finish.`);
      }
    }
  }

  const finish = (files) => {
    for (const [tmp, final] of files) {
      fs.rmSync(final, { force: true });
      fs.renameSync(tmp, final);
    }
    return { files: files.map(([, final]) => final) };
  };

  async function work() {
    if (mode === 'parts') {
      const files = [];
      let base = 0;
      for (let i = 0; i < pieces.length && !canceled; i++) {
        part = i + 1;
        report(base / total);
        const final = outputs(i);
        const tmp = temp(final);
        const segment = pieces[i];
        await runWithRecovery(
          (recover) => (copy ? copyArgs({ source, segment, recover, out: tmp }) : partArgs({ source, hasAudio, segment, adjust, encoder, recover, out: tmp })),
          base, segment.end - segment.start);
        base += segment.end - segment.start;
        files.push([tmp, final]);
      }
      return canceled ? { canceled: true } : finish(files);
    }

    const final = outputs;
    const tmp = temp(final);
    if (!copy) {
      await runWithRecovery((recover) => mergedArgs({ source, hasAudio, segments: pieces, adjust, encoder, recover, out: tmp }), 0, total);
      return canceled ? { canceled: true } : finish([[tmp, final]]);
    }
    // Copy-and-join: cut each range, then join the pieces without re-encoding.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmo-edit-'));
    try {
      const ext = path.extname(final);
      const cuts = [];
      let base = 0;
      for (let i = 0; i < pieces.length && !canceled; i++) {
        const out = path.join(dir, `${i}${ext}`);
        await runWithRecovery((recover) => copyArgs({ source, segment: pieces[i], recover, out }), base, pieces[i].end - pieces[i].start);
        base += pieces[i].end - pieces[i].start;
        cuts.push(out);
      }
      if (canceled) return { canceled: true };
      const list = path.join(dir, 'list.txt');
      fs.writeFileSync(list, cuts.map(listLine).join('\n'));
      await run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', tmp], total, 0);
      return canceled ? { canceled: true } : finish([[tmp, final]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const done = work().then((result) => {
    if (!result.canceled) report(1);
    return result;
  }).finally(() => {
    // A failed cleanup (e.g. a just-killed encoder still releasing its file lock) must never
    // replace the real export error with an unrelated one — Promise.finally() would otherwise
    // let a thrown error here override whatever `work()` actually settled with.
    for (const tmp of made) { try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort; a leftover temp file is harmless */ } }
  });

  return { done, cancel() { canceled = true; child?.kill(); } };
}

/** `name - part 2.mp4` beside the chosen folder, never replacing an existing file. */
function partName(dir, base, ext, index, taken = new Set()) {
  let n = 0;
  for (;;) {
    const file = path.join(dir, `${base} - part ${index + 1}${n ? ` (${n})` : ''}${ext}`);
    if (!fs.existsSync(file) && !taken.has(file)) { taken.add(file); return file; }
    n++;
  }
}

module.exports = { startExport, cleanSegments, coalesce, mergedArgs, partArgs, copyArgs, partName, videoEncoderArgs, MIN_LENGTH };
