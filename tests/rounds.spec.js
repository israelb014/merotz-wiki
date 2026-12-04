// Room rounds (all modes): the first player to reach the target wins the round and the round ends for everyone;
// a result screen with an 8s countdown, then the next round starts by itself with a new pair; a room scoreboard.
// 3 simulated players (separate browser contexts) over the real SupaTransport + the Realtime mock.
import { test, expect } from './fixtures.js';
import { waitArticle, clickLink, giveUp } from './helpers.js';
import { room3, roomCode, hostRoom, joinRoom, setPair, startAndPlay, onResults, currentPair, winRandomRound, roomState } from './room-helpers.js';

test.describe.configure({ mode: 'parallel' });

const winnerName = (p) => p.page.locator('.rr-winner-name');
const boardWins = (p, name) => p.page.locator('.board-row', { hasText: name }).locator('.board-wins b');

test('first arrival ends the round for everyone: lock overlay, winner + route, clicks, where each stopped, scoreboard', async ({ newPlayer, hub }) => {
  const { c, A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'שוקולד', 'fewest');
  await expect(A.page.locator('.lobby')).toBeVisible();
  await A.page.click('#start');
  for (const p of all) await expect(p.page.locator('.pregame .pg-rule')).toContainText('מי שמגיע ראשון ליעד – מנצח בסיבוב');
  for (const p of all) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); await waitArticle(p.page, 'חומוס'); }
  // A takes one step, B two (arrives), C none
  await clickLink(A.page, 'טחינה'); await waitArticle(A.page, 'טחינה');
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  await clickLink(B.page, 'שוקולד');
  // everyone else is stopped where they are, with the winner's name
  for (const p of [A, C]) {
    await expect(p.page.locator('.end-flash.room-won .rw-name')).toHaveText('בית הגיע/ה ליעד!', { timeout: 10_000 });
    await expect(p.page.locator('#art-body')).toHaveClass(/links-off/);
  }
  await expect(B.page.locator('.end-flash.win')).toContainText('הגעת ליעד!');
  await onResults(all);
  for (const p of all) {
    await expect(winnerName(p)).toHaveText('בית');
    await expect(p.page.locator('.rr-hero .rr-crown svg')).toBeVisible();
    await expect(p.page.locator('.rr-route .rl-n')).toHaveCount(3); // חומוס → טחינה → שוקולד
    await expect(p.page.locator('.rr-route')).toContainText('שוקולד');
    await expect(p.page.locator('.rr-row')).toHaveCount(3);
    await expect(p.page.locator('.rr-row').first()).toContainText('בית');
    await expect(p.page.locator('.rr-row', { hasText: 'אלף' }).locator('.rr-clicks')).toHaveText('קליק אחד');
    await expect(p.page.locator('.rr-row', { hasText: 'אלף' }).locator('.rr-stop')).toContainText('טחינה');
    await expect(p.page.locator('.rr-row', { hasText: 'גימל' }).locator('.rr-stop')).toContainText('חומוס');
    await expect(p.page.locator('.rr-row', { hasText: 'גימל' }).locator('.tag')).toHaveText('לא הגיע');
    await expect(boardWins(p, 'בית')).toHaveText('1');
    await expect(boardWins(p, 'אלף')).toHaveText('0');
    await expect(boardWins(p, 'גימל')).toHaveText('0');
    await expect(p.page.locator('.board-row').first()).toContainText('בית');
  }
  // routes stay hidden during play: no route message before the round ended
  const topic = `realtime:room-${c}`;
  const endAt = hub.log.find((m) => m.topic === topic && m.payload?.type === 'state' && m.payload.state?.phase === 'results')?.at;
  const routes = hub.log.filter((m) => m.topic === topic && m.payload?.type === 'route');
  expect(endAt).toBeTruthy();
  expect(routes.length).toBeGreaterThanOrEqual(2); // B and C answer the round end (A is the host: its route rides on the state)
  for (const m of routes) expect(m.at).toBeGreaterThanOrEqual(endAt);
  for (const m of hub.log.filter((m) => m.topic === topic && m.payload?.type === 'state' && m.payload.state?.phase === 'playing')) {
    expect(Object.keys(m.payload.state.routes || {})).toEqual([]);
  }
});

