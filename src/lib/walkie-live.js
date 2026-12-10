// Live push-to-talk transport for rooms.
//  1. WebRTC mesh between room members (≤5 players → ≤10 connections). Signaling (offer / answer / ICE) goes over the
//     room's existing Realtime Broadcast channel; free public STUN only, no TURN.
//  2. Per peer, when WebRTC does not connect within 6 s: live chunks over the same channel (MediaRecorder slices →
//     MediaSource on the receiver, one player per sender so several speakers mix).
//  3. Last resort (no MediaSource / older app): one clip on release (see walkie.js).
// Audio is only streamed: nothing is stored or logged (diagnostics carry metadata only).
import { reportCaught } from './crash.js';
import { LIVE, shouldOffer, validSignal, peerMode, pressTarget, StreamSequencer, TokenBucket } from './walkie-core.js';

const rid = () => Math.random().toString(36).slice(2, 10);
const testHook = (k) => (typeof window !== 'undefined' ? window[k] : undefined);
export const rtcSupported = () => typeof RTCPeerConnection === 'function' && !testHook('__MW_RTC_OFF');
export const MSE_MIME = 'audio/webm; codecs="opus"';
export function mseSupported() { try { return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(MSE_MIME) && !testHook('__MW_MSE_OFF'); } catch { return false; } }
const iceServers = () => { const t = testHook('__MW_ICE'); return Array.isArray(t) ? t : [{ urls: LIVE.STUN }]; };

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** Live playback of one sender's stream through MediaSource. */
export class StreamPlayer {
  constructor(mime = MSE_MIME) {
    this.queue = []; this.sb = null; this.ending = false; this.closed = false; this.failed = false; this.appended = 0; this.playing = false;
    this.ms = new MediaSource();
    this.url = URL.createObjectURL(this.ms);
    this.audio = new Audio();
    this.audio.autoplay = true;
    this.audio.src = this.url;
    this.audio.addEventListener('playing', () => { this.playing = true; this.onplaying?.(); });
    this.ms.addEventListener('sourceopen', () => {
      try {
        this.sb = this.ms.addSourceBuffer(mime);
        this.sb.mode = 'sequence';
        this.sb.addEventListener('updateend', () => this._pump());
        this._pump();
      } catch { this.fail(); }
    }, { once: true });
  }
  append(bytes) { if (this.closed) return; this.queue.push(bytes); this._pump(); }
  _pump() {
    if (!this.sb || this.sb.updating || this.closed) return;
    if (this.queue.length) {
      try { this.sb.appendBuffer(this.queue.shift()); this.appended++; } catch { this.fail(); }
      return;
    }
    const a = this.audio;
    try {
      if (a.buffered.length) {
        const end = a.buffered.end(a.buffered.length - 1);
        if (end - a.currentTime > LIVE.CATCHUP_S) a.currentTime = Math.max(0, end - 0.3); // stay close to live
        if (a.paused && !this.ending) a.play().catch(() => {});
      }
    } catch {}
    if (this.ending && this.ms.readyState === 'open') { try { this.ms.endOfStream(); } catch {} }
  }
  end() {
    if (this.closed) return;
    this.ending = true;
    this._pump();
    this.audio.onended = () => this.close();
    clearTimeout(this._endT);
    this._endT = setTimeout(() => this.close(), 3500);
  }
  set muted(v) { this.audio.muted = !!v; }
  fail() { this.failed = true; this.close(); }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this._endT);
    this.queue = [];
    try { this.audio.pause(); } catch {}
    this.audio.removeAttribute('src');
    try { this.audio.load(); } catch {}
    URL.revokeObjectURL(this.url);
    this.onclose?.();
  }
}

/**
 * The live voice mesh of one room. `engine` (walkie.js) answers isMuted(pid), playEnabled, canStreamSend, canClipSend
 * and receives stream diagnostics.
 */
