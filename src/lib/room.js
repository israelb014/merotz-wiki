import { reportCaught } from './crash.js';
// Multiplayer room controller. Host-authoritative; host = state.hostId, or the oldest present player if the host left.
import { createTransport } from './transport.js';
import { MAX_PLAYERS } from '../config.js';
import { DEFAULT_GAME_SETTINGS, rankPlayers, timeLimitMs, isDone } from './modes.js';
import { pickPair, customPair, pickForbidden } from './data.js';
import { get as idbGet, put as idbPut, del as idbDel } from './store.js';

const SESSION_KEY = 'mw-room-session';
const ACTIVE_KEY = 'mw-active-game';
const RECONNECT_MS = 60_000;
/** Round result screen → next round starts automatically after this long. */
export const NEXT_ROUND_MS = 8000;
/** After the first arrival the host waits this long for near-simultaneous arrivals; lowest elapsed time wins. */
export const TIE_WINDOW_MS = 800;
try { localStorage.removeItem('mw-active-game'); } catch {} // round progress moved to IndexedDB (1.1.2)
const pairKey = (a, b) => `${a}\u0001${b}`;

export function randomCode() { return String(Math.floor(1000 + Math.random() * 9000)); }

// Resume the same player within 60s (reload / app restart), but never let two tabs of one browser share an id.
const tabs = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('mw-tabs') : null;
let activeRoomId = null;
tabs?.addEventListener('message', (e) => { if (e.data?.q && e.data.q === activeRoomId) tabs.postMessage({ a: activeRoomId }); });
async function idInUseByOtherTab(id) {
  if (!tabs) return false;
  return new Promise((resolve) => {
    const h = (e) => { if (e.data?.a === id) { tabs.removeEventListener('message', h); resolve(true); } };
    tabs.addEventListener('message', h);
    tabs.postMessage({ q: id });
    setTimeout(() => { tabs.removeEventListener('message', h); resolve(false); }, 200);
  });
}
async function loadSession(code) {
  try {
    const own = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    if (own && own.code === code && Date.now() - own.ts < RECONNECT_MS) return own; // same tab, back within 60s
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (s && s.code === code && Date.now() - s.ts < RECONNECT_MS && !(await idInUseByOtherTab(s.id))) return s;
  } catch {}
  return null;
}
/** Code of a room this device was in during the last `maxAge` ms (reload / app restart mid-round), or null. */
export function recentRoomCode(maxAge = RECONNECT_MS) {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null') || JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (s && /^\d{4}$/.test(s.code) && Date.now() - s.ts < maxAge) return s.code;
  } catch {}
  return null;
}
// Round progress (current article, route, clicks) is kept in IndexedDB, keyed by room + round id, so a player who
// drops out for less than 60s (reload, app restart, screen off) resumes exactly where they were.
const roundKey = (code, roundId) => `${ACTIVE_KEY}:${code}:${roundId}`;
const memRounds = new Map(); // same-page mirror: a reconnect without reload never waits for IndexedDB
let lastRoundKey = null;
export function saveActiveGame(code, roundId, snap) {
  const key = roundKey(code, roundId);
  const rec = { code, roundId, snap: JSON.parse(JSON.stringify(snap)), ts: Date.now() };
  memRounds.clear(); memRounds.set(key, rec);
  const prev = lastRoundKey; lastRoundKey = key;
  return (async () => {
    try {
      await idbPut('kv', key, rec);
      const last = await idbGet('kv', ACTIVE_KEY).catch(() => null);
      await idbPut('kv', ACTIVE_KEY, key);
      for (const k of new Set([prev, last])) if (k && k !== key) await idbDel('kv', k).catch(() => {});
    } catch {}
  })();
}
export async function loadActiveGame(code, roundId) {
  const key = roundKey(code, roundId);
  let a = memRounds.get(key);
  if (!a) { try { a = await idbGet('kv', key); } catch {} }
  if (a && a.code === code && a.roundId === roundId && Date.now() - a.ts < RECONNECT_MS + 15 * 60_000) return a.snap;
  return null;
}
export async function clearActiveGame() {
  memRounds.clear();
  try { const k = await idbGet('kv', ACTIVE_KEY); if (k) await idbDel('kv', k); await idbDel('kv', ACTIVE_KEY); } catch {}
}

