'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const T = require('./timeline');
const Adjust = require('./adjust');
const { startExport, cleanSegments, coalesce, partName, videoEncoderArgs, mergedArgs, partArgs, copyArgs } = require('./export');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const hasFfmpeg = (() => { try { execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('timeline: split, remove, move a cut, trim, join', () => {
  let s = T.whole(60);
  s = T.split(s, 10);
  s = T.split(s, 20);
  assert.deepEqual(s.map((x) => [x.start, x.end]), [[0, 10], [10, 20], [20, 60]]);
  assert.strictEqual(T.split(s, 10.02), s, 'too close to an edge');
  s = T.toggle(s, 1);
  assert.deepEqual(T.kept(s), [{ start: 0, end: 10 }, { start: 20, end: 60 }]);
  assert.strictEqual(T.keptLength(s), 50);
  s = T.moveCut(s, 1, 14);
  assert.deepEqual([s[0].end, s[1].start], [14, 14]);
  assert.strictEqual(T.moveCut(s, 1, 999)[1].start, 19.9, 'neighbours keep a minimum length');
  assert.strictEqual(T.skipRemoved(s, 15), 20);
  assert.strictEqual(T.skipRemoved(s, 5), 5);
  const tail = T.trimAfter(T.whole(30), 25);
  assert.deepEqual(T.kept(tail), [{ start: 0, end: 25 }]);
  const head = T.trimBefore(T.whole(30), 5);
  assert.deepEqual(T.kept(head), [{ start: 5, end: 30 }]);
  assert.strictEqual(T.skipRemoved(tail, 27), null);
  assert.strictEqual(T.join(T.split(T.whole(10), 5), 1).length, 1);
});

test('adjust: neutral is no filter, values map to FFmpeg', () => {
  assert.strictEqual(Adjust.ffmpegFilter({}), null);
  const f = Adjust.ffmpegFilter({ brightness: 50, contrast: -20, saturation: 100, vibrance: 25 });
  assert.match(f, /^eq=brightness=0\.2000:contrast=0\.9000:saturation=2\.0000,vibrance=intensity=0\.5000$/);
  assert.strictEqual(Adjust.ffmpegFilter({ vibrance: 10 }), 'vibrance=intensity=0.2000');
});

test('videoEncoderArgs: picks the right codec, with a GPU index for nvenc', () => {
  assert.deepEqual(videoEncoderArgs(undefined), ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p']);
  assert.deepEqual(videoEncoderArgs('cpu'), videoEncoderArgs(undefined));
  assert.match(videoEncoderArgs('nvenc').join(' '), /^-c:v h264_nvenc /);
  assert.ok(!videoEncoderArgs('nvenc').includes('-gpu'), 'no -gpu flag with a single, unindexed GPU');
  assert.deepEqual(videoEncoderArgs('nvenc:1').slice(-2), ['-gpu', '1']);
  assert.match(videoEncoderArgs('qsv').join(' '), /^-c:v h264_qsv /);
  assert.match(videoEncoderArgs('amf').join(' '), /^-c:v h264_amf /);
});

test('recovery flags only appear when asked for, on the input side', () => {
  const merged = { source: 'in.mp4', hasAudio: true, segments: [{ start: 0, end: 1 }], adjust: {}, out: 'out.mp4' };
  assert.ok(!mergedArgs(merged).includes('-err_detect'));
  const recovered = mergedArgs({ ...merged, recover: true });
  assert.ok(recovered.slice(0, recovered.indexOf('-i')).includes('-err_detect'), 'recovery flags precede -i');
  const part = { source: 'in.mp4', hasAudio: true, segment: { start: 0, end: 1 }, adjust: {}, out: 'out.mp4' };
  assert.ok(!partArgs(part).includes('-err_detect'));
  assert.ok(partArgs({ ...part, recover: true }).includes('-err_detect'));
  const copy = { source: 'in.mp4', segment: { start: 0, end: 1 }, out: 'out.mp4' };
  assert.ok(!copyArgs(copy).includes('-err_detect'));
  assert.ok(copyArgs({ ...copy, recover: true }).includes('-err_detect'));
});

test('export retries once with recovery flags, then reports clearly if a file truly cannot be read',
  { skip: !hasFfmpeg }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmo-ve-bad-'));
    try {
      const source = path.join(dir, 'broken.mp4');
      fs.writeFileSync(source, 'this is not a video file');
      const out = path.join(dir, 'out.mp4');
      const seen = [];
      await assert.rejects(
        startExport({
          ffmpeg: FFMPEG, source, duration: 2, hasAudio: false, segments: [{ start: 0, end: 2 }],
          adjust: {}, mode: 'merged', outputs: out, onProgress: (p) => seen.push(p),
        }).done,
        /may be damaged/,
      );
      assert.ok(seen.some((p) => p.recovering), 'a recovery attempt was made');
      assert.ok(!fs.existsSync(out), 'no partial/broken output left behind');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

test('export refuses bad segments', () => {
  assert.throws(() => cleanSegments([], 10), /Nothing/);
  assert.throws(() => cleanSegments([{ start: 5, end: 3 }], 10), /invalid/);
  assert.throws(() => cleanSegments([{ start: 0, end: 20 }], 10), /invalid/);
  assert.throws(() => cleanSegments([{ start: 0, end: 5 }, { start: 4, end: 8 }], 10), /overlap/);
  assert.deepEqual(coalesce([{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 6, end: 7 }]), [{ start: 0, end: 4 }, { start: 6, end: 7 }]);
});

const duration = (file) => Number(execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString());
const streams = (file) => execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).toString().trim().split(/\s+/);

test('export with FFmpeg: merged, parts, fast copy, colour, cancel', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmo-ve-'));
  try {
    const source = path.join(dir, 'src.mp4');
    execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-g', '25', '-pix_fmt', 'yuv420p', '-shortest', source]);
    const segments = [{ start: 1, end: 3 }, { start: 6, end: 9 }]; // 2 s + 3 s, a gap in the middle
    const base = { ffmpeg: FFMPEG, source, duration: 10, hasAudio: true, segments, adjust: {} };
    const seen = [];

    // Merged: one file, the middle removed.
    const merged = path.join(dir, 'merged.mp4');
    let r = await startExport({ ...base, mode: 'merged', outputs: merged, onProgress: (p) => seen.push(p) }).done;
    assert.deepEqual(r.files, [merged]);
    assert.ok(Math.abs(duration(merged) - 5) < 0.3, `merged length ${duration(merged)}`);
    assert.deepEqual(streams(merged).sort(), ['audio', 'video']);
    assert.strictEqual(seen.at(-1).fraction, 1);
    assert.strictEqual(seen.at(-1).parts, 0, 'no file count when merged');
    assert.ok(!fs.readdirSync(dir).some((f) => f.includes('cmo-tmp')), 'no temporary files left');

    // Parts: one file each.
    const taken = new Set();
    const counted = [];
    r = await startExport({ ...base, mode: 'parts', outputs: (i) => partName(dir, 'src', '.mp4', i, taken), onProgress: (p) => counted.push(p) }).done;
    assert.strictEqual(r.files.length, 2);
    assert.ok(Math.abs(duration(r.files[0]) - 2) < 0.3 && Math.abs(duration(r.files[1]) - 3) < 0.3);
    assert.deepEqual(counted.at(-1), { fraction: 1, part: 2, parts: 2 });

    // Colour changes still produce a valid, same-length video.
    const colour = path.join(dir, 'colour.mp4');
    r = await startExport({ ...base, mode: 'merged', adjust: { brightness: 30, contrast: 20, saturation: -40, vibrance: 50 }, outputs: colour }).done;
    assert.ok(Math.abs(duration(colour) - 5) < 0.3);

    // Fast copy, merged: keyframes are every second, so cuts are close.
    const fast = path.join(dir, 'fast.mp4');
    r = await startExport({ ...base, mode: 'merged', fast: true, outputs: fast }).done;
    assert.ok(Math.abs(duration(fast) - 5) < 1.2, `fast length ${duration(fast)}`);

    // Video without audio.
    const silent = path.join(dir, 'silent.mp4');
    execFileSync(FFMPEG, ['-v', 'error', '-i', source, '-an', '-c:v', 'copy', silent]);
    const quiet = path.join(dir, 'quiet.mp4');
    await startExport({ ...base, source: silent, hasAudio: false, mode: 'merged', outputs: quiet }).done;
    assert.deepEqual(streams(quiet), ['video']);

    // Cancel leaves nothing behind.
    const never = path.join(dir, 'never.mp4');
    const job = startExport({ ...base, segments: [{ start: 0, end: 10 }], mode: 'merged', outputs: never });
    job.cancel();
    assert.deepEqual(await job.done, { canceled: true });
    assert.ok(!fs.existsSync(never));
    assert.ok(!fs.readdirSync(dir).some((f) => f.includes('cmo-tmp')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
