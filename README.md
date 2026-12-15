# Cake Media Organizer - Video Editor

Extension for Cake Media Organizer. Adds a scissors button to the left rail that opens the editor in its own window.

- **Trim and cut**: split at the playhead, remove or restore any part (start, end or middle), drag a cut to adjust it, undo/redo.
- **Export**: one merged video, or one file per kept part. Optional fast mode (no re-encode, cuts snap to keyframes).
- **Encoder**: dropdown next to the Export button — CPU (x264) or a detected GPU encoder (NVIDIA NVENC, Intel Quick Sync, AMD AMF). Only encoders actually confirmed to work are listed; with more than one NVIDIA GPU, each appears as its own option by name. Ignored in fast mode, which never re-encodes.
- **Colour**: brightness, contrast, saturation, vibrance (exported with FFmpeg; the preview approximates vibrance).
- Never overwrites the original; needs `ffmpeg` and `ffprobe` (same as the app).
- Merged exports seek into the source per kept range (like separate-parts exports already did), rather than decoding from the start — important for long recordings or CPU-heavy codecs like AV1, where decoding everything before a late-starting range could otherwise take longer than the stall watchdog allows and look like a hang.
- If an export fails or stalls, it's automatically retried once with error-tolerant decode flags, for a source file that may be damaged. If that also fails, the error says so plainly.
- Optional **"Delete original video after export"** toggle: once export finishes successfully, moves the source file to the Recycle Bin and removes it from the library list (when opened from the library) instead of leaving it to show as "missing". Off by default, and resets whenever a new video is opened.

Keys: Space play, S split, Delete remove/restore, Q/W trim start/end, arrows step, Ctrl+Z / Ctrl+Y, Ctrl+O, Ctrl+E.

Install by pushing this folder to the repository named in the app's catalog (`src/main/extensions.js`), then Rail > Extensions > Install.

    node --test test.js
