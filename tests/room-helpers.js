// Shared helpers for multiplayer room tests (real SupaTransport against the in-process Realtime mock).
import { expect } from '@playwright/test';
import { onboard, waitArticle, clickLink } from './helpers.js';

export const roomCode = () => String(1000 + Math.floor(Math.random() * 9000));

export async function hostRoom(newPlayer, c, name) {
  const p = await newPlayer(name);
  await onboard(p.page, name);
  await p.page.goto(`./#/room?code=${c}&create=1`);
  await expect(p.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
  return p;
}
export async function joinRoom(newPlayer, c, name) {
  const p = await newPlayer(name);
  await onboard(p.page, name, { query: `room=${c}` });
  await expect(p.page.locator('.join .code-box').first()).toHaveValue(c[0]);
  await p.page.click('#join');
  await expect(p.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
  return p;
}
/** Three players in one room: host first. */
export async function room3(newPlayer, names = ['אלף', 'בית', 'גימל']) {
  const c = roomCode();
  const A = await hostRoom(newPlayer, c, names[0]);
  const B = await joinRoom(newPlayer, c, names[1]);
  const C = await joinRoom(newPlayer, c, names[2]);
  for (const p of [A, B, C]) await expect(p.page.locator('.slot.filled')).toHaveCount(3, { timeout: 20_000 });
  return { c, A, B, C, all: [A, B, C] };
}
export async function setPair(H, start, target, mode = 'fewest') {
  await H.page.click('#settings');
  await H.page.click(`[data-mode="${mode}"]`);
  if (mode === 'clock') await H.page.click('[data-min="2"]');
  if (!(await H.page.locator('.custom').evaluate((d) => d.open))) await H.page.click('.custom summary');
  await H.page.fill('#cs', start); await H.page.fill('#ct', target);
  await H.page.click('#next');
  await expect(H.page.locator('.settings-card')).toContainText(`${start} ← ${target}`);
}
export async function startAndPlay(H, all, start) {
  await H.page.click('#start');
  for (const p of all) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); if (start) await waitArticle(p.page, start); else await waitArticle(p.page); }
}
/** Everyone is on the round result screen (with the countdown to the next round). */
export async function onResults(all, timeout = 20_000) {
  for (const p of all) await expect(p.page.locator('.round-res .rr-next')).toBeVisible({ timeout });
}
/** Current pair as shown in the game HUD: start article (first crumb) + target. */
export async function currentPair(p) {
  return {
    start: (await p.page.locator('#crumbs .crumb').last().textContent()).trim(),
    target: (await p.page.locator('#peek b').textContent()).trim(),
  };
}
/**
 * Win a round with a random pair: the next article the player opens is replaced (in this player's Wikipedia
 * mock only) by a page that links to the target, then the player clicks the target.
 */
export async function winRandomRound(p) {
  await waitArticle(p.page);
  const target = (await p.page.locator('#peek b').textContent()).trim();
  const via = await p.page.evaluate((target) => {
    const cur = document.querySelector('#art-title').textContent;
    const ok = (x) => x.dataset.t !== cur && x.dataset.t !== target && !/^\d/.test(x.dataset.t);
    const links = [...document.querySelectorAll('#art-body a.wl')].filter(ok);
    let a = links.find((x) => x.getBoundingClientRect().width > 0 && !x.closest('details:not([open])')) || links[0];
    if (!a) {
      // a few saved fixture pages are truncated stubs without game links: give this one a single link
      a = document.createElement('a');
      a.className = 'wl'; a.href = '#'; a.dataset.t = [target, cur].includes('טחינה') ? 'שוקולד' : 'טחינה'; a.textContent = a.dataset.t;
      document.querySelector('#art-body').appendChild(a);
    }
    a.closest('details')?.setAttribute('open', '');
    a.setAttribute('data-pick', '1');
    a.scrollIntoView({ block: 'center' });
    return a.dataset.t;
  }, target);
  const page = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><section data-mw-section-id="0"><p>דרך קצרה: <a rel="mw:WikiLink" href="./${encodeURIComponent(target.replace(/ /g, '_'))}" title="${target.replace(/"/g, '&quot;')}">${target}</a>.</p></section></body></html>`;
  p.wiki.overrides[p.wiki.resolve(via)] = page;
  await p.page.locator('#art-body a.wl[data-pick]').first().click();
  await waitArticle(p.page, p.wiki.resolve(via));
  await clickLink(p.page, target);
}
export const roomState = (p) => p.page.evaluate(async () => {
  const { ctx } = await import('/merotz-wiki/src/app.js');
  return JSON.parse(JSON.stringify(ctx.room?.state || null));
});
