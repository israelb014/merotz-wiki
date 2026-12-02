import { registerPlugin, Capacitor } from '@capacitor/core';
import { fmtTime, clicksLabel, esc } from './dom.js';
import { MODES } from './modes.js';
import { openExternal, isNative, desktop, cmpVer } from './platform.js';
import { openOverlay, toast } from './ui.js';
import { icon } from './icons.js';
import { gameLink, gameMessage, roomLink, roomMessage, shareTargets } from './links.js';

// Native share sheet inside the Android app (navigator.share does not exist in the Android WebView).
// Only app shells from 1.1.0 have the plugin; older shells simply don't get the "שתף" button.
const NativeShare = registerPlugin('Share');

/** Wordle-style route: node symbols, no titles */
export function routeSymbols(path, status) {
  const nodes = path.map((p, i) => (i === 0 ? '●' : p.back ? '◌' : '○'));
  if (status === 'finished') nodes[nodes.length - 1] = '◉';
  else if (status === 'dq') nodes[nodes.length - 1] = '⊗';
  else nodes.push('✕');
  return nodes.join('━');
}

export function shareText(r, { title } = {}) {
  const lines = [];
  const date = r.date ? r.date.split('-').reverse().join('.') : '';
  lines.push(title || (r.kind === 'daily' ? `מרוץ ויקי · אתגר יומי ${date}` : r.kind === 'campaign' ? `מרוץ ויקי · שלב ${r.levelId}` : `מרוץ ויקי · ${MODES[r.mode]?.name || ''}`));
  lines.push(routeSymbols(r.path || [], r.status));
  if (r.status === 'finished') {
    let l = `הגעתי ב־${clicksLabel(r.clicks)}`;
    if (r.par) l += ` (הקצר ביותר: ${r.par})`;
    l += ` · ${fmtTime(r.elapsed)}`;
    if (r.stars) l += ` · ${'★'.repeat(r.stars)}${'☆'.repeat(3 - r.stars)}`;
    lines.push(l);
  } else {
    lines.push({ gaveup: 'הפעם ויתרתי', failed: 'נגמרו לי הצעדים', dq: 'נפסלתי בערך האסור', timeout: 'נגמר לי הזמן' }[r.status] || 'לא הגעתי הפעם');
  }
  if (r.kind !== 'daily' && r.kind !== 'campaign') lines.push(`מ־${r.start} אל ${r.target}`);
  lines.push(gameLink());
  return lines.join('\n');
}

/** Which native share is available here: 'capacitor' (Android app ≥ 1.1.0), 'web' (Web Share API) or null (Electron, old shells, most desktops). */
export function nativeShareKind() {
  if (desktop()) return null;
  if (isNative()) return Capacitor.isPluginAvailable('Share') ? 'capacitor' : null;
  return typeof navigator.share === 'function' ? 'web' : null;
}
/** Message preview: links are isolated as left-to-right so RTL text does not scramble them. */
const msgHtml = (text) => esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<bdi dir="ltr" class="share-url">${u}</bdi>`);
/** mailto: needs desktop shell 1.1.0+ (older shells only open http links). */
const emailAvailable = () => !desktop() || cmpVer(desktop().version, '1.1.0') >= 0;

/**
 * The one share sheet. `text` is the full ready message (it already contains `link`).
 * Options, in order: native share · copy link · WhatsApp / Telegram / Email.
 */
export function openShareSheet({ title = 'שיתוף', text, link, subject = 'מרוץ ויקי' }) {
  const native = nativeShareKind();
  const t = shareTargets({ text, link, subject });
  const o = openOverlay(`
    <h2 class="h-md share-title">${esc(title)}</h2>
    <p class="share-msg">${msgHtml(text)}</p>
    <div class="share-main">
      ${native ? `<button class="share-opt primary" data-act="native"><span class="share-ic">${icon('share', { size: 24 })}</span><span>שתף</span></button>` : ''}
      <button class="share-opt" data-act="copy"><span class="share-ic">${icon('link', { size: 24 })}</span><span>העתק קישור</span></button>
    </div>
    <div class="share-apps" role="group" aria-label="שליחה ישירה">
      <button class="share-app wa" data-act="whatsapp"><span class="share-ic">${icon('whatsapp', { size: 26 })}</span><span>WhatsApp</span></button>
      <button class="share-app tg" data-act="telegram"><span class="share-ic">${icon('telegram', { size: 26 })}</span><span>Telegram</span></button>
      ${emailAvailable() ? `<button class="share-app em" data-act="email"><span class="share-ic">${icon('mail', { size: 26 })}</span><span>אימייל</span></button>` : ''}
    </div>`, { cls: 'share-sheet' });
  const q = (a) => o.node.querySelector(`[data-act="${a}"]`);
  if (native) q('native').onclick = async () => {
    try {
      if (native === 'capacitor') await NativeShare.share({ title: subject, text, dialogTitle: title });
      else await navigator.share({ title: subject, text });
      o.close('native');
    } catch (e) {
      // the user closed the system sheet: keep ours open so another option can be picked
      if (!/abort|cancel/i.test(`${e?.name} ${e?.message}`)) toast('השיתוף לא הצליח – נסו אפשרות אחרת');
    }
  };
  q('copy').onclick = async () => { await copyText(link); toast('הקישור הועתק'); o.close('copy'); };
  for (const k of ['whatsapp', 'telegram', 'email']) {
    const b = q(k);
    if (b) b.onclick = () => { openExternal(t[k]); o.close(k); };
  }
  return o;
}

export const shareGame = () => openShareSheet({ title: 'שתף את המשחק', text: gameMessage(), link: gameLink() });
export const shareRoom = (nickname, code) =>
  openShareSheet({ title: `הזמנה לחדר ${code}`, text: roomMessage(nickname, code), link: roomLink(code), subject: `הזמנה למרוץ ויקי – חדר ${code}` });
/** Results: the existing result text (its last line is the game link). */
export const shareResult = (text) => openShareSheet({ title: 'שיתוף תוצאה', text, link: gameLink(), subject: 'התוצאה שלי במרוץ ויקי' });

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove(); return true;
  }
}
