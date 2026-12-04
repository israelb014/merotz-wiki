import { icon, avatarBadge, colorHex } from '../lib/icons.js';
import { esc, on } from '../lib/dom.js';
import { go, navToken } from '../lib/router.js';
import { appBar, confirmDialog, toast } from '../lib/ui.js';
import { MODES, catName, diffName, STATUS_LABEL } from '../lib/modes.js';
import { MAX_PLAYERS } from '../config.js';
import { Room, leaveWithin, LEAVE_WAIT_MS, recentRoomCode } from '../lib/room.js';
import { state } from '../lib/store.js';
import { ctx } from '../app.js';
import { copyText, shareRoom } from '../lib/share.js';
import { roomLink } from '../lib/links.js';
import { play } from '../lib/sound.js';
import { attachRoom } from '../room-coordinator.js';
import { transportKind } from '../lib/transport.js';
import { mountWalkie, voiceToggleHtml } from './walkie-ui.js';
import { walkieFor } from '../lib/walkie.js';

export const inviteUrl = (code) => roomLink(code);

function showError(app, code, kind) {
  const msg = kind === 'full' ? 'החדר מלא' : kind === 'notfound' ? 'החדר לא נמצא' : 'לא הצלחנו להתחבר לחדר';
  const sub = kind === 'full' ? `בחדר כבר ${MAX_PLAYERS} שחקנים.` : kind === 'notfound' ? 'בדקו את הקוד ונסו שוב, או פתחו חדר חדש.' : 'בדקו את החיבור לאינטרנט ונסו שוב.';
  app.innerHTML = `<main class="screen">${appBar({ title: 'חדר משחק', navy: true })}
    <div class="card center stack mt-l room-error">${icon(kind === 'full' ? 'users' : 'info', { size: 44 })}<h2 class="h-lg">${msg}</h2><p class="muted" style="margin:0">${sub}</p>
    <button class="btn primary" data-go="/join">${icon('keyboard')} קוד אחר</button><button class="btn" data-go="/">${icon('home')} לתפריט</button></div></main>`;
  on(app, 'click', '[data-go]', (ev, t) => go(t.dataset.go, { replace: true }));
  app.querySelector('[data-back]').onclick = () => go('/', { replace: true });
}

