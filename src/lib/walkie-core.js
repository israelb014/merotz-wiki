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


// ---------------- live push-to-talk (WebRTC mesh + streaming fallback) ----------------
export const LIVE = {
  // free public STUN only (no TURN account): peers behind strict NATs fall back to streaming over the room channel
  STUN: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'],
  CONNECT_MS: 6_000,      // WebRTC must connect within 6 s, otherwise that peer gets the streaming fallback
  SLICE_MS: 250,          // MediaRecorder timeslice for streaming
  STREAM_PART: 6_000,     // max base64 characters per stream message
  SEND_RATE: 10,          // voice messages per second from this device (the client allows 20 broadcasts/s in total)
  SEND_BURST: 14,
  RECV_RATE: 14,          // stream messages per second accepted from one sender
  GAP_MS: 700,            // a missing stream chunk is waited for this long, then skipped
  BACKLOG_MS: 3_000,      // a sender that falls this far behind drops the rest of the press
  RETRY_MS: [1_500, 4_000, 10_000, 20_000],
  ICE_BATCH_MS: 120,      // ICE candidates are batched per peer to save broadcasts
  MAX_SDP: 16_000,
  MAX_CANDS: 24,
  CATCHUP_S: 1.2,         // receiver jumps ahead when its stream buffer lags more than this
};

/** Exactly one side of each pair makes the WebRTC offer (no glare): the lower id. */
export function shouldOffer(myId, peerId) { return String(myId) < String(peerId); }

const SIGNAL_KINDS = new Set(['offer', 'answer', 'ice', 'reset']);
/** Signaling message addressed to me and well-formed (offer/answer SDP, a batch of ICE candidates, or a reset request). */
export function validSignal(m, myId) {
  if (!m || typeof m !== 'object' || m.to !== myId || typeof m.from !== 'string' || m.from === myId) return false;
  if (!SIGNAL_KINDS.has(m.kind) || typeof m.cid !== 'string' || !m.cid || m.cid.length > 24) return false;
  if (m.kind === 'offer' || m.kind === 'answer') return typeof m.sdp === 'string' && m.sdp.length > 0 && m.sdp.length <= LIVE.MAX_SDP;
  if (m.kind === 'ice') {
    return Array.isArray(m.cands) && m.cands.length > 0 && m.cands.length <= LIVE.MAX_CANDS
      && m.cands.every((c) => c && typeof c === 'object' && typeof c.candidate === 'string' && c.candidate.length <= 1000);
  }
  return true; // reset
}

/**
 * How live audio reaches one peer right now.
 *  rtc        – WebRTC connected (lowest latency)
 *  connecting – WebRTC still trying (< 6 s): presses are streamed meanwhile, so nothing is lost
 *  stream     – WebRTC failed / timed out: live chunks over the room channel (MediaSource on the receiver)
 *  clip       – the peer cannot play streams (or is an older app): the press is sent as one clip on release
 *  none       – no way to send audio from this device
 */
export function peerMode({ rtc = 'none', since = 0, now = Date.now(), force = null, canStream = true, canClip = true, peerMse = null } = {}) {
  if (force === 'clip') return canClip ? 'clip' : 'none';
  if (force === 'stream') return canStream && peerMse ? 'stream' : canClip ? 'clip' : 'none';
  if (rtc === 'connected') return 'rtc';
  const live = canStream && peerMse === true;
  const fallback = live ? 'stream' : canClip ? 'clip' : 'none';
  if (rtc !== 'failed' && rtc !== 'none' && now - since < LIVE.CONNECT_MS) return fallback === 'none' ? 'none' : 'connecting';
  return fallback;
}
/** What a press sends to a peer in a given mode ('connecting' streams meanwhile when it can). */
export function pressTarget(mode, { peerMse = null, canStream = true } = {}) {
  if (mode === 'rtc') return 'rtc';
  if (mode === 'stream') return 'stream';
  if (mode === 'connecting') return canStream && peerMse === true ? 'stream' : 'clip';
  if (mode === 'clip') return 'clip';
  return 'none';
}

/** Split a string into parts of at most `max` characters (always at least one part). */
export function chunkString(s, max) {
  const out = [];
  for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
  return out.length ? out : [''];
}