test('near-simultaneous arrivals: the host decides by elapsed time from the shared start, not by message order', async ({ newPlayer, hub }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה', 'race');
  await startAndPlay(A, all, 'חומוס');
  // B arrives first, but the network holds B's arrival for 1.2s; C arrives 0.9s after B, so the host hears C first
  hub.delayFilter = ({ tag, payload }) => (tag === 'בית' && payload?.payload?.type === 'progress' && payload.payload.status === 'finished' ? 1200 : 0);
  await clickLink(B.page, 'טחינה');
  await expect(B.page.locator('.end-flash.win')).toBeVisible();
  await C.page.waitForTimeout(900);
  await clickLink(C.page, 'טחינה');
  await onResults(all);
  for (const p of all) await expect(winnerName(p)).toHaveText('בית');
  for (const p of all) await expect(p.page.locator('.rr-row', { hasText: 'גימל' }).locator('.tag')).toHaveText('הגיע'); // arrived, lost the tie-break
  await expect(A.page.locator('.rr-row', { hasText: 'אלף' }).locator('.tag')).toHaveText('לא הגיע');
  const st = await roomState(A);
  const el = Object.fromEntries(st.results.ranking.map((p) => [p.name, p.elapsed]));
  expect(el['בית']).toBeLessThan(el['גימל']);
  expect(st.board[st.results.winnerId].wins).toBe(1);
});

test('next round starts by itself after the 8s countdown: new pair, same settings, 3-2-1, wins in the players strip', async ({ newPlayer, hub }) => {
  const { c, A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה', 'fewest');
  await startAndPlay(A, all, 'חומוס');
  await clickLink(B.page, 'טחינה');
  await onResults(all);
  // the ring counts down
  const s1 = Number(await C.page.locator('#next-sec').textContent());
  expect(s1).toBeGreaterThanOrEqual(6);
  await expect.poll(async () => Number(await C.page.locator('#next-sec').textContent()), { timeout: 5000 }).toBeLessThan(s1);
  for (const p of all) await expect(p.page.locator('.pregame')).toBeVisible({ timeout: 15_000 });
  // 8s from the round end to the next round (state broadcasts by the host)
  const states = hub.log.filter((m) => m.topic === `realtime:room-${c}` && m.payload?.type === 'state').map((m) => ({ at: m.at, ph: m.payload.state.phase, msg: m.payload.state.msg }));
  const endAt = states.find((x) => x.ph === 'results').at;
  const pickAt = states.find((x) => x.at > endAt && x.msg === 'בוחרים זוג ערכים…').at;
  expect(pickAt - endAt).toBeGreaterThanOrEqual(7900);
  expect(pickAt - endAt).toBeLessThan(9500);
  const titles = await A.page.locator('.pg-title').allTextContents();
  expect(titles).not.toEqual(['חומוס', 'טחינה']);
  for (const p of all) await expect(p.page.locator('.pg-rule')).toContainText('הכי מעט קליקים'); // same mode
  for (const p of all) await expect(p.page.locator('#cdn')).toBeVisible(); // the usual countdown
  for (const p of all) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 15_000 }); await waitArticle(p.page); }
  const pair = await currentPair(A);
  expect(pair).toEqual({ start: titles[0], target: titles[1] });
  for (const p of all) expect(await currentPair(p)).toEqual(pair);
  // "ניצחונות" next to each avatar in the strip
  const st = await roomState(A);
  const bId = st.roster.find((r) => r.name === 'בית').id;
  for (const p of all) {
    await expect(p.page.locator(`#strip .ps[data-pid="${bId}"] .ps-wins b`)).toHaveText('1');
    await expect(p.page.locator('#strip .ps-wins b')).toHaveText(['0', '1', '0']);
  }
  expect(st.settings.mode).toBe('fewest');
  expect(new Set(st.pairs).size).toBe(2);
  // the host never repeats a pair in this room session
  const fresh = await A.page.evaluate(async () => {
    const { ctx } = await import('/merotz-wiki/src/app.js');
    const r = ctx.room; const keys = new Set(r.state.pairs); const got = [];
    for (let i = 0; i < 8; i++) { const p = await r._randomPair(); const k = `${p.start}\u0001${p.target}`; got.push(keys.has(k)); keys.add(k); r.state.pairs.push(k); }
    return got;
  });
  expect(fresh).toEqual(Array(8).fill(false));
});

