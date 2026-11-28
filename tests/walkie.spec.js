// Walkie-talkie voice clips + emoji reactions in rooms (fake microphone, Supabase Realtime mock).
import { test, expect, installMocks, watchErrors } from './fixtures.js';
import { chromium } from '@playwright/test';
import { onboard, waitArticle } from './helpers.js';

test.describe.configure({ mode: 'parallel' });
const code = () => String(1000 + Math.floor(Math.random() * 9000));

async function player(newPlayer, name, { explained = true } = {}) {
  const p = await newPlayer(name);
  if (explained) await p.context.addInitScript(() => { try { localStorage.setItem('mw-mic-explained', '1'); } catch {} });
  return p;
}
async function room(newPlayer, names = ['אורי', 'בר', 'גיל']) {
  const c = code();
  const A = await player(newPlayer, names[0]);
  await onboard(A.page, names[0]);
  await A.page.goto(`./#/room?code=${c}&create=1`);
  await expect(A.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
  const ps = [A];
  for (const n of names.slice(1)) {
    const p = await player(newPlayer, n);
    await onboard(p.page, n, { query: `room=${c}` });
    await p.page.click('#join');
    await expect(p.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
    ps.push(p);
  }
  for (const p of ps) await expect(p.page.locator('.slot.filled')).toHaveCount(names.length, { timeout: 20_000 });
  for (const p of ps) p.id = await p.page.evaluate(async () => (await import('/merotz-wiki/src/app.js')).ctx.room.me.id);
  return { c, ps };
}
async function hold(p, ms) {
  const box = await p.page.locator('.wk-mic').boundingBox();
  await p.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.page.mouse.down();
  await p.page.waitForTimeout(ms);
  await p.page.mouse.up();
}
const voice = (p) => p.page.evaluate(() => JSON.parse(JSON.stringify(window.__mwVoice || { sent: [], played: [], dropped: 0, rejected: 0 })));
const sentOk = async (p) => (await voice(p)).sent.filter((s) => s.result === 'sent');
const playedFrom = async (p, id) => (await voice(p)).played.filter((x) => x.from === id);
const vparts = (hub, c) => hub.log.filter((m) => m.topic === `realtime:room-${c}` && m.event === 'm' && m.payload?.type === 'vpart');

test('3 players: a clip is sent, reassembled and played by the other two – not by the sender; "מדבר..." shown', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B, C] } = await room(newPlayer);
  const box = await B.page.locator('.wk-mic').boundingBox();
  await B.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await B.page.mouse.down();
  await expect(B.page.locator('.wk-mic')).toHaveClass(/recording/);
  await expect(A.page.locator('.wk-status')).toContainText('בר מדבר...');
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).toHaveClass(/wk-talking/);
  await B.page.waitForTimeout(1500);
  await B.page.mouse.up();
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  const sent = (await sentOk(B))[0];
  expect(sent.dur).toBeGreaterThanOrEqual(1200);
  for (const p of [A, C]) await expect.poll(async () => (await playedFrom(p, B.id)).length, { timeout: 10_000 }).toBe(1);
  expect((await voice(B)).played).toEqual([]);
  // parts carry clip id, part number, total and the codec
  const parts = vparts(hub, c);
  expect(parts.length).toBe(sent.parts);
  expect(parts[0].payload).toMatchObject({ clipId: sent.clipId, idx: 0, total: sent.parts });
  expect(parts[0].payload.mime).toMatch(/^audio\/(webm|mp4)/);
  await expect(A.page.locator('.wk-status')).not.toContainText('מדבר', { timeout: 10_000 });
});

test('a long clip is split into several parts and still plays', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await B.page.evaluate(() => { window.__MW_VOICE_CHUNK = 2000; });
  await hold(B, 4000);
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  const s = (await sentOk(B))[0];
  expect(s.parts).toBeGreaterThan(1);
  expect(vparts(hub, c).length).toBe(s.parts);
  for (const m of vparts(hub, c)) expect(m.payload.data.length).toBeLessThanOrEqual(2000);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
});

test('a lost part: the incomplete clip is dropped after 5 s, without errors', async ({ newPlayer, hub }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await B.page.evaluate(() => { window.__MW_VOICE_CHUNK = 2000; });
  hub.dropFilter = ({ payload }) => payload?.type === 'vpart' && payload.idx === 1;
  await hold(B, 3000);
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  expect((await sentOk(B))[0].parts).toBeGreaterThan(1);
  for (const p of [A, C]) await expect.poll(async () => (await voice(p)).dropped, { timeout: 12_000 }).toBeGreaterThanOrEqual(1);
  for (const p of [A, C]) expect((await voice(p)).played).toEqual([]);
});

