// Room walkie-talkie: LIVE push-to-talk + emoji reactions.
// Hold the button → the microphone track is enabled and everyone hears it live:
//   WebRTC mesh (walkie-live.js) → per peer, streaming over the room channel when WebRTC can't connect →
//   last resort, one clip on release (older apps / no MediaSource).
// Signaling, streams and clips travel over the room's existing Realtime Broadcast channel (no tables, no storage).
// Audio is never stored or logged: it is only streamed (clips are played once from memory and dropped).
import { reportCaught } from './crash.js';

import { VOICE, LIVE, REACTIONS, splitClip, Reassembler, RateLimiter, pickMime, chunkString } from './walkie-core.js';
import { VoiceMesh } from './walkie-live.js';
export { VOICE, LIVE, REACTIONS, splitClip, Reassembler, RateLimiter, pickMime };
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
const diag = (typeof window !== 'undefined' && (window.__mwVoice ||= { sent: [], played: [], streams: [], dropped: 0, rejected: 0, pcs: 0 })) || null;
if (diag) { diag.streams ||= []; diag.pcs ||= 0; }
const log = (k, v) => { if (diag) { diag[k].push(v); if (diag[k].length > 30) diag[k].shift(); } };
const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };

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
    this.talking = new Map();  // pid -> timeout (live "speaking" state of other players)
    this.clips = new Map();    // pid -> playing clip {audio, finish}
    this.rec = null;           // active press
    this.track = null;         // the microphone track: created on the first press, enabled only while held
    this.perm = 'unknown';     // unknown | granted | denied | unsupported
    this.off = room.on((type, m) => this._onRoom(type, m));
    this.mesh = new VoiceMesh(room, this, diag);
    if (diag) { diag.peers = () => this.mesh?.peerInfo() || []; diag.levels = () => this.mesh?.levels() || {}; diag.mic = () => (this.track ? { state: this.track.readyState, enabled: this.track.enabled } : null); }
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
    if (!v) this._stopClips();
    this.mesh?.applyAudio();
    this.emit('change');
  }
  get online() { return navigator.onLine !== false && this.room.status === 'online' && !!this.room.connected; }
  get canStreamSend() { return typeof MediaRecorder !== 'undefined' && /^audio\/webm/.test(pickMime() || ''); }
  get canClipSend() { return typeof MediaRecorder !== 'undefined' && !!pickMime(); }
  isMuted(pid) { return this.muted.has(pid); }
  toggleMute(pid) {
    if (!pid || pid === this.room.me?.id) return;
    if (this.muted.has(pid)) this.muted.delete(pid); else this.muted.add(pid);
    if (this.muted.has(pid)) this.clips.get(pid)?.finish();
    this.mesh?.applyAudio();
    this.emit('change');
  }
  /** Speaking right now (me while holding the button, others from their live talk state). */
  isTalking(pid) { return pid && pid === this.room.me?.id ? !!this.rec : this.talking.has(pid); }
  get speakers() { const s = [...this.talking.keys()]; if (this.rec && this.room.me) s.unshift(this.room.me.id); return s; }
  /** A voice from this player is audible here right now (live stream or clip playing). */
  isPlaying(pid) { return this.clips.has(pid) || !!this.mesh?.isStreaming(pid) || (this.talking.has(pid) && this.mesh?.modeOf(pid) === 'rtc' && this.playEnabled && !this.muted.has(pid)); }
  get playing() { return [...this.talking.keys(), ...this.clips.keys()].find((p) => this.isPlaying(p)) || null; }

  _known(pid) { return this.room.present.some((p) => p.id === pid) || !!this.room.round?.players?.some((p) => p.id === pid); }

  streamLog(ev) {
    if (!diag) return null;
    let e = diag.streams.find((x) => x.from === ev.from && x.sid === ev.sid);
    if (!e) { e = { from: ev.from, sid: ev.sid, chunks: 0, firstAt: Date.now(), lastAt: null, ended: false, playing: false }; log('streams', e); }
    if (ev.kind === 'data') { e.chunks++; e.lastAt = Date.now(); }
    if (ev.kind === 'end' || ev.kind === 'drop') e.ended = true;
    return e;
  }

  _onRoom(type, m) {
    if (type === 'left') { this.destroy(); return; }
    if (type === 'status') { this.emit('change'); return; }
    if (type === 'presence') { for (const pid of [...this.talking.keys()]) if (!this.room.present.some((p) => p.id === pid)) { clearTimeout(this.talking.get(pid)); this.talking.delete(pid); } this.emit('talk'); return; }
    if (!m || typeof m !== 'object' || m.from === this.room.me?.id) return;
    if (type === 'vtalk') {
      if (!this._known(m.from)) return;
      clearTimeout(this.talking.get(m.from));
      if (m.on) this.talking.set(m.from, setTimeout(() => { this.talking.delete(m.from); this.emit('talk'); }, VOICE.MAX_MS + 2000));
      else this.talking.delete(m.from);
      this.emit('talk');
    } else if (type === 'vpart') {
      if (!this._known(m.from)) return;
      if (Array.isArray(m.to) && !m.to.includes(this.room.me?.id)) return; // a clip for the peers that cannot stream
      const clip = this.reasm.add(m.from, m);
      if (!clip) return;
      if (!this.clipLimit.allow(m.from)) { if (diag) diag.rejected++; return; }
      if (!this.playEnabled || this.muted.has(m.from)) return;
      this._playClip(clip);
    } else if (type === 'react') {
      if (!this._known(m.from) || !REACTIONS.includes(m.e)) return;
      if (!this.reactLimit.allow(m.from)) return;
      this.emit('react', { from: m.from, e: m.e });
    }
  }

  // ---------- clip playback (last resort): each sender plays at once, several senders mix ----------
  _playClip(clip) {
    this.clips.get(clip.from)?.finish();
    let url = null, done = false;
    const entry = { from: clip.from, clipId: clip.clipId, chars: clip.data.length, startedAt: Date.now(), endedAt: null };
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(safety);
      entry.endedAt = Date.now();
      try { x.audio?.pause(); } catch {}
      if (url) URL.revokeObjectURL(url);
      if (this.clips.get(clip.from) === x) this.clips.delete(clip.from);
      this.emit('play', null);
    };
    const x = { audio: null, finish };
    const safety = setTimeout(finish, Math.max(clip.dur || 0, 1000) + 2500);
    try {
      url = URL.createObjectURL(b64ToBlob(clip.data, clip.mime));
      clip.data = null; // drop the audio data: never kept beyond playback
      x.audio = new Audio(url);
      this.clips.set(clip.from, x);
      x.audio.onended = finish; x.audio.onerror = finish;
      log('played', entry);
      this.emit('play', clip.from);
      x.audio.play().catch(() => finish());
    } catch (e) { reportCaught(e); finish(); }
  }
  _stopClips() { for (const x of [...this.clips.values()]) x.finish(); }

  // ---------- microphone ----------
  get canRecord() { return this.perm !== 'denied' && this.perm !== 'unsupported' && this.online; }

  /** The microphone track, created once (permission prompt on the first press), disabled until the button is held. */
  async _mic() {
    if (this.track && this.track.readyState === 'live') return this.track;
    if (!navigator.mediaDevices?.getUserMedia) { this.perm = 'unsupported'; this.emit('perm'); throw Object.assign(new Error('unsupported'), { name: 'NotFoundError' }); }
    const s = await navigator.mediaDevices.getUserMedia({ audio: AUDIO });
    const t = s.getAudioTracks()[0];
    if (!t || this.destroyed) { s.getTracks().forEach((x) => x.stop()); throw new Error('no track'); }
    t.enabled = false;
    t.onended = () => { if (this.track === t) { this.track = null; this.mesh?.setTrack(null); } };
    this.track = t;
    this.perm = 'granted'; this.emit('perm');
    this.mesh?.setTrack(t);
    return t;
  }
  /** Ask for the microphone (after the in-app explanation). Resolves true when granted. */
  async requestMic() {
    try { await this._mic(); return true; } catch (e) {
      this.perm = e?.name === 'NotFoundError' ? 'unsupported' : 'denied'; this.emit('perm');
      return false;
    }
  }

  // ---------- push-to-talk ----------
  /** Button held: enable the mic track (WebRTC peers hear it live), stream to fallback peers. */
  async start() {
    if (this.rec || !this.canRecord) return false;
    const targets = this.mesh.targets();
    if (targets.clip.length && !this.myClipLimit.allow('me')) { this.emit('cooldown'); return false; }
    const rec = { startedAt: Date.now(), chunks: [], mr: null, mime: pickMime(), sid: null, seq: 0, chain: Promise.resolve(), clipFor: new Set(targets.clip), offlineDuring: false, streamed: new Set() };
    this.rec = rec;
    this.emit('rec', true);
    let track;
    try { track = await this._mic(); } catch (e) {
      this.rec = null; this.emit('rec', false);
      if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') { this.perm = 'denied'; this.emit('perm'); }
      return false;
    }
    if (this.rec !== rec) return false; // released while the mic was opening
    track.enabled = true;
    rec.startedAt = Date.now();
    if (targets.stream.length || targets.clip.length) this._startRecorder(rec, track);
    clickSound(false);
    this.mesh.send('vtalk', { on: true }, 'talk');
    rec.maxTimer = setTimeout(() => this.stop(), VOICE.MAX_MS);
    rec.offWatch = () => { rec.offlineDuring = true; };
    window.addEventListener('offline', rec.offWatch);
    this.emit('rec', true);
    return true;
  }
  /** MediaRecorder slices: streamed live to peers without WebRTC, kept in memory for clip peers until release. */
  _startRecorder(rec, track) {
    if (!this.canClipSend) return;
    try { rec.mr = new MediaRecorder(new MediaStream([track]), { mimeType: rec.mime, audioBitsPerSecond: VOICE.BITRATE }); } catch { try { rec.mr = new MediaRecorder(new MediaStream([track])); } catch { rec.mr = null; return; } }
    rec.sid = Math.random().toString(36).slice(2, 10);
    const live = this.canStreamSend;
    rec.mr.ondataavailable = (ev) => {
      if (!ev.data?.size) return;
      if (rec.clipFor.size || this.mesh.targets().clip.length) rec.chunks.push(ev.data);
      if (!live) return;
      rec.chain = rec.chain.then(async () => {
        // the codec header is in the first slice: the peers streamed to are fixed by it (a later peer could not decode)
        const to = this.mesh.targets().stream;
        if (!rec.headerSent) { rec.headerSent = true; to.forEach((p) => rec.streamed.add(p)); }
        const ok = to.filter((p) => rec.streamed.has(p));
        const b64 = await blobToB64(ev.data);
        for (const data of chunkString(b64, LIVE.STREAM_PART)) {
          const seq = rec.seq++;
          if (!ok.length || rec.lagging) continue; // a gap: receivers skip it after a moment
          const msg = { sid: rec.sid, seq, data, to: ok };
          if (seq === 0) msg.mime = rec.mime;
          if (!this.mesh.send('vstream', msg, 'stream')) rec.lagging = true; // too far behind: stop streaming this press
        }
      }).catch((e) => reportCaught(e));
    };
    rec.mr.start(LIVE.SLICE_MS);
  }

  /** Release: disable the mic, end the stream; peers that can only play clips get the press as one clip. Returns 'live' | 'sent' | 'short' | 'offline' | 'none'. */
  async stop() {
    const rec = this.rec;
    if (!rec) return 'none';
    this.rec = null;
    clearTimeout(rec.maxTimer);
    window.removeEventListener('offline', rec.offWatch);
    if (this.track) this.track.enabled = false;
    const dur = Date.now() - rec.startedAt;
    if (rec.mr) {
      const stopped = new Promise((r) => { rec.mr.onstop = r; });
      try { rec.mr.stop(); } catch {}
      await Promise.race([stopped, new Promise((r) => setTimeout(r, 1500))]);
      await rec.chain;
      if (rec.sid && rec.streamed.size) this.mesh.send('vstream', { sid: rec.sid, seq: rec.seq, end: true, to: [...rec.streamed] }, 'stream');
    }
    clickSound(true);
    this.emit('rec', false);
    const offline = rec.offlineDuring || !this.online;
    if (this.online) this.mesh.send('vtalk', { on: false }, 'talk');
    const t = this.mesh.targets();
    const clipTo = [...new Set([...rec.clipFor, ...t.clip])];
    const summary = { dur, rtc: t.rtc.length, stream: rec.streamed.size, clip: clipTo.length };
    if (offline) { log('sent', { result: 'offline', ...summary }); return 'offline'; }
    if (!clipTo.length || !rec.chunks.length) { log('sent', { result: 'live', ...summary }); return 'live'; }
    if (dur < VOICE.MIN_MS) { this.myClipLimit.last.delete('me'); log('sent', { result: 'short', ...summary }); return 'short'; }
    const blob = new Blob(rec.chunks, { type: rec.mime || rec.mr?.mimeType || 'audio/webm' });
    rec.chunks = [];
    const b64 = await blobToB64(blob);
    const clipId = Math.random().toString(36).slice(2, 10);
    const max = (typeof window !== 'undefined' && Number(window.__MW_VOICE_CHUNK)) || VOICE.CHUNK; // test hook: smaller parts
    const parts = splitClip(b64, { clipId, mime: blob.type, max, durationMs: Math.min(dur, VOICE.MAX_MS) });
    for (const p of parts) this.mesh.send('vpart', { ...p, to: clipTo }, 'clip');
    log('sent', { result: 'sent', clipId, parts: parts.length, chars: b64.length, ...summary });
    return 'sent';
  }
  cancel() {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    clearTimeout(r.maxTimer);
    window.removeEventListener('offline', r.offWatch);
    if (this.track) this.track.enabled = false;
    try { r.mr?.stop(); } catch {}
    if (r.sid && r.streamed.size) this.mesh?.send('vstream', { sid: r.sid, seq: r.seq, end: true, to: [...r.streamed] }, 'stream');
    this.emit('rec', false);
    if (this.online) this.mesh?.send('vtalk', { on: false }, 'talk');
  }

  // ---------- reactions ----------
  react(e) {
    if (!REACTIONS.includes(e) || !this.online) return false;
    if (!this.myReactLimit.allow('me')) return false;
    this.room.t?.send('react', { e });
    this.emit('react', { from: this.room.me.id, e });
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancel();
    this._stopClips();
    this.off?.();
    this.mesh?.destroy();
    this.mesh = null;
    if (this.track) { try { this.track.stop(); } catch {} this.track = null; }
    clearInterval(this._pruneTimer);
    for (const t of this.talking.values()) clearTimeout(t);
    this.talking.clear();
    this.reasm.clear();
    this.listeners.clear();
    engines.delete(this.room);
  }
}