test('host pause: countdown stops for everyone; "המשך" resumes it, "חזרה ללובי" brings everyone to the lobby', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה');
  await startAndPlay(A, all, 'חומוס');
  await clickLink(C.page, 'טחינה');
  await onResults(all);
  for (const p of [B, C]) await expect(p.page.locator('#pause, #resume, #to-lobby')).toHaveCount(0); // host only
  await A.page.click('#pause');
  for (const p of all) await expect(p.page.locator('.rr-next')).toHaveClass(/paused/);
  await expect(B.page.locator('.rr-next')).toContainText('המארח עצר את הספירה');
  const frozen = await B.page.locator('#next-sec').textContent();
  await A.page.waitForTimeout(9500);
  for (const p of all) await expect(p.page.locator('.round-res')).toBeVisible(); // no new round
  expect(await B.page.locator('#next-sec').textContent()).toBe(frozen);
  // continue → counts down again → pause once more → back to the lobby
  await A.page.click('#resume');
  await expect.poll(async () => Number(await B.page.locator('#next-sec').textContent()), { timeout: 4000 }).toBeLessThan(Number(frozen));
  await A.page.click('#pause');
  await expect(A.page.locator('#to-lobby')).toBeVisible();
  await A.page.click('#to-lobby');
  for (const p of all) await expect(p.page.locator('.lobby')).toBeVisible({ timeout: 10_000 });
  await A.page.waitForTimeout(9000);
  for (const p of all) await expect(p.page.locator('.lobby')).toBeVisible(); // nothing auto-starts from the lobby
  // the host can change settings and start again; the scoreboard is kept for the room session
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, all, 'חומוס');
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה'); await clickLink(B.page, 'שוקולד');
  await onResults(all);
  for (const p of all) { await expect(boardWins(p, 'גימל')).toHaveText('1'); await expect(boardWins(p, 'בית')).toHaveText('1'); }
});

test('host leaves during the countdown: a new host takes over, the next round still starts and the scoreboard is kept', async ({ newPlayer }) => {
  const { A, B, C } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה');
  await startAndPlay(A, [A, B, C], 'חומוס');
  await clickLink(B.page, 'טחינה');
  await onResults([A, B, C]);
  await A.page.click('#leave-room');
  await A.page.click('.modal [data-close="ok"]');
  await expect(A.page.locator('.home')).toBeVisible();
  await expect(B.page.locator('.toast', { hasText: 'עכשיו את/ה המארח/ת' })).toBeVisible({ timeout: 15_000 });
  await expect(B.page.locator('#pause')).toBeVisible();
  for (const p of [B, C]) await expect(p.page.locator('.pregame')).toBeVisible({ timeout: 20_000 });
  for (const p of [B, C]) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 15_000 }); await waitArticle(p.page); }
  for (const p of [B, C]) await expect(p.page.locator('#strip .ps')).toHaveCount(2);
  const st = await roomState(C);
  const bId = st.roster.find((r) => r.name === 'בית').id;
  expect(st.hostId).toBe(bId);
  expect(st.board[bId].wins).toBe(1);
  await expect(C.page.locator(`#strip .ps[data-pid="${bId}"] .ps-wins b`)).toHaveText('1');
  // C wins this round with the new host deciding
  await winRandomRound(C);
  await onResults([B, C]);
  for (const p of [B, C]) { await expect(winnerName(p)).toHaveText('גימל'); await expect(boardWins(p, 'בית')).toHaveText('1'); await expect(boardWins(p, 'גימל')).toHaveText('1'); }
});

test('scoreboard counts round wins over several rounds, sorted', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה');
  await startAndPlay(A, all, 'חומוס');
  await clickLink(B.page, 'טחינה');
  await onResults(all);
  for (const p of all) await expect(p.page.locator('.board-row').first()).toContainText('בית');
  // round 2 and 3: random pairs, C wins both
  for (let round = 2; round <= 3; round++) {
    for (const p of all) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); await waitArticle(p.page); }
    await winRandomRound(C);
    await onResults(all);
    await expect(winnerName(A)).toHaveText('גימל');
  }
  for (const p of all) {
    await expect(p.page.locator('.board-row .board-name')).toHaveText(['גימל', 'בית', 'אלף']);
    await expect(p.page.locator('.board-row .board-wins b')).toHaveText(['2', '1', '0']);
  }
  const st = await roomState(B);
  expect(Object.values(st.board).map((b) => b.wins).sort()).toEqual([0, 1, 2]);
  expect(new Set(st.pairs).size).toBe(3);
});