export class VoiceMesh {
  constructor(room, engine, diag = null) {
    this.room = room; this.engine = engine; this.diag = diag;
    this.peers = new Map();   // pid -> peer state (see _addPeer)
    this.caps = new Map();    // pid -> {rtc, mse} announced by that device ('vcap')
    this.replied = new Set();
    this.track = null;        // my microphone track (enabled only while the button is held)
    this.seq = new StreamSequencer();
    this.players = new Map(); // sender -> {sid, player}
    this.recvLimit = new Map(); // sender -> TokenBucket
    this.bucket = new TokenBucket(LIVE.SEND_RATE, LIVE.SEND_BURST);
    this.outq = [];
    this.closed = false;
    this.myCaps = { rtc: rtcSupported(), mse: mseSupported() };
    this.off = room.on((type, m) => this._onRoom(type, m));
    this._tick = setInterval(() => this._onTick(), 250);
    this._onOnline = () => this._networkChanged();
    window.addEventListener('online', this._onOnline);
    this.announce();
    this._sync();
  }
  get me() { return this.room.me?.id; }

  // ---------- paced sending (Supabase broadcast limits) ----------
  /** kind: 'sig' | 'talk' | 'stream' | 'clip' | 'cap'. Signaling and talk state jump the queue. */
  send(type, payload, kind = 'sig') {
    if (this.closed) return false;
    if (kind === 'stream' && this.outq.filter((x) => x.kind === 'stream').length * LIVE.SLICE_MS > LIVE.BACKLOG_MS) return false; // fell behind
    const item = { type, payload, kind };
    if (kind === 'sig' || kind === 'talk') {
      const i = this.outq.findIndex((x) => x.kind !== 'sig' && x.kind !== 'talk');
      if (i < 0) this.outq.push(item); else this.outq.splice(i, 0, item);
    } else this.outq.push(item);
    this._drain();
    return true;
  }
  _drain() {
    clearTimeout(this._drainT);
    while (this.outq.length && this.bucket.take()) {
      const x = this.outq.shift();
      try { this.room.t?.send(x.type, x.payload); } catch (e) { reportCaught(e); }
    }
    if (this.outq.length) this._drainT = setTimeout(() => this._drain(), Math.max(20, this.bucket.wait()));
  }
  announce() { this.send('vcap', { rtc: this.myCaps.rtc, mse: this.myCaps.mse }, 'cap'); }

  // ---------- room events ----------
  _onRoom(type, m) {
    if (this.closed) return;
    if (type === 'presence' || type === 'host-changed') { this._sync(); return; }
    if (type === 'joined') { this.announce(); return; }
    if (type === 'status') { if (m === 'online' && this._wasOffline) { this._wasOffline = false; this.announce(); this._networkChanged(); } else if (m !== 'online') this._wasOffline = true; return; }
    if (!m || typeof m !== 'object' || m.from === this.me) return;
    if (type === 'vcap') {
      const known = this.caps.has(m.from);
      this.caps.set(m.from, { rtc: !!m.rtc, mse: !!m.mse });
      if (!known && !this.replied.has(m.from)) { this.replied.add(m.from); this.announce(); }
      this.engine.emit('change');
    } else if (type === 'vsig') this._onSignal(m).catch((e) => reportCaught(e));
    else if (type === 'vstream') this._onStream(m);
  }

  _sync() {
    const ids = new Set(this.room.present.map((p) => p.id).filter((id) => id && id !== this.me));
    for (const pid of ids) if (!this.peers.has(pid)) this._addPeer(pid);
    for (const pid of [...this.peers.keys()]) if (!ids.has(pid)) this._removePeer(pid);
  }

  _addPeer(pid) {
    const peer = { pid, pc: null, cid: null, state: 'connecting', since: Date.now(), attempt: 0, retry: null, offerer: shouldOffer(this.me, pid), audio: null, pending: [], iceOut: [], iceT: null, remoteSet: false };
    this.peers.set(pid, peer);
    if (!this.myCaps.rtc) { peer.state = 'failed'; return; }
    if (peer.offerer) this._connect(peer);
  }
  _removePeer(pid) {
    const peer = this.peers.get(pid);
    if (!peer) return;
    clearTimeout(peer.retry); clearTimeout(peer.discT);
    this._closePc(peer);
    if (peer.audio) { try { peer.audio.pause(); } catch {} peer.audio.srcObject = null; peer.audio = null; }
    this.peers.delete(pid);
    const pl = this.players.get(pid);
    if (pl) { pl.player.close(); this.players.delete(pid); }
    this.engine.emit('change');
  }

