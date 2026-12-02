// Pure helpers of the Electron shell (no Electron imports) – unit tested in tests/unit/desktop.test.mjs.
const SITE = 'https://israelb014.github.io/merotz-wiki/';
const SITE_ORIGIN = 'https://israelb014.github.io';

/** URLs that stay inside the app window (everything else opens in the system browser). */
function isSiteUrl(url) {
  try { const u = new URL(url); return u.origin === SITE_ORIGIN && (u.pathname === '/merotz-wiki' || u.pathname.startsWith('/merotz-wiki/')); } catch { return false; }
}
const isExternalHttp = (url) => /^https?:\/\//i.test(String(url || ''));
/** Links the shell hands to the OS: web pages and mail (share sheet "אימייל"). Nothing else (file:, javascript:, custom schemes). */
const isExternalLink = (url) => isExternalHttp(url) || /^mailto:[^\s]*$/i.test(String(url || ''));

/** Which updater a build uses: electron-updater for exe/AppImage, an in-app banner for .deb, none in dev. */
function updateMode({ isPackaged, platform, appImage }) {
  if (!isPackaged) return 'none';
  if (platform === 'linux' && !appImage) return 'deb-banner';
  return 'auto';
}

/**
 * Permission policy for the app window: the game site may use the microphone (walkie-talkie, audio only)
 * and write to the clipboard; everything else – and anything requested by another origin – is denied.
 */
const SITE_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
function allowPermission(permission, url, details = {}) {
  if (!isSiteUrl(url)) return false;
  if (permission === 'media') {
    const types = details.mediaTypes || [];
    // audio only (no camera, no screen capture); a check without media types is the "audio" probe
    return types.every((t) => t === 'audio') && (details.mediaType === undefined || details.mediaType === 'audio' || details.mediaType === '');
  }
  return SITE_PERMISSIONS.has(permission);
}

module.exports = { SITE, SITE_ORIGIN, isSiteUrl, isExternalHttp, isExternalLink, updateMode, allowPermission };