export default async function lobby(app, q) {
  const code = q.code;
  if (!/^\d{4}$/.test(code || '')) { go('/', { replace: true }); return; }
  const token = navToken();
  if (q.full === '1') { showError(app, code, 'full'); return; }

  let fresh = false;
  if (!ctx.room || ctx.room.code !== code) {
    fresh = true;
    // "connecting" first: never a blank screen while the previous room disconnects
    const again = recentRoomCode() === code; // was in this room in the last 60s (reload / app restart)
    app.innerHTML = `<main class="screen">${appBar({ title: 'חדר משחק', navy: true })}<div class="center mt-l"><div class="spinner"></div><p class="muted" id="connecting">${again ? 'מתחבר מחדש…' : `מתחבר לחדר ${esc(code)}…`}</p></div></main>`;
    app.querySelector('[data-back]').onclick = () => go('/', { replace: true });
    if (ctx.room) {
      const prev = ctx.room;
      ctx.room = null; // its events are ignored from now on (room-coordinator checks ctx.room)
      await leaveWithin(prev, LEAVE_WAIT_MS); // slow network: carry on after 2s, the old room keeps closing in the background
      if (navToken() !== token) return;
    }
    const room = new Room({ code, profile: state.profile, create: q.create === '1' });
    room.defaultSettings = { allowBack: state.settings.allowBack, allowFind: state.settings.allowFind };
    try {
      await room.connect();
    } catch (e) {
      if (navToken() !== token) return;
      showError(app, code, e.message);
      return;
    }
    if (navToken() !== token) { await room.leave(); return; } // user left while connecting
    ctx.room = room;
    ctx.pending = null;
    attachRoom(room);
  }
  const room = ctx.room;
  // reconnected (reload / app restart) in the middle of a round: back within 60s (same player) → the same round;
  // otherwise this device is a new player and waits here for the next round
  if (fresh && room.phase === 'playing' && room.inRound && !room.resumed) room.sitOut();
  // in a running round (reconnect within 60s / browser back from the game): return to the game
  if (room.phase === 'playing' && room.inRound && !room.sittingOut) { ctx.pending = null; go('/pregame', { replace: true }); return; }

  let lastSig = '';
  const render = () => {
    if (!app.isConnected) return;
    const sig = JSON.stringify([room.players.map((p) => [p.id, room.label(p), p.color, p.avatar]), room.hostId, room.settings, room.phase, room.inRound, room.sittingOut, room.state?.msg, room.busy, room.status,
      room.phase === 'playing' ? Object.entries(room.progress).map(([k, v]) => [k, v.status]) : 0]);
    if (sig === lastSig) return;
    lastSig = sig;
    const st = room.state;
    const s = room.settings;
    const players = room.players;
    const isHost = room.isHost;
    const midRound = room.phase === 'playing' && (!room.inRound || room.sittingOut);
    const between = room.phase === 'results';
    const slots = Array.from({ length: MAX_PLAYERS }, (_, i) => players[i] || null);
    app.innerHTML = `<main class="screen lobby">
      ${appBar({ title: 'חדר משחק', navy: true, backLabel: 'יציאה מהחדר' })}
      <section class="card code-card">
        <button class="code-big num ltr" id="code-copy" aria-label="קוד חדר ${code} – לחצו להעתקת הקוד">${code}</button>
        <svg class="code-deco" viewBox="0 0 200 40" fill="none" aria-hidden="true"><path d="M10 30h70m40-18 30 14 25-12 25 8" stroke="var(--primary)" stroke-width="2" stroke-linecap="round"/><circle cx="80" cy="30" r="4" fill="var(--card)" stroke="var(--ink)" stroke-width="2"/><circle cx="150" cy="26" r="3" fill="var(--card)" stroke="var(--ink-3)" stroke-width="1.5"/><circle cx="175" cy="14" r="3" fill="var(--card)" stroke="var(--ink-3)" stroke-width="1.5"/></svg>
        <p class="code-hint muted small">לחצו על הקוד כדי להעתיק אותו</p>
        <div class="code-actions one">
          <button class="btn sm rect" id="share-room">${icon('share', { size: 20 })} שתף הזמנה לחדר</button>
        </div>
        ${transportKind() === 'local' ? '<p class="muted small center" style="margin:8px 0 0">מצב בדיקה מקומי</p>' : ''}
      </section>
      ${room.status !== 'online' ? `<div class="banner reconnecting" role="status"><span class="spinner sm"></span> מתחבר מחדש…</div>` : ''}
      ${midRound ? `<div class="banner">${icon('hourglass')} סיבוב בעיצומו – תצטרפו אוטומטית לסיבוב הבא</div>` : ''}
      ${between ? `<div class="banner">${icon('hourglass')} הסיבוב הבא מתחיל בעוד רגע – תצטרפו אליו אוטומטית</div>` : ''}
      <section class="slots" aria-label="שחקנים">
        ${slots.map((p, i) => p ? `<div class="slot filled" data-pid="${esc(p.id)}" style="--pc:${colorHex(p.color)}">
            <span class="slot-name">${p.id === room.hostId ? `${icon('crown', { size: 20 })} ` : ''}${esc(room.label(p))}${p.id === room.me.id ? ' <small>(את/ה)</small>' : ''}${midRound && room.round?.players.some((x) => x.id === p.id) ? ` <small>· ${STATUS_LABEL[room.progress[p.id]?.status || 'playing']}</small>` : ''}</span>
            ${avatarBadge(p, 46, 'slot-av')}<b class="slot-num num">${i + 1}</b>
          </div>` : `<div class="slot empty"><span class="slot-name">ממתין...</span><b class="slot-num num">${i + 1}</b></div>`).join('')}
      </section>
      <button class="card settings-card ${isHost ? 'editable' : ''}" id="settings" ${isHost ? '' : 'tabindex="-1"'}>
        <span class="settings-title">הגדרות${isHost ? ` <span class="muted small">· לחצו לשינוי</span>` : ''}</span>
        <span class="settings-chips">
          <span class="tag">${MODES[s.mode].name}${s.mode === 'clock' ? ` · ${s.timeLimit} דק׳` : ''}</span>
          ${s.customStart && s.customTarget ? `<span class="tag">${esc(s.customStart)} ← ${esc(s.customTarget)}</span>` : `<span class="tag">${catName(s.category)}</span><span class="tag">${diffName(s.difficulty)}</span>`}
        </span>
        <span class="settings-rules muted small">${s.allowBack ? 'חזרה מותרת (+1)' : 'בלי חזרה'} · ${s.allowFind ? 'חיפוש בערך מותר' : 'בלי חיפוש בערך'}</span>
      </button>
      ${voiceToggleHtml(walkieFor(room).playEnabled)}
      ${st?.msg ? `<p class="center muted">${esc(st.msg)}</p>` : ''}
      <div class="sticky-cta">
        ${isHost ? `<button class="btn primary rect" id="start" ${room.busy || midRound ? 'disabled' : ''}>${room.busy ? '<span class="spinner sm"></span> בוחר זוג…' : 'התחל'}</button>`
          : `<button class="btn primary rect" disabled>${midRound ? 'ממתינים לסוף הסיבוב…' : between ? 'הסיבוב הבא מתחיל בקרוב…' : 'ממתינים שהמארח יתחיל…'}</button>`}
      </div>
    </main>`;
    app.querySelector('[data-back]').onclick = leave;
    app.querySelector('#voice-play').onchange = (e) => {
      walkieFor(room).playEnabled = e.target.checked;
      e.target.closest('.voice-row').querySelector('.ic-wrap').innerHTML = icon(e.target.checked ? 'volume' : 'volumeOff');
    };
    walkieUi?.decorate();
    app.querySelector('#code-copy').onclick = async () => { await copyText(code); toast('הקוד הועתק'); };
    app.querySelector('#share-room').onclick = () => shareRoom(state.profile?.name || room.me?.name, code);
    if (isHost) {
      app.querySelector('#settings').onclick = () => { ctx.roomSettingsDraft = { ...room.settings }; go('/modes', { query: { ctx: 'room' } }); };
      const start = app.querySelector('#start');
      if (start) start.onclick = async () => {
        try { await room.startRound(); } catch (e) { toast(e.message || 'שגיאה בבחירת זוג'); lastSig = ''; render(); }
      };
    }
  };

  async function leave() {
    if (await confirmDialog({ title: 'לצאת מהחדר?', text: room.isHost && room.players.length > 1 ? 'מישהו אחר יהפוך למארח.' : '', ok: 'יציאה', danger: true })) {
      await room.leave(); ctx.room = null; go('/', { replace: true });
    }
  }

  const off = room.on((type, data) => {
    if (type === 'joined') play('join');
    if (['change', 'presence', 'progress', 'status'].includes(type)) render();
  });
  let walkieUi = null;
  render();
  walkieUi = mountWalkie(app, room, { where: 'lobby' });
  return () => { off(); walkieUi?.destroy(); };
}
