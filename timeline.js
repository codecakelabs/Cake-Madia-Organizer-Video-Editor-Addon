'use strict';
// The cut list. Segments always cover the whole video, end to end; each is either
// kept or removed. Pure functions: every edit returns a new array.
(function (root) {
  const MIN = 0.1; // shortest allowed segment, seconds

  const whole = (duration) => [{ start: 0, end: duration, removed: false }];

  const indexAt = (segments, time) => {
    const i = segments.findIndex((s) => time >= s.start && time < s.end);
    return i === -1 ? segments.length - 1 : i;
  };

  /** Cuts the segment under `time` in two. Returns the same array when too close to an edge. */
  function split(segments, time) {
    const i = indexAt(segments, time);
    const s = segments[i];
    if (time - s.start < MIN || s.end - time < MIN) return segments;
    return [...segments.slice(0, i), { ...s, end: time }, { ...s, start: time }, ...segments.slice(i + 1)];
  }

  const toggle = (segments, i) => segments.map((s, k) => (k === i ? { ...s, removed: !s.removed } : s));

  /** Moves the cut between segment i-1 and i (i from 1). Neighbours keep at least MIN. */
  function moveCut(segments, i, time) {
    if (i < 1 || i >= segments.length) return segments;
    const t = Math.max(segments[i - 1].start + MIN, Math.min(segments[i].end - MIN, time));
    return segments.map((s, k) => (k === i - 1 ? { ...s, end: t } : k === i ? { ...s, start: t } : s));
  }

  /** Removes everything before / after `time` (trim the start / the end). */
  function trimBefore(segments, time) {
    const cut = split(segments, time);
    return cut.map((s) => (s.end <= time + 1e-9 ? { ...s, removed: true } : s));
  }
  function trimAfter(segments, time) {
    const cut = split(segments, time);
    return cut.map((s) => (s.start >= time - 1e-9 ? { ...s, removed: true } : s));
  }

  /** Joins neighbours that share a state, so the list stays short. */
  function tidy(segments) {
    const out = [];
    for (const s of segments) {
      const last = out[out.length - 1];
      if (last && last.removed === s.removed) last.end = s.end;
      else out.push({ ...s });
    }
    return out;
  }

  /** Joins segment i with the one before it (undo a split). Takes the earlier one's state. */
  function join(segments, i) {
    if (i < 1 || i >= segments.length) return segments;
    return [...segments.slice(0, i - 1), { ...segments[i - 1], end: segments[i].end }, ...segments.slice(i + 1)];
  }

  const kept = (segments) => segments.filter((s) => !s.removed).map(({ start, end }) => ({ start, end }));
  const keptLength = (segments) => kept(segments).reduce((sum, s) => sum + s.end - s.start, 0);

  /** Where playback should be: the same time if kept, else the start of the next kept part. */
  function skipRemoved(segments, time) {
    const i = indexAt(segments, time);
    if (!segments[i].removed) return time;
    const next = segments.slice(i + 1).find((s) => !s.removed);
    return next ? next.start : null; // null: nothing left to play
  }

  const api = { MIN, whole, indexAt, split, toggle, moveCut, trimBefore, trimAfter, tidy, join, kept, keptLength, skipRemoved };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Timeline = api;
})(typeof window !== 'undefined' ? window : globalThis);
