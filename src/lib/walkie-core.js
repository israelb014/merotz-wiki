// Pure walkie-talkie helpers (no browser/app imports) – unit tested in tests/unit/walkie.test.mjs.
export const VOICE = {
  MIN_MS: 400,          // shorter presses are cancelled silently
  MAX_MS: 15_000,       // auto-send at 15 s
  CHUNK: 32 * 1024,     // base64 characters per broadcast part
  ASSEMBLY_MS: 5_000,   // incomplete clips are dropped after 5 s
  CLIP_GAP_MS: 2_000,   // at most one clip every 2 s per player
  REACT_GAP_MS: 1_000,  // at most one reaction per second per player
  BITRATE: 24_000,
};
export const REACTIONS = ['😂', '🔥', '😱', '👏', '🤯', '🐢'];

// ---------------- pure helpers (unit tested in tests/unit/walkie.test.mjs) ----------------

/** Split a base64 string into broadcast parts. */
export function splitClip(b64, { clipId, mime, max = VOICE.CHUNK, durationMs = 0 }) {
  const total = Math.max(1, Math.ceil(b64.length / max));
  const parts = [];
  for (let i = 0; i < total; i++) parts.push({ clipId, idx: i, total, mime, dur: durationMs, data: b64.slice(i * max, (i + 1) * max) });
  return parts;
}

/** Reassembles parts per (sender, clipId); incomplete clips expire after `timeoutMs`. */
export class Reassembler {
  constructor({ timeoutMs = VOICE.ASSEMBLY_MS, maxParts = 64, maxChars = 2_000_000 } = {}) {
    this.timeoutMs = timeoutMs; this.maxParts = maxParts; this.maxChars = maxChars;
    this.pending = new Map(); // key -> {parts:[], got, total, mime, from, clipId, first, chars}
    this.rejected = new Map(); // key -> time: late parts of a dropped clip are ignored
    this.dropped = 0;
  }
  /** Returns the complete clip {from, clipId, mime, data, dur} or null. */
  add(from, p, now = Date.now()) {
    this.prune(now);
    if (!p || typeof p.clipId !== 'string' || !Number.isInteger(p.idx) || !Number.isInteger(p.total) || typeof p.data !== 'string') return null;
    if (p.total < 1 || p.total > this.maxParts || p.idx < 0 || p.idx >= p.total) return null;
    const key = `${from}|${p.clipId}`;
    if (this.rejected.has(key)) return null;
    let e = this.pending.get(key);
    if (!e) { e = { parts: new Array(p.total), got: 0, total: p.total, mime: String(p.mime || ''), dur: Number(p.dur) || 0, from, clipId: p.clipId, first: now, chars: 0 }; this.pending.set(key, e); }
    if (e.total !== p.total || e.parts[p.idx] !== undefined) return null;
    e.parts[p.idx] = p.data; e.got++; e.chars += p.data.length;
    if (e.chars > this.maxChars) { this.pending.delete(key); this.rejected.set(key, now); this.dropped++; return null; }
    if (e.got < e.total) return null;
    this.pending.delete(key);
    return { from, clipId: e.clipId, mime: e.mime, dur: e.dur, data: e.parts.join('') };
  }
  prune(now = Date.now()) {
    for (const [k, e] of this.pending) if (now - e.first > this.timeoutMs) { this.pending.delete(k); this.rejected.set(k, now); this.dropped++; }
    for (const [k, t] of this.rejected) if (now - t > 4 * this.timeoutMs) this.rejected.delete(k);
  }
  clear() { this.pending.clear(); this.rejected.clear(); }
}

/** Per-key minimum interval limiter. */
export class RateLimiter {
  constructor(gapMs) { this.gapMs = gapMs; this.last = new Map(); }
  allow(key, now = Date.now()) {
    const t = this.last.get(key);
    if (t !== undefined && now - t < this.gapMs) return false;
    this.last.set(key, now);
    return true;
  }
}

export function pickMime(MR = globalThis.MediaRecorder) {
  if (!MR) return null;
  for (const m of ['audio/webm;codecs=opus', 'audio/mp4']) { try { if (MR.isTypeSupported?.(m)) return m; } catch {} }
  return null;
}