test('two clips arriving together are played one after the other', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await Promise.all([hold(B, 1500), hold(C, 1500)]);
  await expect.poll(async () => (await voice(A)).played.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(async () => (await voice(A)).played.every((x) => x.endedAt), { timeout: 15_000 }).toBe(true);
  const [p1, p2] = (await voice(A)).played;
  expect(new Set([p1.from, p2.from])).toEqual(new Set([B.id, C.id]));
  expect(p2.startedAt).toBeGreaterThanOrEqual(p1.endedAt);
});

test('a press shorter than 0.4 s is cancelled silently', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await hold(B, 150);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0].result).toBe('short');
  await A.page.waitForTimeout(1000);
  expect(vparts(hub, c)).toEqual([]);
  expect((await voice(A)).played).toEqual([]);
  await expect(B.page.locator('.toast')).toHaveCount(0);
});

test('reaching 15 s sends automatically', async ({ newPlayer }) => {
  test.setTimeout(90_000);
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  const box = await B.page.locator('.wk-mic').boundingBox();
  await B.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await B.page.mouse.down();
  await expect.poll(async () => (await sentOk(B)).length, { timeout: 20_000 }).toBe(1); // still holding
  const s = (await sentOk(B))[0];
  expect(s.dur).toBeGreaterThanOrEqual(14_500);
  expect(s.dur).toBeLessThanOrEqual(15_500);
  await expect(B.page.locator('.wk-mic')).not.toHaveClass(/recording/);
  await B.page.mouse.up();
  await B.page.waitForTimeout(500);
  expect((await sentOk(B)).length).toBe(1);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 15_000 }).toBe(1);
});

test('rate limit: one clip every 2 s per player', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await hold(B, 600);
  await hold(B, 600); // immediately again → refused
  await expect(B.page.locator('.wk-status')).toContainText('אחת כל 2 שניות');
  await B.page.waitForTimeout(1500);
  expect((await sentOk(B)).length).toBe(1);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
  await B.page.waitForTimeout(1000);
  await hold(B, 600); // after 2 s → allowed
  await expect.poll(async () => (await sentOk(B)).length).toBe(2);
});

test('muting a player (tap in the list) stops their clips only for me', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await A.page.click(`.slot[data-pid="${B.id}"]`);
  await expect(A.page.locator('.toast').last()).toContainText('הושתק');
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).toHaveClass(/wk-muted/);
  await hold(B, 1000);
  await expect.poll(async () => (await playedFrom(C, B.id)).length, { timeout: 10_000 }).toBe(1);
  await A.page.waitForTimeout(1000);
  expect(await playedFrom(A, B.id)).toEqual([]);
  // unmute → plays again
  await A.page.click(`.slot[data-pid="${B.id}"]`);
  await expect(A.page.locator('.toast').last()).toContainText('בוטלה');
  await B.page.waitForTimeout(1200);
  await hold(B, 1000);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
});

test('"השמע הודעות קול" switched off: nothing plays on that device', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await A.page.locator('.voice-row b').click();
  await expect(A.page.locator('#voice-play')).not.toBeChecked();
  await hold(B, 1000);
  await expect.poll(async () => (await playedFrom(C, B.id)).length, { timeout: 10_000 }).toBe(1);
  await A.page.waitForTimeout(1000);
  expect((await voice(A)).played).toEqual([]);
  await A.page.reload();
  await expect(A.page.locator('#voice-play')).not.toBeChecked({ timeout: 20_000 }); // remembered on this device
});

test('first press explains, then asks for the microphone; a denied permission shows help and disables the button', async ({ hub }, info) => {
  // a browser WITHOUT --use-fake-ui-for-media-stream: the system prompt is dismissed → permission denied
  const browser = await chromium.launch({ ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}), args: ['--use-fake-device-for-media-stream'] });
  try {
    const vp = info.project.name === 'desktop' ? { width: 1440, height: 900 } : { width: 390, height: 844 };
    const context = await browser.newContext({ viewport: vp, locale: 'he-IL' });
    await installMocks(context, { hub, tag: 'deny' });
    const page = await context.newPage();
    const errors = watchErrors(page);
    await onboard(page, 'חסום');
    await page.goto(`./#/room?code=${code()}&create=1`);
    await expect(page.locator('.lobby .code-big')).toBeVisible({ timeout: 20_000 });
    await page.locator('.wk-mic').click();
    await expect(page.locator('.modal')).toContainText('כדי לשלוח הודעות קול');
    await page.click('.modal [data-close="ok"]');
    await expect(page.locator('.modal').last()).toContainText('אין גישה למיקרופון', { timeout: 10_000 });
    await expect(page.locator('.wk-mic')).toHaveClass(/unavailable/);
    await page.click('.modal [data-close]');
    await expect(page.locator('.wk-status')).toContainText('המיקרופון חסום');
    expect(errors).toEqual([]);
    await context.close();
  } finally { await browser.close(); }
});