export class Room {
  constructor({ code, profile, create = false }) {
    this.code = code;
    this.create = create;
    this.profile = profile;
    this.state = null;
    this.present = [];
    this.progress = {};   // pid -> {roundId, clicks, status, elapsed}
    this.routes = {};     // pid -> path (current results round)
    this.absentSince = {};
    this.leftIds = new Set(); // players who exited the room on purpose (no 60s reconnect wait)
    this.clockOffset = 0; // hostNow - localNow
    this.listeners = new Set();
    this.status = 'connecting';
    this.busy = false;
    this.connected = false;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, data) { for (const fn of [...this.listeners]) try { fn(type, data); } catch (e) { reportCaught(e); } }

  get isHost() { return !!this.me && this.state?.hostId === this.me.id; }
  get hostId() { return this.state?.hostId; }
  get phase() { return this.state?.phase || 'connecting'; }
  get settings() { return this.state?.settings || DEFAULT_GAME_SETTINGS; }
  get round() { return this.state?.round || null; }
  get inRound() { return !!this.me && !!this.round?.players?.some((p) => p.id === this.me.id); }
  /** Reconnected (reload / app restart) in the middle of a round: waits in the lobby for the next round. */
  get sittingOut() { return !!this.satOut && this.satOut === this.round?.id && this.phase === 'playing'; }
  /** Round wins in this room session (kept in the shared state, so it survives host changes). */
  wins(id) { return this.state?.board?.[id]?.wins || 0; }
  /** Scoreboard rows sorted by wins (players who were in at least one round). */
  get scoreboard() {
    const b = this.state?.board || {};
    const presentIds = new Set(this.present.map((p) => p.id));
    return Object.entries(b).map(([id, v]) => ({ id, ...v, present: presentIds.has(id) }))
      .sort((a, b) => b.wins - a.wins || (b.present - a.present) || (a.first ?? 0) - (b.first ?? 0));
  }
  hostToLocal(t) { return t - this.clockOffset; }

  /** Present players in admission order: host's roster order first, then newcomers by joinedAt. */
  _ordered() {
    const byId = new Map(this.present.map((p) => [p.id, p]));
    const order = (this.state?.roster || []).map((r) => r.id).filter((id) => byId.has(id));
    const seen = new Set(order);
    const rest = this.present.filter((p) => !seen.has(p.id)).sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    return [...order.map((id) => byId.get(id)), ...rest];
  }
  /**
   * Display name for a player: duplicates get a number by join order ("דני", "דני 2", "דני 3").
   * Computed locally from ids + join times (roster / presence), so every device shows the same labels;
   * nothing is sent or changed on the server, and a player's own profile name stays as chosen.
   */
  label(p) {
    if (!p) return '';
    return this._labels().get(p.id) || String(p.name ?? '');
  }
  _labels() {
    const known = new Map(); // id -> {name, joinedAt}
    const add = (x, joinedAt) => {
      if (!x || typeof x.id !== 'string') return;
      const prev = known.get(x.id);
      const j = Number.isFinite(joinedAt) ? joinedAt : prev?.joinedAt ?? Infinity;
      known.set(x.id, { name: String(x.name ?? prev?.name ?? '').trim(), joinedAt: Math.min(j, prev?.joinedAt ?? Infinity) });
    };
    for (const r of this.state?.roster || []) add(r, Number(r.joinedAt));
    for (const r of this.present) add(r, Number(r.joinedAt));
    for (const r of this.round?.players || []) add(r);
    for (const r of this.state?.results?.ranking || []) add(r);
    const sig = JSON.stringify([...known].sort());
    if (sig === this._labelSig) return this._labelMap;
    const order = [...known].sort((a, b) => a[1].joinedAt - b[1].joinedAt || (a[0] < b[0] ? -1 : 1));
    const count = new Map();
    const out = new Map();
    for (const [id, { name }] of order) {
      const k = name.toLocaleLowerCase('he');
      const n = (count.get(k) || 0) + 1;
      count.set(k, n);
      out.set(id, n === 1 ? name : `${name} ${n}`);
    }
    this._labelSig = sig; this._labelMap = out;
    return out;
  }

