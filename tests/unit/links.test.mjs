// Share links and messages (src/lib/links.js): both modes (GitHub Pages today, ib-fix.com/wiki once deployed),
// deep-link parsing for the Android App Links, and the WhatsApp / Telegram / email targets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gameLink, roomLink, gameMessage, roomMessage, roomFromUrl, shareTargets, shortLinksOn, DOWNLOAD_URL } from '../../src/lib/links.js';

const SITE = 'https://israelb014.github.io/merotz-wiki/';

test('short links are off unless the build says so', () => {
  assert.equal(shortLinksOn(undefined), false);
  assert.equal(shortLinksOn('0'), false);
  assert.equal(shortLinksOn(''), false);
  assert.equal(shortLinksOn('1'), true);
  assert.equal(gameLink(), DOWNLOAD_URL); // tests build without VITE_SHORT_LINKS
});

test('links: GitHub Pages today, ib-fix.com/wiki when switched on', () => {
  assert.equal(gameLink(false), `${SITE}download/`);
  assert.equal(roomLink('4821', false), `${SITE}?room=4821`);
  assert.equal(gameLink(true), 'https://ib-fix.com/wiki');
  assert.equal(roomLink('4821', true), 'https://ib-fix.com/wiki/4821');
});

test('messages: ready Hebrew text that always ends with the link', () => {
  assert.equal(gameMessage(true), 'מצאתי משחק מטורף: מרוץ ויקי - מגיעים מערך לערך בוויקיפדיה רק דרך קישורים. אפשר לשחק לבד או עם חברים, בעברית ובחינם 👉 https://ib-fix.com/wiki');
  assert.equal(roomMessage('דני', '4821', true), 'דני מזמין/ה אותך למרוץ ויקי! לחץ להצטרפות לחדר 4821 👉 https://ib-fix.com/wiki/4821');
  assert.ok(gameMessage(false).endsWith(`👉 ${SITE}download/`));
  assert.ok(roomMessage('נועה', '1234', false).endsWith(`👉 ${SITE}?room=1234`));
  assert.match(roomMessage('', '1234', false), /^חבר\/ה מזמין\/ה/); // no nickname yet
});

test('deep links → room code (App Links from ib-fix.com and github.io), everything else → null', () => {
  assert.equal(roomFromUrl('https://ib-fix.com/wiki/4821'), '4821');
  assert.equal(roomFromUrl('https://ib-fix.com/wiki/4821/'), '4821');
  assert.equal(roomFromUrl('https://www.ib-fix.com/wiki/0042'), '0042');
  assert.equal(roomFromUrl(`${SITE}?room=1234`), '1234');
  assert.equal(roomFromUrl(`${SITE}?room=1234#/home`), '1234');
  for (const u of ['https://ib-fix.com/wiki', 'https://ib-fix.com/wiki/', 'https://ib-fix.com/wiki/123', 'https://ib-fix.com/wiki/12345',
    'https://ib-fix.com/wiki/abcd', 'https://ib-fix.com/father/1234', 'http://ib-fix.com/wiki/1234', `${SITE}?room=12`, `${SITE}?room=abcd`, 'not a url', '']) {
    assert.equal(roomFromUrl(u), null, u);
  }
});

test('share targets: WhatsApp gets the whole message, Telegram url + text without the link, email subject + body', () => {
  const text = roomMessage('דני', '4821', true);
  const link = roomLink('4821', true);
  const t = shareTargets({ text, link, subject: 'הזמנה' });
  assert.equal(t.whatsapp, `https://wa.me/?text=${encodeURIComponent(text)}`);
  const tg = new URL(t.telegram);
  assert.equal(tg.origin + tg.pathname, 'https://t.me/share/url');
  assert.equal(tg.searchParams.get('url'), link);
  assert.equal(tg.searchParams.get('text'), 'דני מזמין/ה אותך למרוץ ויקי! לחץ להצטרפות לחדר 4821');
  assert.ok(t.email.startsWith('mailto:?'));
  const em = new URLSearchParams(t.email.slice('mailto:?'.length));
  assert.equal(em.get('subject'), 'הזמנה');
  assert.equal(em.get('body'), text);
  // multi-line result text: the link line is removed for Telegram only
  const res = `מרוץ ויקי · מרוץ\n●━○━◉\nהגעתי ב־3 קליקים\n${SITE}download/`;
  assert.equal(new URL(shareTargets({ text: res, link: `${SITE}download/` }).telegram).searchParams.get('text'), 'מרוץ ויקי · מרוץ\n●━○━◉\nהגעתי ב־3 קליקים');
});
