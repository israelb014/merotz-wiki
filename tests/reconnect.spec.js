// Reconnecting to a room in the middle of a round: back within 60s (refresh, app in the background / screen off,
// network switch) → the SAME round exactly where the player was (article, route, clicks; the clock keeps running
// from the shared start). Away for more than 60s → wait in the lobby for the next round. 3 simulated players.
import { test, expect } from './fixtures.js';
import { waitArticle, clickLink, giveUp } from './helpers.js';
import { room3, setPair, startAndPlay, onResults, roomState } from './room-helpers.js';

test.describe.configure({ mode: 'parallel' });

const secondsLeft = async (p) => {
  const [m, s] = (await p.page.locator('#hud-time').textContent()).split(':').map(Number);
  return m * 60 + s;
};
const myId = (p) => p.page.evaluate(() => JSON.parse(localStorage.getItem('mw-room-session')).id);

test('refresh within 60s: "מתחבר מחדש…", then the same round – same article, clicks and route, clock not reset', async ({ newPlayer, hub }) => {
  const { c, A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד', 'clock'); // 2 minutes
  await startAndPlay(A, all, 'חומוס');
  const id = await myId(B);
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  await B.page.waitForTimeout(2500);
  const before = await secondsLeft(B);
  // the round progress is in IndexedDB, keyed by room + round
  const st = await roomState(A);
  const saved = await B.page.evaluate(async (k) => (await import('/merotz-wiki/src/lib/store.js')).get('kv', k), `mw-active-game:${c}:${st.round.id}`);
  expect(saved.snap.clicks).toBe(1);
  expect(saved.snap.stack.at(-1)).toBe('טחינה');
  // slow reconnect so the "reconnecting" screen can be seen
  hub.delayFilter = ({ tag, event }) => (tag === 'בית' && event === 'phx_join' ? 1500 : 0);
  await B.page.reload();
  await expect(B.page.locator('#connecting')).toHaveText('מתחבר מחדש…');
  await expect(B.page.locator('.play')).toBeVisible({ timeout: 30_000 });
  hub.delayFilter = null;
  await waitArticle(B.page, 'טחינה');
  await expect(B.page.locator('#clicks b')).toHaveText('1');
  await expect(B.page.locator('#crumbs .crumb')).toHaveText(['טחינה', 'חומוס']);
  expect(await myId(B)).toBe(id); // the same player
  const after = await secondsLeft(B);
  expect(after).toBeLessThan(before); // elapsed keeps counting from the shared start
  expect(after).toBeGreaterThan(before - 15);
  // the others kept playing; B finishes the round from where it was – full route
  await clickLink(B.page, 'שוקולד');
  await onResults(all);
  for (const p of all) {
    await expect(p.page.locator('.rr-winner-name')).toHaveText('בית');
    await expect(p.page.locator('.rr-route .rl-n em')).toHaveText(['חומוס', 'טחינה', 'שוקולד']);
    await expect(p.page.locator('.rr-row', { hasText: 'בית' }).locator('.rr-clicks')).toHaveText('2 קליקים');
  }
});

test('app in the background / network switch under 60s: dimmed avatar for the others, the round goes on, then the same spot', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, all, 'חומוס');
  const id = await myId(B);
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  // background: the page is frozen and the OS drops the network
  const cdp = await B.context.newCDPSession(B.page);
  await B.setOffline(true);
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
  for (const p of [A, C]) await expect(p.page.locator(`#strip .ps[data-pid="${id}"]`)).toHaveClass(/absent/, { timeout: 15_000 });
  // the round does not wait: C keeps moving meanwhile
  await clickLink(C.page, 'טחינה'); await waitArticle(C.page, 'טחינה');
  await A.page.waitForTimeout(4000);
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
  await expect(B.page.locator('#reconn')).toBeVisible(); // still offline: "מתחבר מחדש…" over the game
  await expect(B.page.locator('#reconn')).toHaveText(/מתחבר מחדש/);
  await B.setOffline(false);
  await expect(B.page.locator('#reconn')).toBeHidden({ timeout: 30_000 });
  for (const p of [A, C]) await expect(p.page.locator(`#strip .ps[data-pid="${id}"]`)).not.toHaveClass(/absent/, { timeout: 30_000 });
  await expect(B.page.locator('#art-title')).toHaveText('טחינה');
  await expect(B.page.locator('#clicks b')).toHaveText('1');
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"] .pb`)).toHaveText('1');
  await clickLink(B.page, 'שוקולד');
  await onResults(all);
  for (const p of all) await expect(p.page.locator('.rr-winner-name')).toHaveText('בית');
});