/**
 * Orders live stream messages per (sender, stream id). Messages: {sid, seq, data?, mime?, end?}.
 * Emits events in byte order: start (with mime) → data… → end. A stream whose first chunk (the codec header) is lost
 * is dropped; a later missing chunk is waited for GAP_MS and then skipped. Duplicates and stale chunks are ignored.
 */
export class StreamSequencer {
  constructor({ gapMs = LIVE.GAP_MS, maxBuffered = 64 } = {}) { this.gapMs = gapMs; this.maxBuffered = maxBuffered; this.streams = new Map(); this.done = new Map(); }
  push(from, m, now = Date.now()) {
    if (!m || typeof m.sid !== 'string' || !m.sid || m.sid.length > 24 || !Number.isInteger(m.seq) || m.seq < 0 || m.seq > 100_000) return [];
    if (!m.end && typeof m.data !== 'string') return [];
    const key = `${from}|${m.sid}`;
    if (this.done.has(key)) return [];
    const ev = [];
    // a new stream from the same sender ends the previous one
    for (const [k, s] of this.streams) if (s.from === from && k !== key) { this.streams.delete(k); this.done.set(k, now); if (s.started) ev.push({ from, sid: s.sid, kind: 'end' }); }
    let s = this.streams.get(key);
    if (!s) { s = { from, sid: m.sid, next: 0, buf: new Map(), endSeq: null, mime: null, started: false, waitSince: now }; this.streams.set(key, s); }
    if (m.seq < s.next || s.buf.has(m.seq)) return ev;
    if (m.end) s.endSeq = m.seq; else s.buf.set(m.seq, m);
    if (m.seq === 0 && typeof m.mime === 'string') s.mime = m.mime.slice(0, 80);
    if (s.buf.size > this.maxBuffered) { this._drop(key, s, ev, now); return ev; }
    this._drain(key, s, ev, now);
    return ev;
  }
  _drain(key, s, ev, now) {
    while (s.buf.has(s.next)) {
      const c = s.buf.get(s.next); s.buf.delete(s.next);
      if (!s.started) { s.started = true; ev.push({ from: s.from, sid: s.sid, kind: 'start', mime: s.mime || c.mime || '' }); }
      ev.push({ from: s.from, sid: s.sid, kind: 'data', seq: s.next, data: c.data });
      s.next++; s.waitSince = now;
    }
    if (s.endSeq !== null && s.next >= s.endSeq) { this.streams.delete(key); this.done.set(key, now); if (s.started) ev.push({ from: s.from, sid: s.sid, kind: 'end' }); }
  }
  _drop(key, s, ev, now) { this.streams.delete(key); this.done.set(key, now); ev.push({ from: s.from, sid: s.sid, kind: s.started ? 'end' : 'drop' }); }
  /** Called periodically: skip chunks that never arrived, drop streams that never started. */
  tick(now = Date.now()) {
    const ev = [];
    for (const [key, s] of [...this.streams]) {
      if (now - s.waitSince < this.gapMs) continue;
      if (!s.started) { this._drop(key, s, ev, now); continue; }
      const pending = [...s.buf.keys()].sort((a, b) => a - b);
      if (pending.length) { s.next = pending[0]; this._drain(key, s, ev, now); } else if (s.endSeq !== null) { s.next = s.endSeq; this._drain(key, s, ev, now); } else if (now - s.waitSince > 4 * this.gapMs) this._drop(key, s, ev, now);
    }
    for (const [k, t] of this.done) if (now - t > 60_000) this.done.delete(k);
    return ev;
  }
  clear() { this.streams.clear(); this.done.clear(); }
}

/** Token bucket: at most `rate` per second with bursts up to `burst`. */
export class TokenBucket {
  constructor(rate, burst = rate) { this.rate = rate; this.burst = burst; this.tokens = burst; this.at = null; }
  _fill(now) { if (this.at === null) this.at = now; this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate); this.at = now; }
  take(now = Date.now()) { this._fill(now); if (this.tokens >= 1) { this.tokens -= 1; return true; } return false; }
  /** ms until a token is available */
  wait(now = Date.now()) { this._fill(now); return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rate) * 1000); }
}
