// Share links. Pure module (no DOM / Capacitor imports) so it is unit-testable in Node.
//
// Short links live on https://ib-fix.com/wiki (PHP folder `ibfix-wiki/` in this repo). They are switched on at build
// time with VITE_SHORT_LINKS=1 – the Pages workflow sets it only after checking that ib-fix.com/wiki/{code} really
// redirects to the game. Until then every share uses the GitHub Pages addresses, so sharing always works.
import { SITE_URL } from '../config.js';

export const SHORT_BASE = 'https://ib-fix.com/wiki';
export const DOWNLOAD_URL = `${SITE_URL}download/`;

const env = (() => { try { return import.meta.env || {}; } catch { return {}; } })();
export const shortLinksOn = (flag = env.VITE_SHORT_LINKS) => flag === '1' || flag === 'true' || flag === true;

/** Link for "share the game" / results / the Android download banner. */
export const gameLink = (short = shortLinksOn()) => (short ? SHORT_BASE : DOWNLOAD_URL);
/** Invite link into a room. */
export const roomLink = (code, short = shortLinksOn()) => (short ? `${SHORT_BASE}/${code}` : `${SITE_URL}?room=${code}`);

export const gameMessage = (short) =>
  `מצאתי משחק מטורף: מרוץ ויקי - מגיעים מערך לערך בוויקיפדיה רק דרך קישורים. אפשר לשחק לבד או עם חברים, בעברית ובחינם 👉 ${gameLink(short)}`;
export const roomMessage = (nickname, code, short) =>
  `${nickname || 'חבר/ה'} מזמין/ה אותך למרוץ ויקי! לחץ להצטרפות לחדר ${code} 👉 ${roomLink(code, short)}`;

/**
 * Room code from a link that opened the app (Android App Link / deep link), or null.
 * https://ib-fix.com/wiki/1234 · https://israelb014.github.io/merotz-wiki/?room=1234
 */
export function roomFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.hostname === 'ib-fix.com' || u.hostname === 'www.ib-fix.com') {
    const m = /^\/wiki\/(\d{4})\/?$/.exec(u.pathname);
    return m ? m[1] : null;
  }
  const c = u.searchParams.get('room');
  return c && /^\d{4}$/.test(c) ? c : null;
}

/** Ready-made share targets. `text` already contains the link; `link` is passed separately where the target wants it. */
export function shareTargets({ text, link, subject = 'מרוץ ויקי' }) {
  const withoutLink = text.replace(link, '').replace(/\s*👉\s*$/, '').trim();
  return {
    whatsapp: `https://wa.me/?text=${encodeURIComponent(text)}`,
    telegram: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(withoutLink)}`,
    email: `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`,
  };
}