test('the round does not wait for a disconnected player', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, all, 'חומוס');
  const id = await myId(B);
  await B.setOffline(true);
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"]`)).toHaveClass(/absent/, { timeout: 15_000 });
  const t0 = Date.now();
  await giveUp(A.page); await giveUp(C.page);
  await onResults([A, C]);
  expect(Date.now() - t0).toBeLessThan(15_000); // not 60s
  await expect(A.page.locator('.rr-none')).toBeVisible();
  await expect(A.page.locator('.rr-row', { hasText: 'בית' }).locator('.tag')).toHaveText('התנתק');
  void all;
});

test('away for more than 60s (page stayed open): out of this round, waits in the lobby, plays the next round', async ({ newPlayer }) => {
  test.setTimeout(240_000);
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, all, 'חומוס');
  const id = await myId(B);
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  await B.setOffline(true);
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"]`)).toHaveClass(/absent/, { timeout: 15_000 });
  await B.page.waitForTimeout(62_000);
  await B.setOffline(false);
  await expect(B.page.locator('.lobby .banner', { hasText: 'תצטרפו אוטומטית לסיבוב הבא' })).toBeVisible({ timeout: 30_000 });
  await expect(B.page.locator('.toast', { hasText: 'יותר מדקה' })).toBeVisible();
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"] .pb.bad`)).toBeVisible({ timeout: 15_000 }); // out of the round
  await clickLink(C.page, 'טחינה'); await waitArticle(C.page, 'טחינה'); await clickLink(C.page, 'שוקולד');
  await onResults([A, C]);
  await expect(A.page.locator('.rr-row', { hasText: 'בית' }).locator('.tag')).toHaveText('התנתק');
  for (const p of all) await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); // next round, B in it
  await expect(B.page.locator('#strip .ps')).toHaveCount(3);
  expect(await myId(B)).toBe(id);
});

test('refresh after more than 60s away: a new player who waits in the lobby for the next round', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, all, 'חומוס');
  const id = await myId(B);
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  // as if the app was closed 61s ago: the saved room session is older than 60s
  await B.page.evaluate(async () => {
    const { ctx } = await import('/merotz-wiki/src/app.js');
    ctx.room.persistSession = () => {};
    for (const st of [localStorage, sessionStorage]) { const s = JSON.parse(st.getItem('mw-room-session')); s.ts -= 61_000; st.setItem('mw-room-session', JSON.stringify(s)); }
  });
  await B.page.reload();
  await expect(B.page.locator('.lobby .banner', { hasText: 'תצטרפו אוטומטית לסיבוב הבא' })).toBeVisible({ timeout: 30_000 });
  expect(await myId(B)).not.toBe(id);
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"]`)).toHaveClass(/absent/, { timeout: 15_000 });
  await clickLink(C.page, 'טחינה'); await waitArticle(C.page, 'טחינה'); await clickLink(C.page, 'שוקולד');
  await onResults([A, C]);
  for (const p of all) await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 });
  await expect(B.page.locator('#strip .ps')).toHaveCount(3);
  await waitArticle(B.page);
  await expect(B.page.locator('#clicks b')).toHaveText('0'); // a fresh round, nothing carried over
});
