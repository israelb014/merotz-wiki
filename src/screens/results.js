import { icon, avatarBadge, colorHex } from '../lib/icons.js';
import { esc, on, ring, setRing, fmtTime, clicksLabel } from '../lib/dom.js';
import { go } from '../lib/router.js';
import { appBar, confirmDialog, toast } from '../lib/ui.js';
import { MODES, STATUS_LABEL } from '../lib/modes.js';
import { shareText, shareResult } from '../lib/share.js';
import { gameLink } from '../lib/links.js';
import { routeLine, routeVertical } from './route-view.js';
import { ctx, recordResult, startPending, soloSettings } from '../app.js';
import { msToJerusalemMidnight, loadJSON, pickPair, pickForbidden } from '../lib/data.js';
import { play } from '../lib/sound.js';
import { NEXT_ROUND_MS } from '../lib/room.js';
import { mountWalkie } from './walkie-ui.js';

const STATUS_TITLE = { finished: 'הגעת ליעד!', gaveup: 'ויתרת', failed: 'נכשל', dq: 'נפסלת', timeout: 'נגמר הזמן' };
const STATUS_ICON = { finished: 'trophy', gaveup: 'flag', failed: 'steps', dq: 'ban', timeout: 'clock' };

export default function results(app) {
  if (ctx.room && (ctx.session?.kind === 'mp' || (ctx.room.inRound && !ctx.pending && ['playing', 'results'].includes(ctx.room.phase)))) return mpResults(app);
  const r = ctx.result;
  if (!r) { go('/', { replace: true }); return; }
  return soloResults(app, r);
}