  /** Players to display (max 5) */
  get players() { return this._ordered().slice(0, MAX_PLAYERS); }

  persistSession() {
    if (!this.me) return;
    const v = JSON.stringify({ code: this.code, id: this.me.id, joinedAt: this.me.joinedAt, ts: Date.now() });
    try { localStorage.setItem(SESSION_KEY, v); sessionStorage.setItem(SESSION_KEY, v); } catch {}
  }

  async connect() {
    const prev = await loadSession(this.code);
    const profile = this.profile;
    this.me = {
      id: prev?.id || profile.id + '-' + Math.random().toString(36).slice(2, 6),
      name: profile.name, avatar: profile.avatar, color: profile.color,
      joinedAt: prev?.joinedAt || Date.now(),
    };
    this.resumed = !!prev;
    activeRoomId = this.me.id;
    this.t = createTransport(this.code, this.me);
    this.t.onMessage((m) => this._onMessage(m));
    this.t.onPresence((list) => this._onPresence(list));
    this.t.onStatus((s) => {
      const was = this.status;
      this.status = s;
      // away from the room: count the time; more than 60s → this round is over for me, I join the next one
      if (s !== 'online') this._offSince ??= Date.now();
      else if (this._offSince) { const gap = Date.now() - this._offSince; this._offSince = null; if (gap > RECONNECT_MS) this._awayTooLong(); }
      if (was !== s) this.emit('status', s);
      // after a reconnect (e.g. phone wake), ask the room for the latest state; a stale host steps down on a higher version
      if (s === 'online' && this.connected) this.t.send('hello', { meta: this.me });
    });
    await this.t.connect();
    this.persistSession();
    this._persistTimer = setInterval(() => this.persistSession(), 5000);
    this._lastTickAt = Date.now();
    this._tick = setInterval(() => {
      // a frozen page (app in the background, screen off) does not run timers: a long gap = away from the room
      const now = Date.now();
      if (now - this._lastTickAt > RECONNECT_MS) this._awayTooLong();
      this._lastTickAt = now;
      this._hostTick();
    }, 1000);
    this.t.send('hello', { meta: this.me });

    const others = () => this.present.filter((p) => p.id !== this.me.id);
    if (this.create && others().length === 0) {
      this._becomeHost(true);
    } else {
      const t0 = Date.now();
      let resent = false;
      while (!this.state && Date.now() - t0 < 6000) {
        await new Promise((r) => setTimeout(r, 250));
        if (!resent && Date.now() - t0 > 2500) { resent = true; this.t.send('hello', { meta: this.me }); }
      }
      if (!this.state) {
        if (others().length === 0) {
          if (this.create) this._becomeHost(true);
          else { await this.leave(); throw new Error('notfound'); }
        } else if (this._ordered()[0]?.id === this.me.id) this._becomeHost(true);
      }
    }
    if (this._isOverflow()) { await this.leave(); throw new Error('full'); }
    this.connected = true;
    this.status = 'online';
    this.emit('change');
  }

  _isOverflow() {
    if (!this.me) return false;
    const idx = this._ordered().findIndex((p) => p.id === this.me.id);
    return idx >= MAX_PLAYERS && !this.inRound;
  }