  _newPc(peer, cid) {
    this._closePc(peer);
    const pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
    Object.assign(peer, { pc, cid, remoteSet: false, pending: [], state: 'connecting', since: Date.now() });
    if (this.diag) this.diag.pcs = (this.diag.pcs || 0) + 1;
    pc.onicecandidate = (e) => { if (e.candidate && peer.pc === pc) this._queueIce(peer, e.candidate); };
    pc.onconnectionstatechange = () => this._pcState(peer, pc);
    pc.ontrack = (e) => { if (peer.pc === pc) this._attachAudio(peer, e.streams?.[0] || new MediaStream([e.track])); };
    return pc;
  }
  _closePc(peer) {
    clearTimeout(peer.iceT); peer.iceT = null; peer.iceOut = [];
    if (!peer.pc) return;
    const pc = peer.pc;
    peer.pc = null; peer.remoteSet = false;
    pc.onicecandidate = null; pc.ontrack = null; pc.onconnectionstatechange = null;
    try { pc.close(); } catch {}
    if (this.diag) this.diag.pcs = Math.max(0, (this.diag.pcs || 0) - 1);
  }
  _sender(pc) { return pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio')?.sender; }

  /** Offerer: (re)connect with a fresh offer. */
  async _connect(peer) {
    if (this.closed || !this.peers.has(peer.pid) || !this.myCaps.rtc) return;
    clearTimeout(peer.retry); peer.retry = null;
    try {
      const pc = this._newPc(peer, rid());
      const tr = pc.addTransceiver('audio', { direction: 'sendrecv' });
      if (this.track) await tr.sender.replaceTrack(this.track);
      const offer = await pc.createOffer();
      if (peer.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (peer.pc !== pc) return;
      this.send('vsig', { to: peer.pid, kind: 'offer', cid: peer.cid, sdp: pc.localDescription.sdp });
    } catch (e) { this._failed(peer); }
  }

  async _onSignal(m) {
    if (!validSignal(m, this.me)) return;
    if (!this.room.present.some((p) => p.id === m.from)) return;
    if (!this.peers.has(m.from)) this._addPeer(m.from);
    const peer = this.peers.get(m.from);
    if (!this.myCaps.rtc) return;
    if (m.kind === 'reset') {
      if (peer.offerer && (!peer.lastReset || Date.now() - peer.lastReset > 1000)) { peer.lastReset = Date.now(); peer.attempt = 0; this._connect(peer); }
      return;
    }
    if (m.kind === 'offer') {
      if (peer.offerer) return; // the lower id offers; a stray offer from the other side is ignored
      clearTimeout(peer.retry); peer.retry = null;
      const pc = this._newPc(peer, m.cid);
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        if (peer.pc !== pc) return;
        peer.remoteSet = true;
        const tr = pc.getTransceivers()[0];
        if (tr) { tr.direction = 'sendrecv'; if (this.track) await tr.sender.replaceTrack(this.track); }
        await this._flushIce(peer);
        const answer = await pc.createAnswer();
        if (peer.pc !== pc) return;
        await pc.setLocalDescription(answer);
        if (peer.pc !== pc) return;
        this.send('vsig', { to: peer.pid, kind: 'answer', cid: peer.cid, sdp: pc.localDescription.sdp });
      } catch { this._failed(peer); }
      return;
    }
    if (m.cid !== peer.cid || !peer.pc) return; // stale connection attempt
    if (m.kind === 'answer') {
      if (!peer.offerer || peer.remoteSet) return;
      try { await peer.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); peer.remoteSet = true; await this._flushIce(peer); } catch { this._failed(peer); }
    } else if (m.kind === 'ice') {
      peer.pending.push(...m.cands);
      if (peer.remoteSet) await this._flushIce(peer);
    }
  }
  async _flushIce(peer) {
    const pc = peer.pc;
    const list = peer.pending.splice(0);
    for (const c of list) { try { await pc.addIceCandidate(c); } catch {} }
  }
  _queueIce(peer, cand) {
    peer.iceOut.push(cand.toJSON ? cand.toJSON() : cand);
    if (peer.iceT) return;
    peer.iceT = setTimeout(() => {
      peer.iceT = null;
      if (!peer.pc || !peer.iceOut.length) return;
      const cands = peer.iceOut.splice(0, LIVE.MAX_CANDS);
      this.send('vsig', { to: peer.pid, kind: 'ice', cid: peer.cid, cands });
      if (peer.iceOut.length) this._queueIce(peer, peer.iceOut.shift());
    }, LIVE.ICE_BATCH_MS);
  }