function soloResults(app, r) {
  const won = r.status === 'finished';
  let ringHtml;
  if (r.kind === 'campaign') {
    const st = r.stars || 0;
    ringHtml = `<div class="stars-big" aria-label="${st} כוכבים">${[1, 2, 3].map((i) => `<span class="${i <= st ? 'on' : ''}" style="animation-delay:${i * 180}ms">${icon(i <= st ? 'starFill' : 'star', { size: 46, sw: 1.6 })}</span>`).join('')}</div>`;
  } else if (r.par && won) {
    const pct = Math.min(1, r.par / r.clicks);
    ringHtml = ring({ size: 140, stroke: 11, pct, inner: `<b class="num" style="font-size:38px">${r.clicks}</b><span class="ring-sub">קליקים</span>` });
  } else {
    ringHtml = ring({ size: 140, stroke: 11, pct: won ? 1 : 0.25, cls: won ? '' : 'danger', inner: `<b class="num" style="font-size:38px">${r.clicks}</b><span class="ring-sub">קליקים</span>` });
  }
  const isDaily = r.kind === 'daily';
  app.innerHTML = `<main class="screen results">
    ${appBar({ title: isDaily ? 'אתגר יומי' : r.kind === 'campaign' ? `שלב ${r.levelId}` : 'תוצאה', end: '' })}
    <section class="card res-hero ${won ? 'win' : 'lose'}">
      <span class="res-badge">${icon(STATUS_ICON[r.status] || 'flag', { size: 20 })} ${STATUS_TITLE[r.status] || ''}</span>
      <div class="res-ring">${ringHtml}</div>
      <div class="res-stats">
        <div><b class="num">${r.clicks}</b><span>קליקים</span></div>
        <div><b class="num">${fmtTime(r.elapsed)}</b><span>זמן</span></div>
        ${r.par ? `<div><b class="num">${r.par}</b><span>המסלול הקצר</span></div>` : `<div><b>${MODES[r.mode]?.name || ''}</b><span>מצב</span></div>`}
      </div>
      ${r.par && won ? `<p class="res-note">${r.clicks <= r.par ? 'בדיוק כמו המסלול הקצר ביותר – מושלם!' : `${r.clicks - r.par} קליקים יותר מהמסלול הקצר ביותר`}</p>` : ''}
    </section>
    <section class="card mt">
      <h3 class="card-title">${icon('route', { size: 20 })} המסלול שלך</h3>
      ${routeVertical(r.path, { target: r.target, status: r.status })}
    </section>
    ${r.shortestPath?.length ? `<section class="card mt shortest">
      <h3 class="card-title">${icon('bolt', { size: 20 })} המסלול הקצר ביותר (${r.shortestPath.length - 1} קליקים)</h3>
      ${routeLine(r.shortestPath.map((t) => ({ t })), 'var(--success)')}
    </section>` : ''}
    ${isDaily ? `<section class="card mt center tomorrow"><span class="muted">האתגר הבא בעוד</span><b class="num" id="cd">--:--:--</b></section>` : ''}
    <div class="stack mt-l">
      ${r.kind === 'campaign' ? `<button class="btn primary" id="next">${icon('arrowUpLeft')} ${won ? 'לשלב הבא' : 'נסו שוב'}</button>` : ''}
      ${r.kind === 'solo' ? `<button class="btn primary" id="again">${icon('refresh')} משחק נוסף</button>` : ''}
      <button class="btn outline-strong" id="share">${icon('share')} שתף תוצאה</button>
      ${r.kind === 'campaign' ? `<button class="btn" data-go="/campaign">${icon('route')} למפת השלבים</button>` : ''}
      <button class="btn" data-go="/">${icon('home')} לתפריט הראשי</button>
    </div>
  </main>`;
  if (won) play('star');
  on(app, 'click', '[data-back]', () => go('/', { replace: true }));
  on(app, 'click', '[data-go]', (e, t) => go(t.dataset.go, { replace: true }));
  app.querySelector('#share').onclick = () => shareResult(shareText(r));
  const again = app.querySelector('#again');
  if (again) again.onclick = async () => {
    const s = { ...soloSettings(), ...r.settings };
    again.disabled = true; again.innerHTML = '<span class="spinner sm"></span> בוחר זוג ערכים…';
    try {
      const pair = await pickPair({ category: s.category, difficulty: s.difficulty, exclude: [r.start, r.target] });
      const forbidden = s.mode === 'forbidden' ? await pickForbidden(pair.start, pair.target) : null;
      startPending({ ...pair, forbidden, settings: { ...s, customStart: '', customTarget: '' }, kind: 'solo', meta: { category: s.category, difficulty: s.difficulty } });
    } catch (e) { toast(e.message || 'שגיאה'); again.disabled = false; again.innerHTML = `${icon('refresh')} משחק נוסף`; }
  };
  const next = app.querySelector('#next');
  if (next) next.onclick = async () => {
    const camp = await loadJSON('campaign');
    const levels = camp.worlds.flatMap((w) => w.levels.map((l) => ({ ...l, world: w })));
    const idx = levels.findIndex((l) => l.id === r.levelId);
    const lvl = won ? levels[idx + 1] : levels[idx];
    if (!lvl) { go('/campaign', { replace: true }); return; }
    const { startLevel } = await import('./campaign.js');
    startLevel(lvl);
  };
  let cdTimer;
  if (isDaily) {
    const cd = app.querySelector('#cd');
    const upd = () => { const ms = msToJerusalemMidnight(); const s = Math.floor(ms / 1000); cd.textContent = `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
    upd(); cdTimer = setInterval(upd, 1000);
  }
  return () => clearInterval(cdTimer);
}

// ---------------- multiplayer ----------------
const recordedRounds = new Set();

/** Room round: first arrival wins; result screen with an 8s countdown to the next round (host can pause). */
function mpResults(app) {
  const room = ctx.room;
  const g = ctx.session?.kind === 'mp' ? ctx.session : null;
  let off;
  let lastSig = '';
  let cdTimer = null;
  const render = () => {
    const st = room.state;
    if (!st || !app.isConnected) return;
    const sig = JSON.stringify([st.results?.roundId, st.results?.winnerId, st.results?.ranking?.map((p) => [p.id, p.status, p.rank]), Object.entries(room.routes).map(([k, v]) => [k, v?.length]), room.isHost, room.busy,
      st.next?.paused, room.phase, room.scoreboard.map((b) => [b.id, b.wins, b.present]),
      room.round?.players?.map((p) => [p.id, room.progress[p.id]?.status, room.progress[p.id]?.clicks])]);
    if (sig === lastSig) return;
    lastSig = sig;
    const res = st.results && st.results.roundId === room.round?.id ? st.results : null;
    if (!res) { renderWaiting(); walkieUi?.decorate(); return; }
    if (!recordedRounds.has(res.roundId)) {
      recordedRounds.add(res.roundId);
      const mine = res.ranking.find((p) => p.id === room.me.id);
      if (mine && g && g.meta?.roundId === res.roundId) recordResult(g, { kind: 'mp', rank: mine.rank, playerCount: res.ranking.length, roundId: res.roundId, winner: res.winnerId === room.me.id, players: res.ranking.map((p) => ({ name: room.label(p), color: p.color, avatar: p.avatar, clicks: p.clicks, elapsed: p.elapsed, status: p.status, rank: p.rank })) });
      if (res.winnerId && res.winnerId === room.me.id) play('win');
    }
    renderFinal(res);
    walkieUi?.decorate();
  };

  function renderWaiting() {
    stopCountdown();
    const r = room.round;
    if (!r) return;
    app.innerHTML = `<main class="screen results">
      ${appBar({ title: 'ממתינים לשאר השחקנים', back: false })}
      <section class="card stack">
        ${r.players.map((p) => {
          const pr = p.id === room.me.id ? g?.progress() : room.progress[p.id];
          const s = pr?.status || 'playing';
          return `<div class="wait-row">${avatarBadge(p, 40)}<b class="grow">${esc(room.label(p))}</b><span class="tag ${s === 'finished' ? 'success' : s === 'playing' ? '' : 'danger'}">${s === 'playing' ? `${pr?.clicks ?? 0} קליקים…` : STATUS_LABEL[s]}</span></div>`;
        }).join('')}
      </section>
      <div class="center mt-l"><div class="spinner"></div><p class="muted">הסיבוב נגמר כשמישהו מגיע ליעד</p></div>
    </main>`;
  }

  function renderFinal(res) {
    const rk = res.ranking;
    const winner = res.winnerId ? rk.find((p) => p.id === res.winnerId) : null;
    const isHost = room.isHost;
    const paused = !!room.state.next?.paused;
    const route = (id) => room.routes[id];
    const stopAt = (p) => {
      const path = route(p.id);
      if (!path?.length) return '<span class="muted">…</span>';
      return `${p.status === 'finished' ? 'הגיע/ה ל־' : 'עצר/ה ב־'}<b>${esc(path[path.length - 1].t)}</b>`;
    };
    const board = room.scoreboard;
    app.innerHTML = `<main class="screen results mp round-res">
      ${appBar({ title: 'סיום הסיבוב', backLabel: 'יציאה מהחדר' })}
      <section class="card rr-hero ${winner ? 'win' : 'none'}">
        ${winner ? `
          <span class="rr-crown">${icon('crown', { size: 44, sw: 1.6 })}</span>
          <span class="av big" style="--av:${colorHex(winner.color)}"><b>${esc(Array.from(String(winner.name || '?'))[0])}</b></span>
          <b class="rr-winner-name">${esc(room.label(winner))}</b>
          <span class="rr-sub">${winner.id === room.me.id ? 'ניצחת בסיבוב!' : 'ניצח/ה בסיבוב'} · <span class="num">${clicksLabel(winner.clicks)} · ${fmtTime(winner.elapsed)}</span></span>
          <div class="rr-route" aria-label="המסלול המנצח">${routeLine(route(winner.id), colorHex(winner.color), { status: 'finished' })}</div>`
        : `<span class="rr-none-ic">${icon('flag', { size: 40 })}</span>
          <b class="rr-none">אף אחד לא הגיע ליעד</b>
          <span class="rr-sub">${esc(room.round.start)} ← ${esc(room.round.target)}</span>`}
      </section>
      <section class="card rr-next ${paused ? 'paused' : ''}" aria-live="polite">
        <div class="rr-ring" id="next-ring">${ring({ size: 84, stroke: 8, pct: 1, inner: `<b class="num" id="next-sec">${Math.ceil(NEXT_ROUND_MS / 1000)}</b>` })}</div>
        <div class="rr-next-text">
          <b>${paused ? 'הספירה נעצרה' : 'הסיבוב הבא בעוד'}</b>
          <span class="muted small">${paused ? (isHost ? 'המשיכו או חזרו ללובי לשינוי הגדרות' : 'המארח עצר את הספירה') : 'זוג ערכים חדש, אותן הגדרות'}</span>
        </div>
        ${isHost ? `<div class="rr-host">${paused
          ? `<button class="btn sm rect primary" id="resume">${icon('play', { size: 18 })} המשך</button><button class="btn sm rect" id="to-lobby">${icon('gear', { size: 18 })} חזרה ללובי</button>`
          : `<button class="btn sm rect" id="pause">${icon('pause', { size: 18 })} עצור</button>`}</div>` : ''}
      </section>
      <section class="card rr-players">
        <h3 class="card-title">${icon('users', { size: 20 })} השחקנים בסיבוב</h3>
        ${rk.map((p) => `<div class="rr-row ${p.id === res.winnerId ? 'won' : ''}" data-pid="${esc(p.id)}">
          ${avatarBadge(p, 38)}
          <div class="rr-row-main">
            <div class="rr-row-head"><b>${esc(room.label(p))}</b><span class="tag ${p.status === 'finished' ? 'success' : p.status === 'stopped' ? '' : 'danger'}">${p.id === res.winnerId ? 'ניצח/ה' : STATUS_LABEL[p.status]}</span></div>
            <span class="rr-row-meta muted small"><span class="num rr-clicks">${clicksLabel(p.clicks)}</span> · <span class="rr-stop">${stopAt(p)}</span></span>
          </div>
        </div>`).join('')}
      </section>
      <section class="card board" aria-label="ניצחונות בחדר">
        <h3 class="card-title">${icon('trophy', { size: 20 })} ניצחונות בחדר</h3>
        ${board.map((b, i) => `<div class="board-row ${b.present ? '' : 'gone'} ${b.id === room.me.id ? 'me' : ''}" data-pid="${esc(b.id)}">
          <b class="board-pos num">${i + 1}</b>${avatarBadge(b, 32)}<span class="board-name">${esc(room.label(b))}</span>
          <span class="board-wins" aria-label="${b.wins} ניצחונות">${icon('crown', { size: 16, sw: 2 })}<b class="num">${b.wins}</b></span>
        </div>`).join('')}
      </section>
      <div class="stack mt">
        <button class="btn outline-strong" id="share">${icon('share')} שתף תוצאה</button>
        <button class="btn" id="leave-room">${icon('exit')} יציאה מהחדר</button>
      </div>
    </main>`;
    app.querySelector('[data-back]').onclick = leave;
    app.querySelector('#leave-room').onclick = leave;
    app.querySelector('#share').onclick = () => {
      const lines = [`מרוץ ויקי · ${MODES[res.mode]?.name}`, `${room.round.start} ← ${room.round.target}`,
        winner ? `ניצחון בסיבוב: ${room.label(winner)} (${clicksLabel(winner.clicks)} · ${fmtTime(winner.elapsed)})` : 'אף אחד לא הגיע ליעד',
        ...rk.filter((p) => p.id !== res.winnerId).map((p) => `${room.label(p)}: ${STATUS_LABEL[p.status]} · ${clicksLabel(p.clicks)}`), gameLink()];
      shareResult(lines.join('\n'));
    };
    const btn = (id, fn) => { const b = app.querySelector(id); if (b) b.onclick = fn; };
    btn('#pause', () => room.pauseNext());
    btn('#resume', () => room.resumeNext());
    btn('#to-lobby', () => room.backToLobby());
    startCountdown();
  }

  // the countdown ring runs on its own timer – the rest of the screen only re-renders when something changes
  function startCountdown() {
    stopCountdown();
    const tickCd = () => {
      const n = room.nextIn();
      const ringEl = app.querySelector('#next-ring .ring');
      const sec = app.querySelector('#next-sec');
      if (!ringEl || !sec) return;
      if (!n) { setRing(ringEl, 0); sec.textContent = '0'; return; }
      setRing(ringEl, n.ms / NEXT_ROUND_MS);
      const s = String(Math.ceil(n.ms / 1000));
      if (sec.textContent !== s) sec.textContent = s;
    };
    tickCd();
    cdTimer = setInterval(tickCd, 100);
  }
  function stopCountdown() { clearInterval(cdTimer); cdTimer = null; }

  async function leave() {
    if (await confirmDialog({ title: 'לצאת מהחדר?', ok: 'יציאה', danger: true })) {
      await room.leave(); ctx.room = null; go('/', { replace: true });
    }
  }
  off = room.on((type) => { if (['change', 'progress', 'routes', 'presence'].includes(type)) render(); });
  // the walkie-talkie works on the round result screen too (rings on the players / scoreboard avatars)
  const walkieUi = mountWalkie(app, room, { where: 'results' });
  render();
  return () => { off?.(); stopCountdown(); walkieUi.destroy(); };
}