  _becomeHost(fresh) {
    const prev = this.state;
    // rebase the running round onto my clock
    const round = prev?.round ? { ...prev.round, startAt: prev.round.startAt - this.clockOffset } : null;
    const next = prev?.next ? { ...prev.next, at: prev.next.at - this.clockOffset } : null;
    this.clockOffset = 0;
    this.state = {
      v: (prev?.v || 0) + 1,
      hostId: this.me.id,
      code: this.code,
      phase: prev?.phase || 'lobby',
      settings: prev?.settings || { ...DEFAULT_GAME_SETTINGS, ...(this.defaultSettings || {}) },
      round,
      results: prev?.results || null,
      routes: prev?.routes || {},
      roster: prev?.roster || [],
      board: prev?.board || {},
      pairs: prev?.pairs || [],
      next,
      msg: null,
    };
    if (!fresh) this.emit('host-changed');
    this._updateRoster();
    this._broadcastState();
    this._armNext();
  }

  /** Heartbeat / resend without changing the version */
  _broadcastState() {
    if (!this.isHost) return;
    this.state.hostNow = Date.now();
    this.t.send('state', { state: this.state });
    this.emit('change');
  }
  /** A real state change: bump the version, then broadcast */
  _commit() {
    if (!this.isHost) return;
    this.state.v++;
    this._broadcastState();
  }

  _winsTie(otherHostId) {
    const a = this.present.find((p) => p.id === otherHostId);
    if (!a) return true;
    return this.me.joinedAt < a.joinedAt || (this.me.joinedAt === a.joinedAt && this.me.id < a.id);
  }

  _onMessage(m) {
    switch (m.type) {
      case 'state': {
        const s = m.state;
        if (!s) return;
        if (this.state) {
          if (s.v < this.state.v) { if (this.isHost && s.hostId !== this.me.id) this._broadcastState(); return; }
          if (s.v === this.state.v && s.hostId !== this.state.hostId && this.isHost && this._winsTie(s.hostId)) { this._broadcastState(); return; }
        }
        const wasHost = this.isHost;
        const prevPhase = this.state?.phase;
        const prevRound = this.state?.round?.id;
        this.clockOffset = (s.hostNow || Date.now()) - Date.now();
        this.state = s;
        if (s.round?.id !== prevRound) {
          this.routes = {}; this.absentSince = {}; this.leftIds = new Set();
          for (const [k, v] of Object.entries(this.progress)) if (v.roundId !== s.round?.id) delete this.progress[k];
        }
        if (s.routes) for (const [pid, path] of Object.entries(s.routes)) this.routes[pid] = path;
        if (wasHost && !this.isHost) { this.emit('host-changed'); this._clearHostTimers(); }
        if (s.phase === 'results') this._sendRouteOnRoundEnd();
        this.emit('change');
        if (prevPhase !== s.phase || prevRound !== s.round?.id) this.emit('phase', s.phase);
        if (this.connected && this._isOverflow()) this.emit('full');
        break;
      }
      case 'vtalk':
      case 'vpart':
      case 'vsig':
      case 'vstream':
      case 'vcap':
      case 'react':
        // walkie-talkie / reactions: handled by the room's walkie engine (src/lib/walkie.js)
        if (typeof m.from === 'string') this.emit(m.type, m);
        break;
      case 'bye':
        this.leftIds.add(m.from);
        this.emit('progress');
        if (this.isHost) this._checkRoundEnd();
        break;
      case 'hello':
        if (this.isHost) { this._updateRoster(); this._broadcastState(); }
        break;
      case 'progress': {
        if (!m.roundId || m.roundId !== this.round?.id) return;
        const prev = this.progress[m.from];
        if (prev && prev.roundId === m.roundId && isDone(prev.status) && !isDone(m.status)) return; // no replays after finishing
        this.progress[m.from] = { roundId: m.roundId, clicks: m.clicks, status: m.status, elapsed: m.elapsed };
        this.emit('progress');
        if (this.isHost) this._checkRoundEnd();
        break;
      }
      case 'route':
        if (m.roundId !== this.round?.id) return;
        this.routes[m.from] = m.path;
        if (this.isHost) { this.state.routes = { ...(this.state.routes || {}), [m.from]: m.path }; this._commit(); }
        this.emit('routes');
        break;
    }
  }

