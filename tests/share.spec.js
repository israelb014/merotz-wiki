// One share sheet everywhere (home top bar, settings, download page, room lobby, results), on the web, inside the
// Android app (Capacitor Share plugin, simulated native bridge) and inside the desktop app (Electron bridge).
// Plus: the Android-browser download banner and App Links that open a room straight in the join screen.
import { test, expect } from './fixtures.js';
import { onboard, startCustom, clickLink } from './helpers.js';

const SITE = 'https://israelb014.github.io/merotz-wiki/';
const DL = `${SITE}download/`;
const GAME_MSG = `מצאתי משחק מטורף: מרוץ ויקי - מגיעים מערך לערך בוויקיפדיה רק דרך קישורים. אפשר לשחק לבד או עם חברים, בעברית ובחינם 👉 ${DL}`;
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

/** Records every way a share leaves the page: clipboard, window.open, mailto anchors, Web Share. */
const spies = ({ webShare = false } = {}) => `
  window.__out = [];
  const push = (k, v) => window.__out.push([k, v]);
  try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => push('copy', t), readText: async () => '' } }); } catch {}
  window.open = (u) => { push('open', u); return null; };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (/^mailto:/i.test(this.href)) { push('mailto', this.href); return; } return click.call(this); };
  Object.defineProperty(navigator, 'share', { configurable: true, value: ${webShare ? "async (d) => { push('webshare', d); }" : 'undefined'} });
`;
/** The Android app (Capacitor shell loading the live site): native bridge with or without the Share plugin (shells < 1.1.0 lack it). */
const androidApp = ({ share = true, version = '1.1.0', launchUrl = '' } = {}) => `
  window.__native = []; window.__listeners = {};
  window.androidBridge = { postMessage() {} };
  const H = (name, methods) => ({ name, methods: methods.map(([n, rtype = 'promise']) => ({ name: n, rtype })) });
  window.Capacitor = {
    PluginHeaders: [
      H('App', [['getInfo'], ['getLaunchUrl'], ['exitApp'], ['minimizeApp'], ['addListener', 'callback'], ['removeListener'], ['removeAllListeners']]),
      H('Haptics', [['impact'], ['vibrate'], ['notification'], ['selectionStart'], ['selectionChanged'], ['selectionEnd']]),
      ${share ? "H('Share', [['share'], ['canShare']])," : ''}
    ],
    nativePromise(plugin, method, opts) {
      window.__native.push([plugin, method, opts]);
      if (plugin === 'App' && method === 'getInfo') return Promise.resolve({ version: '${version}', build: '1', id: 'com.ibfix.merotzwiki', name: 'מרוץ ויקי' });
      if (plugin === 'App' && method === 'getLaunchUrl') return Promise.resolve(${launchUrl ? `{ url: '${launchUrl}' }` : '{}'});
      return Promise.resolve({});
    },
    nativeCallback(plugin, method, opts, cb) {
      window.__native.push([plugin, method, opts]);
      if (method === 'addListener') window.__listeners[opts.eventName] = cb;
      return 'cb-' + window.__native.length;
    },
  };
`;
const desktopApp = (version) => `
  window.__out = window.__out || [];
  window.merotzDesktop = { platform: 'win32', version: '${version}', isDeb: false,
    openExternal: (u) => window.__out.push(['desktop-open', u]), setTheme() {}, quitAndInstall() {}, onUpdateStatus() {} };
`;
const out = (page, kind) => page.evaluate((k) => window.__out.filter((x) => x[0] === k).map((x) => x[1]), kind);
const sheet = (page) => page.locator('.sheet.share-sheet');
const optionLabels = (page) => sheet(page).locator('.share-opt, .share-app').evaluateAll((els) => els.map((e) => e.textContent.trim()));

test('home top bar: share the game – sheet options in order, ready message, copy link, WhatsApp / Telegram / Email', async ({ page }) => {
  await page.addInitScript(spies());
  await onboard(page, 'דנה');
  await page.click('.home-top #share-game');
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page).locator('.share-title')).toHaveText('שתף את המשחק');
  await expect(sheet(page).locator('.share-msg')).toHaveText(GAME_MSG);
  // no Web Share in this browser → no "שתף"; then copy link, then the three direct buttons
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
  await expect(sheet(page).locator('svg')).not.toHaveCount(0); // inline SVG icons
  await sheet(page).locator('[data-act="copy"]').click();
  await expect(page.locator('.toast').last()).toHaveText('הקישור הועתק');
  expect(await out(page, 'copy')).toEqual([DL]);
  await expect(sheet(page)).toHaveCount(0);

  await page.click('.home-top #share-game');
  await sheet(page).locator('[data-act="whatsapp"]').click();
  await page.click('.home-top #share-game');
  await sheet(page).locator('[data-act="telegram"]').click();
  await page.click('.home-top #share-game');
  await sheet(page).locator('[data-act="email"]').click();
  const [wa, tg] = await out(page, 'open');
  expect(new URL(wa).searchParams.get('text')).toBe(GAME_MSG);
  expect(wa.startsWith('https://wa.me/?text=')).toBe(true);
  const t = new URL(tg);
  expect(`${t.origin}${t.pathname}`).toBe('https://t.me/share/url');
  expect(t.searchParams.get('url')).toBe(DL);
  expect(t.searchParams.get('text')).toContain('מצאתי משחק מטורף');
  const [mail] = await out(page, 'mailto');
  const q = new URLSearchParams(mail.slice('mailto:?'.length));
  expect(q.get('subject')).toBe('מרוץ ויקי');
  expect(q.get('body')).toBe(GAME_MSG);
});