test('microphone already allowed (system level): no explanation needed, the first press talks', async ({ newPlayer }) => {
  const A = await player(newPlayer, 'חדש', { explained: false });
  await A.context.grantPermissions(['microphone']); // allowed at system level → the Permissions API says "granted"
  await onboard(A.page, 'חדש');
  await A.page.goto(`./#/room?code=${code()}&create=1`);
  await expect(A.page.locator('.lobby .code-big')).toBeVisible({ timeout: 20_000 });
  await hold(A, 800);
  await expect(A.page.locator('.modal')).toHaveCount(0);
  await expect.poll(async () => (await sentOk(A)).length).toBe(1);
});

test('network lost in the middle of a recording: the clip is not sent and the button is disabled', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  const box = await B.page.locator('.wk-mic').boundingBox();
  await B.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await B.page.mouse.down();
  await B.page.waitForTimeout(800);
  await B.setOffline(true);
  await B.page.waitForTimeout(500);
  await B.page.mouse.up();
  await expect(B.page.locator('.toast').last()).toContainText('ההקלטה לא נשלחה');
  await expect(B.page.locator('.wk-mic')).toHaveClass(/disabled/);
  await expect(B.page.locator('.wk-status')).toContainText('אין חיבור');
  expect((await voice(B)).sent.at(-1).result).toBe('offline');
  expect(vparts(hub, c)).toEqual([]);
  await B.setOffline(false);
  await expect(B.page.locator('.wk-mic')).not.toHaveClass(/disabled/, { timeout: 30_000 });
  expect((await voice(A)).played).toEqual([]);
});

test('emoji reactions reach everyone and float over the sender', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await A.page.click('.wk-react-toggle');
  await expect(A.page.locator('.wk-react')).toHaveCount(6);
  await expect(A.page.locator('.wk-react')).toHaveText(['😂', '🔥', '😱', '👏', '🤯', '🐢']);
  await A.page.click('.wk-react[data-e="1"]');
  for (const p of [A, B, C]) await expect(p.page.locator(`.reaction-float[data-from="${A.id}"]`)).toHaveText('🔥');
  await expect(B.page.locator('.reaction-float')).toHaveCount(0, { timeout: 4000 }); // gone within ~2 s
});

test('reaction rate limit: one per second per player', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await A.page.click('.wk-react-toggle');
  for (let i = 0; i < 4; i++) await A.page.click('.wk-react[data-e="0"]');
  await expect(B.page.locator('.reaction-float')).toHaveCount(1);
  await B.page.waitForTimeout(400);
  await expect(B.page.locator('.reaction-float')).toHaveCount(1);
  await A.page.waitForTimeout(1100);
  await A.page.click('.wk-react[data-e="5"]');
  await expect(B.page.locator('.reaction-float', { hasText: '🐢' })).toHaveCount(1);
});

test('in the game: V records only when not typing (find-in-article field ignores it)', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await A.page.click('#settings'); await A.page.click('[data-mode="fewest"]'); await A.page.click('.custom summary');
  await A.page.fill('#cs', 'חומוס'); await A.page.fill('#ct', 'שוקולד'); await A.page.click('#next');
  await A.page.click('#start');
  for (const p of [A, B]) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); await waitArticle(p.page, 'חומוס'); }
  await expect(B.page.locator('.walkie.in-play .wk-mic')).toBeVisible();
  await B.page.click('#b-find');
  await expect(B.page.locator('#find-in')).toBeFocused();
  await B.page.keyboard.down('v');
  await B.page.waitForTimeout(900);
  await B.page.keyboard.up('v');
  await expect(B.page.locator('#find-in')).toHaveValue('v');
  expect((await voice(B)).sent).toEqual([]);
  await B.page.click('#find-close');
  await B.page.locator('#art-title').click();
  await B.page.keyboard.down('v');
  await expect(B.page.locator('.wk-mic')).toHaveClass(/recording/);
  await B.page.waitForTimeout(900);
  await B.page.keyboard.up('v');
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
  // the sender's avatar in the players strip glows while playing on A
  await expect(A.page.locator(`#strip .ps[data-pid="${B.id}"]`)).toBeVisible();
});

test('no walkie in solo games', async ({ page }) => {
  await onboard(page);
  await page.goto('./#/modes');
  await page.click('[data-mode="fewest"]');
  await page.click('.custom summary');
  await page.fill('#cs', 'חומוס'); await page.fill('#ct', 'שוקולד');
  await page.click('#next'); await page.click('#ready');
  await waitArticle(page, 'חומוס');
  await expect(page.locator('.walkie')).toHaveCount(0);
});