  _pcState(peer, pc) {
    if (peer.pc !== pc) return;
    const s = pc.connectionState;
    clearTimeout(peer.discT);
    if (s === 'connected') { peer.state = 'connected'; peer.attempt = 0; clearTimeout(peer.retry); peer.retry = null; }
    else if (s === 'failed') this._failed(peer);
    else if (s === 'disconnected') peer.discT = setTimeout(() => { if (peer.pc === pc && pc.connectionState !== 'connected') this._failed(peer); }, 4000);
    this.engine.emit('change');
  }
  _failed(peer) {
    if (!this.peers.has(peer.pid)) return;
    peer.state = 'failed';
    this._scheduleRetry(peer);
    this.engine.emit('change');
  }
  _scheduleRetry(peer, delay = null) {
    if (peer.retry || this.closed) return;
    const d = delay ?? LIVE.RETRY_MS[Math.min(peer.attempt, LIVE.RETRY_MS.length - 1)];
    peer.attempt++;
    peer.retry = setTimeout(() => {
      peer.retry = null;
      if (this.closed || !this.peers.has(peer.pid)) return;
      if (peer.offerer) this._connect(peer);
      else { peer.since = Date.now(); peer.state = peer.state === 'connected' ? 'connected' : 'failed'; this.send('vsig', { to: peer.pid, kind: 'reset', cid: peer.cid || rid() }); }
    }, d);
  }
  /** Network came back / changed: reconnect every peer that is not connected right away. */
  _networkChanged() {
    for (const peer of this.peers.values()) {
      if (peer.state === 'connected' && peer.pc?.connectionState === 'connected') continue;
      clearTimeout(peer.retry); peer.retry = null; peer.attempt = 0;
      this._scheduleRetry(peer, 50);
    }
  }

  _onTick() {
    const now = Date.now();
    // a connection attempt that never completes (lost offer, blocked UDP) counts as failed and is retried later
    for (const peer of this.peers.values()) {
      if (peer.state === 'connected' || peer.retry || !this.myCaps.rtc) continue;
      if (now - peer.since > LIVE.CONNECT_MS + 2000) { peer.state = 'failed'; this._scheduleRetry(peer); this.engine.emit('change'); }
    }
    this._handleStream(this.seq.tick(now));
  }

  // ---------- audio out (WebRTC) ----------
  _attachAudio(peer, stream) {
    if (!peer.audio) { peer.audio = new Audio(); peer.audio.autoplay = true; }
    if (peer.audio.srcObject !== stream) peer.audio.srcObject = stream;
    this.applyAudio();
    peer.audio.play().catch(() => {});
  }
  /** Mute per player / global sound toggle: applied to WebRTC audio and to running streams. */
  applyAudio() {
    for (const peer of this.peers.values()) if (peer.audio) peer.audio.muted = !this.engine.playEnabled || this.engine.isMuted(peer.pid);
    for (const [from, x] of [...this.players]) if (!this.engine.playEnabled || this.engine.isMuted(from)) { x.player.close(); this.players.delete(from); }
  }

  setTrack(track) {
    this.track = track;
    for (const peer of this.peers.values()) {
      const s = peer.pc && this._sender(peer.pc);
      if (s) s.replaceTrack(track).catch(() => {});
    }
  }

