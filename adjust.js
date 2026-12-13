'use strict';
// How the four sliders (-100..100) turn into filter values. Shared by the editor
// preview (browser) and the export (FFmpeg) so both read the same numbers.
(function (root) {
  const clamp = (n) => Math.max(-100, Math.min(100, Number(n) || 0));

  function values(adjust = {}) {
    const b = clamp(adjust.brightness) / 100;
    const c = clamp(adjust.contrast) / 100;
    const s = clamp(adjust.saturation) / 100;
    const v = clamp(adjust.vibrance) / 100;
    return {
      brightness: b * 0.4, // FFmpeg eq: added to every pixel, -1..1
      contrast: 1 + c * 0.5, // eq: 0.5..1.5
      saturation: 1 + s, // eq: 0..2
      vibrance: v * 2, // vibrance intensity, -2..2
    };
  }

  const isNeutral = (adjust) => ['brightness', 'contrast', 'saturation', 'vibrance']
    .every((k) => clamp(adjust?.[k]) === 0);

  /** FFmpeg video filter text, or null when nothing is adjusted. */
  function ffmpegFilter(adjust) {
    if (isNeutral(adjust)) return null;
    const v = values(adjust);
    const parts = [];
    if (clamp(adjust.brightness) || clamp(adjust.contrast) || clamp(adjust.saturation)) {
      parts.push(`eq=brightness=${v.brightness.toFixed(4)}:contrast=${v.contrast.toFixed(4)}:saturation=${v.saturation.toFixed(4)}`);
    }
    if (clamp(adjust.vibrance)) parts.push(`vibrance=intensity=${v.vibrance.toFixed(4)}`);
    return parts.join(',');
  }

  const api = { values, isNeutral, ffmpegFilter, clamp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Adjust = api;
})(typeof window !== 'undefined' ? window : globalThis);
