// Walkie-talkie button + emoji reactions (rooms only): mounted by the lobby and the game screen.
import { icon, colorHex } from '../lib/icons.js';
import { esc } from '../lib/dom.js';
import { openOverlay, toast } from '../lib/ui.js';
import { walkieFor, REACTIONS, VOICE } from '../lib/walkie.js';

const EXPLAINED = 'mw-mic-explained';
const R = 38, C = 2 * Math.PI * R;

function isTyping(el) {
  if (!el) return false;
  const t = el.tagName;
  return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || el.isContentEditable;
}

/**
 * Mount the walkie UI for `room`. `scope` is the screen element holding avatars marked with [data-pid].
 * Returns {decorate, destroy}. decorate() re-applies talking/playing/muted marks after the screen re-renders.
 */
export function mountWalkie(scope, room, { where = 'lobby' } = {}) {
  const w = walkieFor(room);
  const root = document.createElement('div');
  root.className = `walkie in-${where}`;
  root.innerHTML = `
    <div class="wk-status" aria-live="polite"></div>
    <div class="wk-react-row" role="group" aria-label="תגובות" hidden>
      ${REACTIONS.map((e, i) => `<button class="wk-react" data-e="${i}" aria-label="תגובה ${i + 1}"><span>${e}</span></button>`).join('')}
    </div>
    <div class="wk-buttons">
      <div class="wk-speakers" aria-hidden="true"></div>
      <button class="wk-react-toggle" aria-label="תגובות" aria-expanded="false">${icon('smile', { size: 24 })}</button>
      <button class="wk-mic" aria-label="מכשיר קשר – החזיקו כדי לדבר">
        <svg class="wk-ring" viewBox="0 0 84 84" aria-hidden="true"><circle class="wk-track" cx="42" cy="42" r="${R}"/><circle class="wk-bar" cx="42" cy="42" r="${R}" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${C.toFixed(2)}"/></svg>
        <span class="wk-ic">${icon('mic', { size: 30 })}</span>
      </button>
    </div>`;
  document.body.appendChild(root);
  const mic = root.querySelector('.wk-mic');
  const bar = root.querySelector('.wk-bar');
  const status = root.querySelector('.wk-status');
  const row = root.querySelector('.wk-react-row');
  const toggle = root.querySelector('.wk-react-toggle');
  const speakersEl = root.querySelector('.wk-speakers');
  let raf = 0, holding = false, alive = true, hint = '';

  const person = (pid) => room.players.find((p) => p.id === pid) || room.round?.players?.find((p) => p.id === pid) || { id: pid, name: '' };
  const name = (pid) => room.label(person(pid));

  function render() {
    if (!alive) return;
    const offline = !w.online;
    const unavailable = w.perm === 'denied' || w.perm === 'unsupported';
    mic.classList.toggle('disabled', offline);
    mic.classList.toggle('unavailable', unavailable);
    mic.classList.toggle('recording', !!w.rec);
    mic.querySelector('.wk-ic').innerHTML = icon(unavailable ? 'micOff' : 'mic', { size: 30 });
    mic.setAttribute('aria-disabled', String(offline || unavailable));
    const talkers = [...w.talking.keys()].map(name).filter(Boolean);
    let text = '';
    if (offline) text = 'אין חיבור – מכשיר הקשר לא זמין';
    else if (w.rec) text = talkers.length ? `משדר… (גם ${talkers.join(', ')})` : 'משדר… שחררו כדי להפסיק';
    else if (talkers.length) text = `${talkers.join(', ')} ${talkers.length > 1 ? 'מדברים' : 'מדבר'}...`;
    else if (w.playing) text = `${name(w.playing)}`;
    else if (unavailable) text = w.perm === 'unsupported' ? 'אין מיקרופון זמין' : 'המיקרופון חסום';
    else text = hint;
    status.textContent = text;
    status.hidden = !text;
    // everyone speaking right now, next to the button (several players can talk at once)
    const sp = w.speakers;
    const sig = sp.join('|');
    if (speakersEl.dataset.sig !== sig) {
      speakersEl.dataset.sig = sig;
      speakersEl.innerHTML = sp.map((pid) => { const p = person(pid); return `<span class="wk-spk" data-pid="${esc(pid)}" style="--av:${colorHex(p.color)}">${esc(Array.from(String(p.name || '?'))[0] || '?')}</span>`; }).join('');
    }
    speakersEl.hidden = !sp.length;
    decorate();
  }

  function decorate() {
    if (!alive) return;
    for (const el of scope.querySelectorAll('[data-pid]')) {
      const pid = el.dataset.pid;
      el.classList.toggle('wk-talking', w.isTalking(pid));
      el.classList.toggle('wk-playing', w.isPlaying(pid));
      el.classList.toggle('wk-muted', w.isMuted(pid));
    }
  }

  function progress() {
    if (!w.rec) { bar.style.strokeDashoffset = C; return; }
    const p = Math.min(1, (Date.now() - w.rec.startedAt) / VOICE.MAX_MS);
    bar.style.strokeDashoffset = String(C * (1 - p));
    raf = requestAnimationFrame(progress);
  }

  function explain() {
    return new Promise((resolve) => {
      const o = openOverlay(`<div class="center stack">
        <span class="upd-ic">${icon('mic', { size: 32 })}</span>
        <h2 class="h-lg">מכשיר קשר</h2>
        <p class="muted" style="margin:0">כדי לדבר עם השחקנים בחדר צריך גישה למיקרופון. מחזיקים את הכפתור ומדברים – כולם שומעים בזמן אמת – ומשחררים כדי להפסיק. השיחה לא נשמרת בשום מקום.</p>
        <button class="btn primary" data-close="ok">אישור</button>
        <button class="btn" data-close="cancel">לא עכשיו</button>
      </div>`, { type: 'modal' });
      o.done.then((v) => resolve(v === 'ok'));
    });
  }
  function deniedHelp() {
    openOverlay(`<div class="center stack">
      <span class="upd-ic">${icon('micOff', { size: 32 })}</span>
      <h2 class="h-lg">אין גישה למיקרופון</h2>
      <p class="muted" style="margin:0">כדי להשתמש במכשיר הקשר צריך לאשר גישה למיקרופון: בדפדפן – דרך סמל המנעול שליד הכתובת ← הרשאות ← מיקרופון; באנדרואיד – הגדרות ← אפליקציות ← מרוץ ויקי ← הרשאות ← מיקרופון. אחר כך לחצו שוב על הכפתור.</p>
      <button class="btn primary" data-close>הבנתי</button>
    </div>`, { type: 'modal' });
  }

  async function press() {
    if (holding || w.rec) return;
    if (!w.online) { toast('אין חיבור – מכשיר הקשר לא זמין'); return; }
    let explained = false;
    try { explained = localStorage.getItem(EXPLAINED) === '1'; } catch {}
    if (w.perm === 'unknown' && !explained) await w.refreshPerm();
    if (!alive) return;
    if (w.perm === 'unknown' && !explained) {
      if (!(await explain())) return;
      try { localStorage.setItem(EXPLAINED, '1'); } catch {}
      if (!(await w.requestMic())) { deniedHelp(); render(); }
      return; // first press only asks; the next press talks
    }
    if (w.perm === 'denied' || w.perm === 'unsupported') {
      // the user may have allowed it in the settings meanwhile
      if (!(await w.requestMic())) { deniedHelp(); render(); }
      return;
    }
    holding = true;
    const ok = await w.start();
    if (!ok) { holding = false; if (w.perm === 'denied') deniedHelp(); render(); return; }
    if (!holding) { release(); return; } // released while the mic was opening
    raf = requestAnimationFrame(progress);
  }
  async function release() {
    const wasHolding = holding;
    holding = false;
    cancelAnimationFrame(raf);
    bar.style.strokeDashoffset = C;
    if (!w.rec) return;
    const r = await w.stop();
    if (r === 'offline') toast('אין חיבור – השידור נקטע');
    void wasHolding;
  }

  // pointer: hold to talk
  mic.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    try { mic.setPointerCapture(e.pointerId); } catch {}
    press();
  });
  const up = () => { if (holding || w.rec) release(); };
  mic.addEventListener('pointerup', up);
  mic.addEventListener('pointercancel', up);
  mic.addEventListener('lostpointercapture', up);
  mic.addEventListener('contextmenu', (e) => e.preventDefault());
  mic.addEventListener('click', (e) => e.preventDefault());

  // desktop: hold V (not while typing)
  const onKeyDown = (e) => {
    if (e.code !== 'KeyV' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(document.activeElement) || isTyping(e.target)) return;
    if (document.querySelector('#overlay-root .modal, #overlay-root .sheet')) return;
    e.preventDefault();
    press();
  };
  const onKeyUp = (e) => { if (e.code === 'KeyV') up(); };
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  const onBlur = () => up();
  window.addEventListener('blur', onBlur);

  // reactions
  toggle.addEventListener('click', () => {
    row.hidden = !row.hidden;
    toggle.setAttribute('aria-expanded', String(!row.hidden));
  });
  row.addEventListener('click', (e) => {
    const b = e.target.closest('[data-e]');
    if (!b) return;
    if (!w.online) { toast('אין חיבור'); return; }
    w.react(REACTIONS[Number(b.dataset.e)]);
  });

  function floatReaction({ from, e }) {
    const target = scope.querySelector(`[data-pid="${CSS.escape(from)}"]`) || mic;
    const r = target.getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'reaction-float';
    el.dataset.from = from;
    el.textContent = e;
    el.style.left = `${r.left + r.width / 2}px`;
    el.style.top = `${r.top}px`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2000);
  }

  // mute a player by tapping them in the list (only on this device)
  const onScopeClick = (e) => {
    const el = e.target.closest('[data-pid]');
    if (!el || !scope.contains(el) || el.dataset.pid === room.me?.id) return;
    const pid = el.dataset.pid;
    w.toggleMute(pid);
    toast(w.isMuted(pid) ? `${name(pid)} הושתק/ה – לא תשמעו אותו/ה אצלך` : `ההשתקה של ${name(pid)} בוטלה`);
  };
  scope.addEventListener('click', onScopeClick);

  const onNet = () => render();
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  let hintTimer;
  const off = w.on((type, data) => {
    if (type === 'react') floatReaction(data);
    if (type === 'cooldown') { hint = 'אפשר לשלוח הודעה אחת כל 2 שניות'; clearTimeout(hintTimer); hintTimer = setTimeout(() => { hint = ''; render(); }, 1800); }
    render();
  });
  render();

  return {
    decorate,
    rebind(newScope) { scope.removeEventListener('click', onScopeClick); scope = newScope; scope.addEventListener('click', onScopeClick); render(); },
    destroy() {
      alive = false;
      if (w.rec) w.cancel();
      cancelAnimationFrame(raf);
      clearTimeout(hintTimer);
      off();
      scope.removeEventListener('click', onScopeClick);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('online', onNet);
      window.removeEventListener('offline', onNet);
      root.remove();
    },
  };
}

export const voiceToggleHtml = (on) => `<label class="card flat voice-row"><span class="ic-wrap">${icon(on ? 'volume' : 'volumeOff')}</span><span class="grow"><b>השמע הודעות קול</b><span class="sub muted small">מכשיר הקשר של שחקני החדר, בשידור חי · לחיצה על שחקן משתיקה אותו אצלך</span></span><span class="switch"><input type="checkbox" id="voice-play" ${on ? 'checked' : ''} aria-label="השמע הודעות קול"><span></span></span></label>`;
export { esc };
