// "Walkie-talkie" voice clips + emoji reactions for rooms.
// Everything travels over the room's existing Realtime Broadcast channel (no tables, no storage).
// Voice clips are never stored: they are reassembled in memory, played once and dropped.
import { reportCaught } from './crash.js';

import { VOICE, REACTIONS, splitClip, Reassembler, RateLimiter, pickMime } from './walkie-core.js';
export { VOICE, REACTIONS, splitClip, Reassembler, RateLimiter, pickMime };
const PLAY_KEY = 'mw-voice-play';

const blobToB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: mime || 'audio/webm' });
}

// Short "click" via Web Audio (no audio files).
let actx = null;
export function clickSound(up = false) {
  try {
    const C = window.AudioContext || window.webkitAudioContext; if (!C) return;
    actx ||= new C(); if (actx.state === 'suspended') actx.resume();
    const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime;
    o.type = 'square'; o.frequency.setValueAtTime(up ? 1400 : 1800, t);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.05, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    o.connect(g).connect(actx.destination); o.start(t); o.stop(t + 0.06);
  } catch {}
}

// ---------------- per-room engine ----------------
const engines = new WeakMap();

/** The walkie engine of a room (created once, destroyed when the room is left). */
export function walkieFor(room) {
  if (!engines.has(room)) engines.set(room, new Walkie(room));
  return engines.get(room);
}

// test / diagnostics hook: metadata only, never audio data
const diag = (typeof window !== 'undefined' && (window.__mwVoice ||= { sent: [], played: [], dropped: 0, rejected: 0 })) || null;
const log = (k, v) => { if (diag) { diag[k].push(v); if (diag[k].length > 30) diag[k].shift(); } };