test('Web Share available (mobile browsers): "שתף" comes first and sends the full message', async ({ page }) => {
  await page.addInitScript(spies({ webShare: true }));
  await onboard(page);
  await page.click('.home-top #share-game');
  expect(await optionLabels(page)).toEqual(['שתף', 'העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
  await sheet(page).locator('[data-act="native"]').click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await out(page, 'webshare')).toEqual([{ title: 'מרוץ ויקי', text: GAME_MSG }]);
});

test('settings: "שתף את המשחק" opens the same sheet', async ({ page }) => {
  await page.addInitScript(spies());
  await onboard(page);
  await page.goto('./#/settings');
  await page.click('#share-game');
  await expect(sheet(page).locator('.share-msg')).toHaveText(GAME_MSG);
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
});

test('download page: share button opens the same sheet; #linux highlights the Linux choice (deb + AppImage)', async ({ page }) => {
  await page.addInitScript(spies());
  await page.goto('./download/');
  await page.click('#share-game');
  await expect(sheet(page).locator('.share-msg')).toHaveText(GAME_MSG);
  await sheet(page).locator('[data-act="copy"]').click();
  await expect(page.locator('.toast').last()).toHaveText('הקישור הועתק');
  expect(await out(page, 'copy')).toEqual([DL]);
  await page.goto('./download/#linux');
  await page.reload();
  await expect(page.locator('#linux.dl-item.rec')).toBeVisible();
  await expect(page.locator('#linux .dl-alt')).toContainText('AppImage');
});

test('room lobby: invite sheet with nickname + code + room link; tapping the big code copies only the code', async ({ page }) => {
  await page.addInitScript(spies());
  await onboard(page, 'נועה');
  await page.goto('./#/room?code=4821&create=1');
  await expect(page.locator('.lobby .code-big')).toHaveText('4821', { timeout: 20_000 });
  await page.click('.lobby .code-big');
  await expect(page.locator('.toast').last()).toHaveText('הקוד הועתק');
  expect(await out(page, 'copy')).toEqual(['4821']);
  await page.click('#share-room');
  const msg = `נועה מזמין/ה אותך למרוץ ויקי! לחץ להצטרפות לחדר 4821 👉 ${SITE}?room=4821`;
  await expect(sheet(page).locator('.share-msg')).toHaveText(msg);
  await expect(sheet(page).locator('.share-title')).toHaveText('הזמנה לחדר 4821');
  await sheet(page).locator('[data-act="copy"]').click();
  expect((await out(page, 'copy')).at(-1)).toBe(`${SITE}?room=4821`);
  await page.click('#share-room');
  await sheet(page).locator('[data-act="whatsapp"]').click();
  expect(new URL((await out(page, 'open'))[0]).searchParams.get('text')).toBe(msg);
  await page.click('#share-room');
  await sheet(page).locator('[data-act="email"]').click();
  expect(new URLSearchParams((await out(page, 'mailto'))[0].slice(8)).get('subject')).toBe('הזמנה למרוץ ויקי – חדר 4821');
  // the share button sits inside the code card, the walkie-talkie does not cover it
  const b = await page.locator('#share-room').boundingBox();
  const mic = await page.locator('.wk-mic').boundingBox();
  expect(b.y + b.height <= mic.y || mic.y + mic.height <= b.y || b.x + b.width <= mic.x || mic.x + mic.width <= b.x).toBe(true);
});

test('results: "שתף תוצאה" uses the same sheet with the result text and the game link', async ({ page }) => {
  await page.addInitScript(spies());
  await onboard(page);
  await startCustom(page, { start: 'חומוס', target: 'טחינה' });
  await clickLink(page, 'טחינה');
  await expect(page.locator('.res-hero.win')).toBeVisible({ timeout: 10_000 });
  await page.click('#share');
  await expect(sheet(page).locator('.share-title')).toHaveText('שיתוף תוצאה');
  const text = await sheet(page).locator('.share-msg').textContent();
  expect(text).toContain('מ־חומוס אל טחינה');
  expect(text.trim().split('\n').at(-1)).toBe(DL);
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
  await sheet(page).locator('[data-act="telegram"]').click();
  const tg = new URL((await out(page, 'open'))[0]);
  expect(tg.searchParams.get('url')).toBe(DL);
  expect(tg.searchParams.get('text')).not.toContain(DL);
});

test('Android app 1.1.0: "שתף" uses the native share plugin (navigator.share does not exist in the WebView)', async ({ page }) => {
  await page.addInitScript(spies());
  await page.addInitScript(androidApp({ share: true }));
  await onboard(page);
  await page.click('.home-top #share-game');
  expect(await optionLabels(page)).toEqual(['שתף', 'העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
  await sheet(page).locator('[data-act="native"]').click();
  await expect(sheet(page)).toHaveCount(0);
  const calls = await page.evaluate(() => window.__native.filter((c) => c[0] === 'Share'));
  expect(calls).toEqual([['Share', 'share', { title: 'מרוץ ויקי', text: GAME_MSG, dialogTitle: 'שתף את המשחק' }]]);
  // never the "get the app" banner inside the app, even with an Android user agent
  await expect(page.locator('.app-banner')).toHaveCount(0);
});

test('Android app before 1.1.0 (no share plugin): "שתף" is hidden, the other options work', async ({ page }) => {
  await page.addInitScript(spies({ webShare: true }));
  await page.addInitScript(androidApp({ share: false, version: '1.0.5' }));
  await onboard(page);
  await page.click('.home-top #share-game');
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
});

test('Android App Link: https://ib-fix.com/wiki/{code} opens the join screen with the code (running app and cold start)', async ({ page }) => {
  await page.addInitScript(androidApp());
  await onboard(page, 'דנה');
  await expect.poll(() => page.evaluate(() => typeof window.__listeners.appUrlOpen)).toBe('function');
  await page.evaluate(() => window.__listeners.appUrlOpen({ url: 'https://ib-fix.com/wiki/4821' }));
  await expect(page.locator('.join')).toBeVisible();
  await expect.poll(() => page.locator('.join .code-box').evaluateAll((els) => els.map((e) => e.value))).toEqual(['4', '8', '2', '1']);
  // a plain download link does not navigate anywhere
  await page.goto('./#/');
  await page.evaluate(() => window.__listeners.appUrlOpen({ url: 'https://ib-fix.com/wiki' }));
  await page.waitForTimeout(300);
  await expect(page.locator('.home')).toBeVisible();
});

test('Android App Link cold start: the launch URL ib-fix.com/wiki/{code} lands in the join screen', async ({ page }) => {
  await onboard(page, 'דנה');
  await page.addInitScript(androidApp({ launchUrl: 'https://ib-fix.com/wiki/0042' }));
  await page.reload();
  await expect(page.locator('.join')).toBeVisible();
  await expect.poll(() => page.locator('.join .code-box').evaluateAll((els) => els.map((e) => e.value))).toEqual(['0', '0', '4', '2']);
});

test('desktop app (Electron): no "שתף"; links go through the shell; email only from shell 1.1.0', async ({ page }) => {
  await page.addInitScript(spies({ webShare: true }));
  await page.addInitScript(desktopApp('1.1.0'));
  await onboard(page);
  await page.click('.home-top #share-game');
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram', 'אימייל']);
  await sheet(page).locator('[data-act="whatsapp"]').click();
  await page.click('.home-top #share-game');
  await sheet(page).locator('[data-act="email"]').click();
  const opened = await out(page, 'desktop-open');
  expect(opened[0]).toMatch(/^https:\/\/wa\.me\/\?text=/);
  expect(opened[1]).toMatch(/^mailto:\?subject=/);
  await expect(page.locator('.app-banner')).toHaveCount(0);
});

test('desktop app before 1.1.0: the email button is hidden (old shells only open web links)', async ({ page }) => {
  await page.addInitScript(spies());
  await page.addInitScript(desktopApp('1.0.5'));
  await onboard(page);
  await page.click('.home-top #share-game');
  expect(await optionLabels(page)).toEqual(['העתק קישור', 'WhatsApp', 'Telegram']);
});

test.describe('Android mobile browser', () => {
  test.use({ userAgent: ANDROID_UA });
  test('slim top banner "להורדת האפליקציה" → download link; dismissing it is remembered @mobile-only', async ({ page }) => {
    await onboard(page);
    const banner = page.locator('.app-banner');
    await expect(banner).toBeVisible();
    await expect(banner.locator('.app-banner-link')).toHaveText('להורדת האפליקציה');
    await expect(banner.locator('.app-banner-link')).toHaveAttribute('href', DL);
    expect((await banner.boundingBox()).height).toBeLessThanOrEqual(56);
    expect((await banner.boundingBox()).y).toBe(0);
    await banner.locator('.app-banner-x').click();
    await expect(banner).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.home')).toBeVisible();
    await expect(page.locator('.app-banner')).toHaveCount(0);
  });
});

test('no download banner in a desktop browser', async ({ page }) => {
  await onboard(page);
  await page.waitForTimeout(300);
  await expect(page.locator('.app-banner')).toHaveCount(0);
});