test('no-winner round (everyone gave up): no crown, scoreboard unchanged, a late joiner waits and joins the next round', async ({ newPlayer }) => {
  const { c, A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה', 'six');
  await startAndPlay(A, all, 'חומוס');
  // a 4th player arrives mid-round: lobby with "join at the next round"
  const D = await joinRoom(newPlayer, c, 'דלת');
  await expect(D.page.locator('.lobby .banner')).toContainText('תצטרפו אוטומטית לסיבוב הבא');
  for (const p of all) await giveUp(p.page);
  await onResults(all);
  for (const p of all) {
    await expect(p.page.locator('.rr-none')).toHaveText('אף אחד לא הגיע ליעד');
    await expect(winnerName(p)).toHaveCount(0);
    await expect(p.page.locator('.rr-hero .rr-crown')).toHaveCount(0);
    await expect(p.page.locator('.rr-row .tag')).toHaveText(['ויתר', 'ויתר', 'ויתר']);
    await expect(p.page.locator('.board-row .board-wins b')).toHaveText(['0', '0', '0']);
  }
  await expect(D.page.locator('.lobby .banner')).toContainText('הסיבוב הבא מתחיל בעוד רגע');
  // the next round starts automatically and includes the late joiner
  for (const p of [...all, D]) await expect(p.page.locator('.pregame')).toBeVisible({ timeout: 15_000 });
  for (const p of [...all, D]) await expect(p.page.locator('.play')).toBeVisible({ timeout: 15_000 });
  await expect(D.page.locator('#strip .ps')).toHaveCount(4);
});

test('only one player left after a round: no auto-start, back to the lobby', async ({ newPlayer }) => {
  const { A, B, C, all } = await room3(newPlayer);
  await setPair(A, 'חומוס', 'טחינה');
  await startAndPlay(A, all, 'חומוס');
  await clickLink(A.page, 'טחינה');
  await onResults(all);
  for (const p of [B, C]) { await p.page.click('#leave-room'); await p.page.click('.modal [data-close="ok"]'); await expect(p.page.locator('.home')).toBeVisible(); }
  await expect(A.page.locator('.lobby')).toBeVisible({ timeout: 15_000 });
  await expect(A.page.locator('.slot.filled')).toHaveCount(1);
  await A.page.waitForTimeout(3000);
  await expect(A.page.locator('.lobby')).toBeVisible();
});

test('reconnecting in the middle of a round (reload): waits in the lobby and plays the next round', async ({ newPlayer }) => {
  const c = roomCode();
  const A = await hostRoom(newPlayer, c, 'יציב');
  const B = await joinRoom(newPlayer, c, 'חוזר');
  const C = await joinRoom(newPlayer, c, 'שלישי');
  await setPair(A, 'חומוס', 'שוקולד');
  await startAndPlay(A, [A, B, C], 'חומוס');
  const id = await B.page.evaluate(() => JSON.parse(localStorage.getItem('mw-room-session')).id);
  await clickLink(B.page, 'טחינה'); await waitArticle(B.page, 'טחינה');
  await B.page.reload();
  await expect(B.page.locator('.lobby .banner')).toContainText('תצטרפו אוטומטית לסיבוב הבא', { timeout: 20_000 });
  expect(await B.page.evaluate(() => JSON.parse(localStorage.getItem('mw-room-session')).id)).toBe(id); // same player
  await expect(A.page.locator(`#strip .ps[data-pid="${id}"] .pb.bad`)).toBeVisible({ timeout: 10_000 }); // out of this round
  await clickLink(C.page, 'טחינה'); await waitArticle(C.page, 'טחינה'); await clickLink(C.page, 'שוקולד');
  await onResults([A, C]);
  await expect(A.page.locator('.rr-row', { hasText: 'חוזר' }).locator('.tag')).toHaveText('התנתק');
  for (const p of [A, B, C]) await expect(p.page.locator('.pregame')).toBeVisible({ timeout: 15_000 });
  for (const p of [A, B, C]) await expect(p.page.locator('.play')).toBeVisible({ timeout: 15_000 });
  await expect(B.page.locator('#strip .ps')).toHaveCount(3);
});