  _onPresence(list) {
    const before = new Set(this.present.map((p) => p.id));
    // presence comes from other devices: keep only well-formed entries, clamp names
    this.present = (Array.isArray(list) ? list : []).filter((p) => p && typeof p.id === 'string')
      .map((p) => ({ ...p, name: String(p.name ?? '').slice(0, 16) || '?', joinedAt: Number(p.joinedAt) || 0 }));
    list = this.present;
    const now = Date.now();
    const ids = new Set(list.map((p) => p.id));
    for (const p of this.round?.players || []) {
      if (!ids.has(p.id)) this.absentSince[p.id] ??= now;
      else delete this.absentSince[p.id];
    }
    const joined = list.filter((p) => !before.has(p.id) && p.id !== this.me?.id);
    if (joined.length && before.size) this.emit('joined', joined);

    if (this.state) {
      if (!ids.has(this.state.hostId)) {
        // host left → first remaining player (admission order) becomes host
        if (this._ordered()[0]?.id === this.me.id) this._becomeHost(false);
      } else if (this.isHost) {
        this._updateRoster();
        this._commit();
      }
    }
    if (this.connected && this._isOverflow()) this.emit('full');
    this.emit('presence');
  }

  _updateRoster() {
    if (!this.isHost) return;
    const ids = new Set(this.present.map((p) => p.id));
    const inRound = new Set((this.round?.players || []).map((p) => p.id));
    const now = Date.now();
    // keep present members, and round members who may still reconnect (≤60s); then append newcomers
    const kept = (this.state.roster || []).filter((r) => ids.has(r.id) || (inRound.has(r.id) && this.state.phase === 'playing' && now - (this.absentSince[r.id] || now) <= RECONNECT_MS));
    const keptIds = new Set(kept.map((r) => r.id));
    const fresh = this.present.filter((p) => !keptIds.has(p.id)).sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    this.state.roster = [...kept, ...fresh].map(({ id, name, avatar, color, joinedAt }) => ({ id, name, avatar, color, joinedAt }));
  }

  // ---------- host actions ----------
  updateSettings(patch) {
    if (!this.isHost) return;
    this.state.settings = { ...this.state.settings, ...patch };
    this._commit();
  }