  // ---------- modes ----------
  modeOf(pid) {
    const peer = this.peers.get(pid);
    const caps = this.caps.get(pid);
    const rtc = !peer ? 'none' : peer.state === 'connected' ? 'connected' : peer.state === 'failed' ? 'failed' : 'connecting';
    return peerMode({ rtc, since: peer?.since || 0, force: testHook('__MW_VOICE_MODE') || null, canStream: this.engine.canStreamSend, canClip: this.engine.canClipSend, peerMse: caps ? caps.mse : null });
  }
  /** Who gets this press how: {rtc:[], stream:[], clip:[], none:[]} */
  targets() {
    const out = { rtc: [], stream: [], clip: [], none: [] };
    for (const pid of this.peers.keys()) {
      const caps = this.caps.get(pid);
      out[pressTarget(this.modeOf(pid), { peerMse: caps ? caps.mse : null, canStream: this.engine.canStreamSend })].push(pid);
    }
    return out;
  }
  peerInfo() {
    return [...this.peers.values()].map((p) => ({ pid: p.pid, state: p.state, pc: p.pc?.connectionState || null, mode: this.modeOf(p.pid), offerer: p.offerer, muted: !!p.audio?.muted, audio: !!p.audio, caps: this.caps.get(p.pid) || null }));
  }
  /** Inbound audio stats per peer (metadata only): level, energy, bytes. */
  async levels() {
    const out = {};
    for (const p of this.peers.values()) {
      if (!p.pc) continue;
      try {
        const st = await p.pc.getStats();
        st.forEach((r) => { if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) out[p.pid] = { level: r.audioLevel || 0, energy: r.totalAudioEnergy || 0, bytes: r.bytesReceived || 0 }; });
      } catch {}
    }
    return out;
  }

  // ---------- streaming fallback: receive ----------
  _onStream(m) {
    if (!Array.isArray(m.to) || !m.to.includes(this.me)) return;
    if (!this.room.present.some((p) => p.id === m.from)) return;
    let lim = this.recvLimit.get(m.from);
    if (!lim) { lim = new TokenBucket(LIVE.RECV_RATE, LIVE.RECV_RATE); this.recvLimit.set(m.from, lim); }
    if (!lim.take()) { if (this.diag) this.diag.rejected++; return; }
    if (typeof m.data === 'string' && m.data.length > LIVE.STREAM_PART) return;
    this._handleStream(this.seq.push(m.from, m));
  }
  _handleStream(events) {
    for (const ev of events) {
      const log = this.engine.streamLog?.(ev);
      if (ev.kind === 'start') {
        const old = this.players.get(ev.from);
        if (old) old.player.close();
        this.players.delete(ev.from);
        if (!this.myCaps.mse || !this.engine.playEnabled || this.engine.isMuted(ev.from)) continue;
        const player = new StreamPlayer(MSE_MIME);
        player.onplaying = () => { if (log) log.playing = true; this.engine.emit('play', ev.from); };
        player.onclose = () => { if (this.players.get(ev.from)?.player === player) this.players.delete(ev.from); this.engine.emit('play', null); };
        this.players.set(ev.from, { sid: ev.sid, player });
      } else if (ev.kind === 'data') {
        const x = this.players.get(ev.from);
        if (x && x.sid === ev.sid) { try { x.player.append(b64ToBytes(ev.data)); } catch { x.player.fail(); } }
      } else if (ev.kind === 'end') {
        const x = this.players.get(ev.from);
        if (x && x.sid === ev.sid) x.player.end();
      }
    }
  }
  isStreaming(pid) { return !!this.players.get(pid)?.player?.playing; }

  destroy() {
    this.closed = true;
    this.off?.();
    clearInterval(this._tick);
    clearTimeout(this._drainT);
    window.removeEventListener('online', this._onOnline);
    for (const pid of [...this.peers.keys()]) this._removePeer(pid);
    for (const x of this.players.values()) x.player.close();
    this.players.clear();
    this.seq.clear();
    this.outq = [];
    this.track = null;
  }
}