export class Walkie {
  constructor(room) {
    this.room = room;
    this.listeners = new Set();
    this.reasm = new Reassembler();
    this.clipLimit = new RateLimiter(VOICE.CLIP_GAP_MS);
    this.reactLimit = new RateLimiter(VOICE.REACT_GAP_MS);
    this.myClipLimit = new RateLimiter(VOICE.CLIP_GAP_MS);
    this.myReactLimit = new RateLimiter(VOICE.REACT_GAP_MS);
    this.muted = new Set();
    this.talking = new Map(); // pid -> timeout
    this.playing = null;       // pid currently playing
    this.queue = [];
    this.audio = null;
    this.rec = null;           // active recording
    this.perm = 'unknown';     // unknown | granted | denied | unsupported
    this.off = room.on((type, m) => this._onRoom(type, m));
    this._pruneTimer = setInterval(() => { const before = this.reasm.dropped; this.reasm.prune(); if (diag && this.reasm.dropped !== before) diag.dropped = this.reasm.dropped; }, 1000);
    try { navigator.permissions?.query({ name: 'microphone' }).then((st) => { this._permState(st.state); st.onchange = () => this._permState(st.state); }).catch(() => {}); } catch {}
  }
  /** Current microphone permission (asked of the browser right now; the startup query may not have answered yet). */
  async refreshPerm() {
    try { const st = await navigator.permissions?.query({ name: 'microphone' }); if (st) this._permState(st.state); } catch {}
    return this.perm;
  }
  _permState(s) { if (s === 'granted') this.perm = 'granted'; else if (s === 'denied') this.perm = 'denied'; this.emit('perm'); }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, data) { for (const fn of [...this.listeners]) try { fn(type, data); } catch (e) { reportCaught(e); } }

  get playEnabled() { try { return localStorage.getItem(PLAY_KEY) !== '0'; } catch { return true; } }
  set playEnabled(v) {
    try { localStorage.setItem(PLAY_KEY, v ? '1' : '0'); } catch {}
    if (!v) this._stopPlayback();
    this.emit('change');
  }
  get online() { return navigator.onLine !== false && this.room.status === 'online' && !!this.room.connected; }
  isMuted(pid) { return this.muted.has(pid); }
  toggleMute(pid) {
    if (!pid || pid === this.room.me?.id) return;
    if (this.muted.has(pid)) this.muted.delete(pid); else this.muted.add(pid);
    if (this.muted.has(pid)) { this.queue = this.queue.filter((c) => c.from !== pid); if (this.playing === pid) this._stopPlayback(); }
    this.emit('change');
  }
  isTalking(pid) { return this.talking.has(pid); }

  _known(pid) { return this.room.present.some((p) => p.id === pid) || !!this.room.round?.players?.some((p) => p.id === pid); }

  _onRoom(type, m) {
    if (type === 'left') { this.destroy(); return; }
    if (type === 'status') { this.emit('change'); return; }
    if (!m || typeof m !== 'object' || m.from === this.room.me?.id) return;
    if (type === 'vtalk') {
      if (!this._known(m.from)) return;
      clearTimeout(this.talking.get(m.from));
      if (m.on) this.talking.set(m.from, setTimeout(() => { this.talking.delete(m.from); this.emit('talk'); }, VOICE.MAX_MS + 2000));
      else this.talking.delete(m.from);
      this.emit('talk');
    } else if (type === 'vpart') {
      if (!this._known(m.from)) return;
      const clip = this.reasm.add(m.from, m);
      if (!clip) return;
      if (!this.clipLimit.allow(m.from)) { if (diag) diag.rejected++; return; }
      if (!this.playEnabled || this.muted.has(m.from)) return;
      this.queue.push(clip);
      this._next();
    } else if (type === 'react') {
      if (!this._known(m.from) || !REACTIONS.includes(m.e)) return;
      if (!this.reactLimit.allow(m.from)) return;
      this.emit('react', { from: m.from, e: m.e });
    }
  }

  // ---------- playback (one clip at a time, arrival order) ----------
  _next() {
    if (this.playing || !this.queue.length) return;
    const clip = this.queue.shift();
    if (!this.playEnabled || this.muted.has(clip.from)) { this._next(); return; }
    let url = null, done = false;
    const entry = { from: clip.from, clipId: clip.clipId, chars: clip.data.length, startedAt: Date.now(), endedAt: null };
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(safety);
      entry.endedAt = Date.now();
      try { this.audio?.pause(); } catch {}
      if (url) URL.revokeObjectURL(url);
      this.audio = null; this.playing = null;
      this.emit('play', null);
      setTimeout(() => this._next(), 120);
    };
    let safety = setTimeout(finish, Math.max(clip.dur || 0, 1000) + 2500);
    try {
      url = URL.createObjectURL(b64ToBlob(clip.data, clip.mime));
      clip.data = null; // drop the audio data: never kept beyond playback
      const a = new Audio(url);
      this.audio = a; this.playing = clip.from; this._finish = finish;
      a.onended = finish; a.onerror = finish;
      log('played', entry);
      this.emit('play', clip.from);
      a.play().catch(() => finish());
    } catch (e) { reportCaught(e); finish(); }
  }
  _stopPlayback() { this.queue = []; this._finish?.(); }

  // ---------- recording ----------
  get canRecord() { return this.perm !== 'denied' && this.perm !== 'unsupported' && this.online; }

  /** Ask for the microphone (after the in-app explanation). Resolves true when granted. */
  async requestMic() {
    if (!navigator.mediaDevices?.getUserMedia || !pickMime()) { this.perm = 'unsupported'; this.emit('perm'); return false; }
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      s.getTracks().forEach((t) => t.stop());
      this.perm = 'granted'; this.emit('perm');
      return true;
    } catch (e) {
      this.perm = e?.name === 'NotFoundError' ? 'unsupported' : 'denied'; this.emit('perm');
      return false;
    }
  }

  /** Start recording (button held). Returns false when not possible right now. */
  async start() {
    if (this.rec || !this.canRecord) return false;
    if (!this.myClipLimit.allow('me')) { this.emit('cooldown'); return false; }
    const mime = pickMime();
    const rec = { chunks: [], startedAt: Date.now(), cancelled: false, mime, mr: null, stream: null, offlineDuring: false };
    this.rec = rec;
    this.emit('rec', true);
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      this.rec = null; this.emit('rec', false);
      if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') { this.perm = 'denied'; this.emit('perm'); }
      return false;
    }
    if (this.rec !== rec) { rec.stream.getTracks().forEach((t) => t.stop()); return false; } // released while waiting
    this.perm = 'granted';
    try {
      rec.mr = new MediaRecorder(rec.stream, { mimeType: mime, audioBitsPerSecond: VOICE.BITRATE });
    } catch {
      rec.mr = new MediaRecorder(rec.stream);
    }
    rec.mr.ondataavailable = (ev) => { if (ev.data?.size) rec.chunks.push(ev.data); };
    rec.mr.start(250);
    rec.startedAt = Date.now();
    clickSound(false);
    this.room.t?.send('vtalk', { on: true });
    rec.maxTimer = setTimeout(() => this.stop(), VOICE.MAX_MS);
    rec.offWatch = () => { rec.offlineDuring = true; };
    window.addEventListener('offline', rec.offWatch);
    this.emit('rec', true);
    return true;
  }

  /** Release: send if long enough and still online; otherwise discard. Returns 'sent' | 'short' | 'offline' | 'none'. */
  async stop() {
    const rec = this.rec;
    if (!rec) return 'none';
    this.rec = null;
    clearTimeout(rec.maxTimer);
    window.removeEventListener('offline', rec.offWatch);
    const dur = Date.now() - rec.startedAt;
    const stopTracks = () => rec.stream?.getTracks().forEach((t) => t.stop());
    if (!rec.mr) { stopTracks(); this.emit('rec', false); return 'none'; }
    const stopped = new Promise((r) => { rec.mr.onstop = r; });
    try { rec.mr.stop(); } catch {}
    await Promise.race([stopped, new Promise((r) => setTimeout(r, 1500))]);
    stopTracks();
    clickSound(true);
    this.emit('rec', false);
    const offline = rec.offlineDuring || !this.online;
    if (this.online) this.room.t?.send('vtalk', { on: false });
    if (dur < VOICE.MIN_MS) { this.myClipLimit.last.delete('me'); log('sent', { result: 'short', dur }); return 'short'; }
    if (offline) { log('sent', { result: 'offline', dur }); return 'offline'; }
    const blob = new Blob(rec.chunks, { type: rec.mime || rec.mr.mimeType || 'audio/webm' });
    rec.chunks = [];
    const b64 = await blobToB64(blob);
    const clipId = Math.random().toString(36).slice(2, 10);
    const max = (typeof window !== 'undefined' && Number(window.__MW_VOICE_CHUNK)) || VOICE.CHUNK; // test hook: smaller parts
    const parts = splitClip(b64, { clipId, mime: blob.type, max, durationMs: Math.min(dur, VOICE.MAX_MS) });
    for (const p of parts) this.room.t?.send('vpart', p);
    log('sent', { result: 'sent', clipId, dur, parts: parts.length, chars: b64.length });
    return 'sent';
  }
  cancel() { if (this.rec) { this.rec.cancelled = true; const r = this.rec; this.rec = null; clearTimeout(r.maxTimer); try { r.mr?.stop(); } catch {} r.stream?.getTracks().forEach((t) => t.stop()); this.emit('rec', false); if (this.online) this.room.t?.send('vtalk', { on: false }); } }

  // ---------- reactions ----------
  react(e) {
    if (!REACTIONS.includes(e) || !this.online) return false;
    if (!this.myReactLimit.allow('me')) return false;
    this.room.t?.send('react', { e });
    this.emit('react', { from: this.room.me.id, e });
    return true;
  }

  destroy() {
    this.cancel();
    this._stopPlayback();
    this.off?.();
    clearInterval(this._pruneTimer);
    for (const t of this.talking.values()) clearTimeout(t);
    this.talking.clear();
    this.reasm.clear();
    this.listeners.clear();
    engines.delete(this.room);
  }
}