  /** A random pair that was never played in this room session (same category / difficulty). */
  async _randomPair(s = this.state.settings) {
    const used = new Set(this.state.pairs || []);
    const titles = (this.state.pairs || []).flatMap((k) => k.split('\u0001')).slice(-60);
    // avoid recently used titles first; small categories relax that (a played pair itself is never repeated)
    let lastErr = null;
    for (const exclude of [titles, titles, titles.slice(-20), titles.slice(-6), [], [], [], []]) {
      try {
        const pair = await pickPair({ category: s.category, difficulty: s.difficulty, exclude });
        if (!used.has(pairKey(pair.start, pair.target))) return pair;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('לא נמצא זוג חדש');
  }
  /** Start choosing the next pair while the result screen counts down (host only, local). */
  _prefetchPair() {
    const s = this.state.settings;
    const sig = JSON.stringify([s.category, s.difficulty, this.state.pairs?.length]);
    const p = this._randomPair(s);
    p.catch(() => {});
    this._prefetch = { sig, p };
  }

  /** auto = next round after the result countdown: always a new random pair with the room settings. */
  async startRound({ auto = false } = {}) {
    if (!this.isHost || this.busy) return;
    this.busy = true;
    this.state.msg = 'בוחרים זוג ערכים…';
    this.state.next = null;
    this._clearNextTimer();
    this._commit();
    try {
      const s = this.state.settings;
      let pair;
      if (!auto && s.customStart && s.customTarget) pair = await customPair(s.customStart, s.customTarget);
      else {
        const sig = JSON.stringify([s.category, s.difficulty, this.state.pairs?.length]);
        const pre = this._prefetch?.sig === sig ? this._prefetch.p : null;
        this._prefetch = null;
        pair = (pre && await pre.catch(() => null)) || await this._randomPair(s);
      }
      const forbidden = s.mode === 'forbidden' ? await pickForbidden(pair.start, pair.target) : null;
      if (!this.isHost) return; // lost host status while choosing
      this.state.pairs = [...(this.state.pairs || []), pairKey(pair.start, pair.target)];
      const players = this.players.map(({ id, name, avatar, color }) => ({ id, name, avatar, color }));
      this.progress = {};
      this.routes = {};
      this.absentSince = {};
      this.leftIds = new Set();
      this.state.round = {
        id: Math.random().toString(36).slice(2, 10),
        start: pair.start, target: pair.target, forbidden,
        startAt: Date.now() + 6000,
        limit: timeLimitMs(s),
        settings: { ...s },
        players,
      };
      this.state.results = null;
      this.state.routes = {};
      this.state.phase = 'playing';
      this.state.msg = null;
      this._commit();
      this.emit('phase', 'playing');
    } catch (e) {
      if (this.isHost) { this.state.msg = null; this._commit(); }
      throw e;
    } finally {
      this.busy = false;
    }
  }

  backToLobby() {
    if (!this.isHost) return;
    this.state.phase = 'lobby';
    this.state.next = null;
    this._clearNextTimer();
    this._commit();
    this.emit('phase', 'lobby');
  }

  /** Host: pause the countdown to the next round ("עצור"). */
  pauseNext() {
    const n = this.state?.next;
    if (!this.isHost || this.state.phase !== 'results' || !n || n.paused) return;
    this.state.next = { at: n.at, paused: true, left: Math.max(0, n.at - Date.now()) };
    this._clearNextTimer();
    this._commit();
  }
  /** Host: continue the paused countdown ("המשך"). */
  resumeNext() {
    const n = this.state?.next;
    if (!this.isHost || this.state.phase !== 'results' || !n?.paused) return;
    this.state.next = { at: Date.now() + Math.max(1000, n.left ?? NEXT_ROUND_MS), paused: false };
    this._commit();
    this._armNext();
  }
  /** ms until the next round on this device's clock (null = no countdown), and whether it is paused. */
  nextIn() {
    const n = this.state?.next;
    if (!n || this.phase !== 'results') return null;
    return { ms: n.paused ? n.left : Math.max(0, this.hostToLocal(n.at) - Date.now()), paused: !!n.paused };
  }

  _clearNextTimer() { clearTimeout(this._nextTimer); this._nextTimer = null; }
  _clearHostTimers() { this._clearNextTimer(); clearTimeout(this._arrivalTimer); this._arrivalTimer = null; this._prefetch = null; }
  _armNext() {
    this._clearNextTimer();
    const n = this.state?.next;
    if (!this.isHost || this.state.phase !== 'results' || !n || n.paused) return;
    this._nextTimer = setTimeout(() => { this._nextTimer = null; this._autoNext(); }, Math.max(0, n.at - Date.now()) + 20);
  }
  /** Countdown over: next round with a new pair – or back to the lobby when only one player is left. */
  _autoNext() {
    const n = this.state?.next;
    if (!this.isHost || this.state.phase !== 'results' || !n || n.paused || this.busy) return;
    if (Date.now() < n.at) { this._armNext(); return; }
    if (this.players.length < 2) { this.state.msg = null; this.backToLobby(); return; }
    this.startRound({ auto: true }).catch(() => {
      if (!this.isHost) return;
      this.state.msg = 'לא הצלחנו לבחור זוג ערכים – נסו שוב';
      this.backToLobby();
    });
  }

  _hostTick() {
    if (!this.isHost || !this.state) return;
    if (this.state.phase === 'playing') this._checkRoundEnd();
    if (this.state.phase === 'results' && this.state.next && !this.state.next.paused && !this._nextTimer) this._armNext();
    if (!this._lastBeat || Date.now() - this._lastBeat > 4000) { this._lastBeat = Date.now(); this._broadcastState(); }
  }

  _pr(p) { const pr = this.progress[p.id]; return pr && pr.roundId === this.round?.id ? pr : null; }

  _checkRoundEnd() {
    const r = this.round;
    if (!r || this.state.phase !== 'playing') return;
    // first arrival ends the round for everyone; a short window lets near-simultaneous arrivals compete on elapsed time
    if (r.players.some((p) => this._pr(p)?.status === 'finished')) {
      if (!this._arrivalTimer) this._arrivalTimer = setTimeout(() => this._decideWinner(r.id), TIE_WINDOW_MS);
      return;
    }
    const now = Date.now();
    const allDone = r.players.every((p) => {
      const pr = this._pr(p);
      if (pr && isDone(pr.status)) return true;
      if (this.leftIds.has(p.id) && !this.present.some((x) => x.id === p.id)) return true;
      // a disconnected player does not hold the round up (they can still come back within 60s while it runs)
      return !!this.absentSince[p.id];
    });
    const timeUp = r.limit && now > r.startAt + r.limit + 2500;
    if (allDone || timeUp) this._finishRound();
  }

  _decideWinner(roundId) {
    this._arrivalTimer = null;
    const r = this.round;
    if (!this.isHost || !r || r.id !== roundId || this.state.phase !== 'playing') return;
    const fin = r.players.map((p) => ({ p, pr: this._pr(p) })).filter((x) => x.pr?.status === 'finished');
    if (!fin.length) return;
    const el = (x) => (Number.isFinite(x.pr.elapsed) ? x.pr.elapsed : Infinity);
    fin.sort((a, b) => el(a) - el(b) || (a.pr.clicks || 0) - (b.pr.clicks || 0) || (a.p.id < b.p.id ? -1 : 1));
    this._finishRound(fin[0].p.id);
  }

  _finishRound(winnerId = null) {
    const r = this.round;
    clearTimeout(this._arrivalTimer); this._arrivalTimer = null;
    const list = r.players.map((p) => {
      const pr = this._pr(p) || { clicks: 0, status: 'playing', elapsed: null };
      let status = pr.status;
      // finished after the winner's arrival was decided (or lost the tie-break) still shows as arrived, but ranks after
      if (status === 'playing') status = this.absentSince[p.id] || this.leftIds.has(p.id) ? 'left' : winnerId ? 'stopped' : r.limit ? 'timeout' : 'left';
      return { ...p, clicks: pr.clicks || 0, elapsed: pr.elapsed ?? (r.limit || 0), status };
    });
    // in a room the first arrival wins (every mode): finishers by elapsed time, the winner first
    const ranking = rankPlayers('race', list);
    if (winnerId) {
      const w = ranking.findIndex((p) => p.id === winnerId);
      if (w > 0) ranking.unshift(...ranking.splice(w, 1));
      ranking.forEach((p) => { if (p.rank) p.rank = ranking.filter((x) => x.rank).indexOf(p) + 1; });
    }
    // room scoreboard (round wins), kept for the room session
    const board = { ...(this.state.board || {}) };
    let first = Object.keys(board).length;
    for (const p of r.players) {
      const prev = board[p.id];
      board[p.id] = { name: p.name, avatar: p.avatar, color: p.color, wins: (prev?.wins || 0) + (p.id === winnerId ? 1 : 0), first: prev?.first ?? first++ };
    }
    this.state.board = board;
    this.state.results = { roundId: r.id, winnerId, ranking, mode: r.settings.mode };
    this.state.next = { at: Date.now() + NEXT_ROUND_MS, paused: false };
    this.state.phase = 'results';
    // the host's own route goes out with the round end; the others answer it with theirs
    const mine = this._myRoute?.roundId === r.id ? this._myRoute.path : null;
    if (mine) { this.routes[this.me.id] = mine; this.state.routes = { ...(this.state.routes || {}), [this.me.id]: mine }; this._routeSent = r.id; }
    this._commit();
    this.emit('phase', 'results');
    this._armNext();
    this._prefetchPair();
  }

  /** The local player's route, kept on this device only until the round ends (routes stay hidden during play). */
  trackRoute(roundId, path) { this._myRoute = { roundId, path: path.map((x) => ({ ...x })) }; }
  _sendRouteOnRoundEnd() {
    const res = this.state?.results;
    if (!res || res.roundId !== this.round?.id || this._routeSent === res.roundId) return;
    if (this._myRoute?.roundId !== res.roundId) return;
    this._routeSent = res.roundId;
    this.sendRoute(this._myRoute.path, res.roundId);
  }
  /** Back after more than 60s away (page stayed open): out of this round, wait in the lobby for the next one. */
  _awayTooLong() {
    const r = this.round;
    if (!r || this.phase !== 'playing' || !this.inRound || this.sittingOut) return;
    const mine = this.progress[this.me.id];
    if (mine?.roundId === r.id && isDone(mine.status)) return;
    this.sitOut();
    this.emit('sat-out');
  }
  /** Out of the running round (back after more than 60s): sit it out and join the next one. */
  sitOut() {
    const r = this.round;
    if (!r || this.phase !== 'playing' || !this.inRound) return;
    this.satOut = r.id;
    const clicks = this.progress[this.me.id]?.roundId === r.id ? this.progress[this.me.id].clicks || 0 : 0;
    const msg = { roundId: r.id, clicks, status: 'left', elapsed: null };
    this.progress[this.me.id] = msg;
    this.t.send('progress', msg);
    if (this.isHost) this._checkRoundEnd();
    this.emit('change');
  }

  // ---------- player actions ----------
  sendProgress(p, roundId = this.round?.id) {
    if (!this.round || roundId !== this.round.id) return; // never report a finished round into a new one
    const msg = { roundId, clicks: p.clicks, status: p.status, elapsed: p.elapsed };
    this.progress[this.me.id] = msg;
    this.t.send('progress', msg);
    this.emit('progress');
    if (this.isHost) this._checkRoundEnd();
  }
  sendRoute(path, roundId = this.round?.id) {
    if (!this.round || roundId !== this.round.id) return;
    this._routeSent = roundId;
    this.routes[this.me.id] = path;
    this.t.send('route', { roundId, path });
    if (this.isHost) { this.state.routes = { ...(this.state.routes || {}), [this.me.id]: path }; this._commit(); }
    this.emit('routes');
  }

  async leave() {
    clearInterval(this._tick); clearInterval(this._persistTimer); this._clearHostTimers();
    // tell the room this is a deliberate exit, so nobody waits 60s for a reconnect
    if (this.connected && this.me) { try { this.t?.send('bye', { roundId: this.round?.id || null }); } catch {} }
    this.connected = false;
    try { localStorage.removeItem(SESSION_KEY); sessionStorage.removeItem(SESSION_KEY); } catch {}
    activeRoomId = null;
    await this.t?.close();
    this.emit('left');
    this.listeners.clear();
  }
}

/** Max wait for the previous room to disconnect when switching rooms; after that it keeps closing in the background. */
export const LEAVE_WAIT_MS = 2000;
/** room.leave(), but resolve after at most `ms` (slow / broken network must not block the next screen). Never rejects. */
export function leaveWithin(room, ms = LEAVE_WAIT_MS) {
  const done = Promise.resolve().then(() => room.leave()).catch(() => {});
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([done, timeout]).finally(() => clearTimeout(timer));
}
