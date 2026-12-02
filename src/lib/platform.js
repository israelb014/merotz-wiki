// Platform integration: Android (Capacitor shell loading the live site) and desktop (Electron shell).
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { ASSET, RELEASES_URL } from '../config.js';
import { roomFromUrl, gameLink } from './links.js';
import { openOverlay } from './ui.js';
import { icon } from './icons.js';

export const isNative = () => Capacitor.isNativePlatform();
export const isAndroid = () => Capacitor.getPlatform() === 'android';
export const desktop = () => window.merotzDesktop || null;
export const platformName = () => (isAndroid() ? 'android' : desktop() ? `desktop-${desktop().platform}` : 'web');

export function cmpVer(a, b) {
  const pa = String(a || '0').replace(/^v/, '').split('.').map(Number);
  const pb = String(b || '0').replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}

export async function fetchVersion() {
  const r = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, { cache: 'no-store' });
  return r.json();
}

export async function shellVersion() {
  if (isNative()) { try { return (await App.getInfo()).version; } catch { return null; } }
  if (desktop()) return desktop().version;
  return null;
}

/** Hardware back button (Android). handler() returns true if handled. */
export function initBackButton(handler) {
  if (!isNative()) return;
  App.addListener('backButton', () => { if (!handler()) App.exitApp(); });
}

/** Deep links (Android App Links): https://ib-fix.com/wiki/1234 · https://israelb014.github.io/merotz-wiki/?room=1234 */
export function initDeepLinks(onRoom) {
  const parse = (url) => { const c = roomFromUrl(url); if (c) onRoom(c); };
  if (!isNative()) return;
  App.addListener('appUrlOpen', ({ url }) => parse(url));
  App.getLaunchUrl().then((r) => r?.url && parse(r.url)).catch(() => {});
}

export function openExternal(url) {
  if (desktop()?.openExternal) return desktop().openExternal(url);
  if (isNative()) { location.href = url; return; } // non-app URLs (and mailto:) open outside the app
  if (/^mailto:/i.test(url)) { const a = document.createElement('a'); a.href = url; a.click(); return; } // mail app, no empty tab
  window.open(url, '_blank', 'noopener');
}

/** Shell update checks (Android APK dialog / .deb banner). */
export async function checkShellUpdates() {
  try {
    const cur = await shellVersion();
    if (!cur) return;
    const v = await fetchVersion();
    const latest = v.shell;
    if (!latest || cmpVer(latest, cur) <= 0) return;
    if (isAndroid()) {
      const key = `mw-skip-apk-${latest}`;
      if (sessionStorage.getItem(key)) return;
      const o = openOverlay(`
        <div class="center stack">
          <div class="upd-ic">${icon('download', { size: 34 })}</div>
          <h2 class="h-lg">גרסה חדשה זמינה</h2>
          <p class="muted" style="margin:0">גרסה ${latest} של האפליקציה מוכנה להורדה (יש לך ${cur}). המשחק עצמו כבר מעודכן – זה עדכון למעטפת האפליקציה.</p>
          <button class="btn primary" data-act="dl">${icon('download')} הורדה והתקנה</button>
          <button class="btn" data-close>אחר כך</button>
        </div>`, { type: 'modal' });
      o.node.querySelector('[data-act="dl"]').onclick = () => { o.close(); openExternal(ASSET.apk); };
      o.done.then(() => sessionStorage.setItem(key, '1'));
    } else if (desktop()?.isDeb) {
      showBanner(`גרסה ${latest} של מרוץ ויקי זמינה`, 'הורדה', ASSET.deb);
    }
  } catch (e) { console.warn('update check failed', e); }
}

let bannerEl = null;
export function showBanner(text, cta, url) {
  if (bannerEl) return;
  bannerEl = document.createElement('div');
  bannerEl.className = 'update-banner';
  bannerEl.innerHTML = `${icon('sparkle')}<span class="grow">${text}</span><button class="btn sm primary">${cta}</button><button class="icon-btn" aria-label="סגירה">${icon('close')}</button>`;
  bannerEl.querySelector('.btn').onclick = () => (typeof url === 'function' ? url() : openExternal(url || RELEASES_URL));
  bannerEl.querySelector('.icon-btn').onclick = () => { bannerEl.remove(); };
  document.body.appendChild(bannerEl);
}

/** Mobile browser on Android (not inside the apps, never on desktop): slim, dismissible "get the app" banner on top. */
export const APP_BANNER_KEY = 'mw-app-banner-off';
export function initAppBanner() {
  if (isNative() || desktop() || !/Android/i.test(navigator.userAgent)) return;
  try { if (localStorage.getItem(APP_BANNER_KEY)) return; } catch {}
  if (document.querySelector('.app-banner')) return;
  const b = document.createElement('div');
  b.className = 'app-banner';
  b.setAttribute('role', 'region');
  b.setAttribute('aria-label', 'הורדת האפליקציה');
  b.innerHTML = `<a class="app-banner-link" href="${gameLink()}" target="_blank" rel="noopener"><span class="app-banner-ic">${icon('android', { size: 18 })}</span><span class="grow">להורדת האפליקציה</span>${icon('download', { size: 18 })}</a>
    <button class="app-banner-x" aria-label="סגירת הבאנר">${icon('close', { size: 18 })}</button>`;
  b.querySelector('.app-banner-x').onclick = () => {
    try { localStorage.setItem(APP_BANNER_KEY, '1'); } catch {}
    b.remove();
  };
  document.body.prepend(b);
}
