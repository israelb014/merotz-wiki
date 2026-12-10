// Live walkie-talkie (push-to-talk) + emoji reactions in rooms: 3 simulated players with fake microphones
// (--use-fake-device-for-media-stream), WebRTC between the browser contexts (no STUN in tests), signaling and the
// streaming / clip fallbacks over the Supabase Realtime mock. Audio is checked with WebRTC inbound stats (energy).
import { test, expect, installMocks, watchErrors } from './fixtures.js';
import { chromium } from '@playwright/test';
import { onboard, waitArticle } from './helpers.js';

test.describe.configure({ mode: 'parallel' });
const code = () => String(1000 + Math.floor(Math.random() * 9000));

async function player(newPlayer, name, { explained = true, init = null } = {}) {
  const p = await newPlayer(name);
  if (explained) await p.context.addInitScript(() => { try { localStorage.setItem('mw-mic-explained', '1'); } catch {} });
  if (init) await p.context.addInitScript(init);
  return p;
}
async function room(newPlayer, names = ['אורי', 'בר', 'גיל'], { init = null, inits = {} } = {}) {
  const c = code();
  const A = await player(newPlayer, names[0], { init: inits[names[0]] || init });
  await onboard(A.page, names[0]);
  await A.page.goto(`./#/room?code=${c}&create=1`);
  await expect(A.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
  const ps = [A];
  for (const n of names.slice(1)) {
    const p = await player(newPlayer, n, { init: inits[n] || init });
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

const down = async (p) => {
  const box = await p.page.locator('.wk-mic').boundingBox();
  await p.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.page.mouse.down();
};
const up = (p) => p.page.mouse.up();
const peers = (p) => p.page.evaluate(() => window.__mwVoice.peers());
const energy = async (p, id) => (await p.page.evaluate(() => window.__mwVoice.levels()))[id]?.energy || 0;
const vstreams = (hub, c) => hub.log.filter((m) => m.topic === `realtime:room-${c}` && m.payload?.type === 'vstream');
const isSignal = (m) => m.payload?.payload?.type === 'vsig' || m.payload?.type === 'vsig';
/** Every player's mesh: all peers in this mode. */
async function allModes(ps, mode, timeout = 20_000) {
  for (const p of ps) await expect.poll(async () => (await peers(p)).map((x) => x.mode).join(','), { timeout }).toBe(Array(ps.length - 1).fill(mode).join(','));
}
/** Energy received from `from` grows (live audio arrives). */
async function hears(p, from, { timeout = 5000, min = 0.0005 } = {}) {
  const e0 = await energy(p, from.id);
  await expect.poll(async () => (await energy(p, from.id)) - e0, { timeout, intervals: [100] }).toBeGreaterThan(min);
}
async function silentFrom(p, from, ms = 1500) {
  const e0 = await energy(p, from.id);
  await p.page.waitForTimeout(ms);
  return (await energy(p, from.id)) - e0;
}
const CLIP = () => { window.__MW_VOICE_MODE = 'clip'; };

test('live: the others hear it while the button is still held (WebRTC); speaking rings + indicator; silence after release', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'rtc');
  // signaling went over the room channel: offers / answers / ICE batches addressed to one player each
  const sig = hub.log.filter((m) => m.topic === `realtime:room-${c}` && m.payload?.type === 'vsig').map((m) => m.payload);
  expect(sig.filter((x) => x.kind === 'offer').length).toBeGreaterThanOrEqual(3);
  expect(sig.filter((x) => x.kind === 'answer').length).toBeGreaterThanOrEqual(3);
  for (const x of sig) expect(typeof x.to).toBe('string');
  await down(B);
  await expect(B.page.locator('.wk-mic')).toHaveClass(/recording/);
  await expect(B.page.locator('.wk-status')).toContainText('משדר');
  // heard live by both others – the button is still held
  await hears(A, B); await hears(C, B);
  await expect(A.page.locator('.wk-status')).toContainText('בר מדבר...');
  for (const p of [A, B, C]) await expect(p.page.locator(`.slot[data-pid="${B.id}"]`)).toHaveClass(/wk-talking/);
  await expect(A.page.locator('.wk-speakers .wk-spk')).toHaveCount(1);
  await expect(A.page.locator(`.wk-speakers .wk-spk[data-pid="${B.id}"]`)).toHaveText('ב');
  expect(await B.page.evaluate(() => window.__mwVoice.mic())).toEqual({ state: 'live', enabled: true });
  await up(B);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0]).toMatchObject({ result: 'live', rtc: 2, stream: 0, clip: 0 });
  expect(await B.page.evaluate(() => window.__mwVoice.mic())).toEqual({ state: 'live', enabled: false }); // kept, disabled
  await expect(A.page.locator('.wk-speakers')).toBeHidden({ timeout: 5000 });
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).not.toHaveClass(/wk-talking/);
  await A.page.waitForTimeout(600);
  expect(await silentFrom(A, B)).toBeLessThan(0.0005); // the track is disabled: silence
  // second press: audio starts quickly (the microphone is already open)
  const e0 = await energy(A, B.id);
  await down(B);
  const t0 = Date.now();
  await expect.poll(async () => (await energy(A, B.id)) - e0, { timeout: 3000, intervals: [50] }).toBeGreaterThan(0.0005);
  const latency = Date.now() - t0;
  await up(B);
  expect(latency).toBeLessThan(1500); // includes the 50ms stats polling; WebRTC itself is well under 300ms
  // no audio is ever sent over the room channel in WebRTC mode
  expect(vstreams(hub, c)).toEqual([]);
  expect(vparts(hub, c)).toEqual([]);
});

test('two players talk at the same time: the third hears both together, two rings and two speakers by the button', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'rtc');
  await Promise.all([down(B), down(C)]);
  await Promise.all([hears(A, B), hears(A, C)]);
  await expect(A.page.locator('.wk-speakers .wk-spk')).toHaveCount(2);
  await expect(A.page.locator('.wk-status')).toContainText('מדברים...');
  for (const id of [B.id, C.id]) await expect(A.page.locator(`.slot[data-pid="${id}"]`)).toHaveClass(/wk-talking/);
  // B and C hear each other while both talk
  await hears(B, C); await hears(C, B);
  await expect(B.page.locator('.wk-status')).toContainText('משדר… (גם גיל)');
  await Promise.all([up(B), up(C)]);
  await expect(A.page.locator('.wk-speakers')).toBeHidden({ timeout: 5000 });
});

test('mute a player (tap) and the global sound switch: only on this device', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'rtc');
  await A.page.click(`.slot[data-pid="${B.id}"]`);
  await expect(A.page.locator('.toast').last()).toContainText('הושתק');
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).toHaveClass(/wk-muted/);
  await down(B);
  await hears(C, B);
  await expect.poll(async () => (await peers(A)).find((x) => x.pid === B.id).muted).toBe(true);
  expect((await peers(A)).find((x) => x.pid === C.id).muted).toBe(false);
  expect((await peers(C)).find((x) => x.pid === B.id).muted).toBe(false);
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).not.toHaveClass(/wk-playing/);
  await up(B);
  await A.page.click(`.slot[data-pid="${B.id}"]`);
  await expect(A.page.locator('.toast').last()).toContainText('בוטלה');
  await expect.poll(async () => (await peers(A)).find((x) => x.pid === B.id).muted).toBe(false);
  // global switch off on C: everything muted there, remembered after a reload
  await C.page.locator('.voice-row b').click();
  await expect(C.page.locator('#voice-play')).not.toBeChecked();
  await expect.poll(async () => (await peers(C)).every((x) => x.muted)).toBe(true);
  await C.page.reload();
  await expect(C.page.locator('#voice-play')).not.toBeChecked({ timeout: 20_000 });
});

test('WebRTC blocked (strict NAT): after 6s every peer falls back to live streaming over the room channel', async ({ newPlayer, hub }) => {
  hub.dropFilter = (m) => isSignal(m); // no offer / answer / ICE ever arrives
  const { c, ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'stream', 25_000);
  await down(B);
  // chunks arrive and play on A and C while B is still holding
  for (const p of [A, C]) {
    await expect.poll(async () => (await voice(p)).streams.filter((s) => s.from === B.id).reduce((n, s) => n + s.chunks, 0), { timeout: 5000 }).toBeGreaterThan(2);
    await expect.poll(async () => (await voice(p)).streams.some((s) => s.from === B.id && s.playing), { timeout: 5000 }).toBe(true);
  }
  await expect(A.page.locator(`.slot[data-pid="${B.id}"]`)).toHaveClass(/wk-playing/);
  await B.page.waitForTimeout(1500);
  await up(B);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0]).toMatchObject({ result: 'live', rtc: 0, stream: 2, clip: 0 });
  const msgs = vstreams(hub, c).map((m) => m.payload);
  const data = msgs.filter((m) => !m.end);
  expect(data[0].seq).toBe(0);
  expect(data[0].mime).toMatch(/^audio\/webm/);
  expect(data.map((m) => m.seq)).toEqual(data.map((_, i) => i)); // small ordered chunks
  for (const m of data) { expect(m.data.length).toBeLessThanOrEqual(6000); expect(m.to.sort()).toEqual([A.id, C.id].sort()); }
  expect(msgs.at(-1)).toMatchObject({ end: true, seq: data.length });
  // within the broadcast budget: at most ~10 voice messages per second from one device
  const at = vstreams(hub, c).map((m) => m.at);
  const span = (at.at(-1) - at[0]) / 1000;
  expect(at.length / Math.max(1, span)).toBeLessThanOrEqual(10);
  await expect.poll(async () => (await voice(A)).streams.find((s) => s.from === B.id)?.ended, { timeout: 5000 }).toBe(true);
  expect(vparts(hub, c)).toEqual([]);
});

test('mode per peer: A↔B on WebRTC while C (WebRTC blocked to B) gets the stream – the same press, both live', async ({ newPlayer, hub }) => {
  const c = code();
  const join = async (n) => {
    const p = await player(newPlayer, n);
    await onboard(p.page, n, { query: `room=${c}` }); await p.page.click('#join');
    await expect(p.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
    p.id = await p.page.evaluate(async () => (await import('/merotz-wiki/src/app.js')).ctx.room.me.id);
    return p;
  };
  const A = await player(newPlayer, 'אורי');
  await onboard(A.page, 'אורי'); await A.page.goto(`./#/room?code=${c}&create=1`);
  await expect(A.page.locator('.lobby .code-big')).toHaveText(c, { timeout: 20_000 });
  A.id = await A.page.evaluate(async () => (await import('/merotz-wiki/src/app.js')).ctx.room.me.id);
  const B = await join('בר');
  // from now on B's signaling only gets through to / from A (C sits behind a NAT that blocks B)
  hub.dropFilter = (m) => { const p = m.payload?.payload || m.payload; return p?.type === 'vsig' && ((p.from === B.id && p.to !== A.id) || (p.to === B.id && p.from !== A.id)); };
  const C = await join('גיל');
  await expect.poll(async () => Object.fromEntries((await peers(B)).map((x) => [x.pid, x.mode])), { timeout: 25_000 }).toEqual({ [A.id]: 'rtc', [C.id]: 'stream' });
  await down(B);
  await hears(A, B);
  await expect.poll(async () => (await voice(C)).streams.some((s) => s.from === B.id && s.playing), { timeout: 6000 }).toBe(true);
  await up(B);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0]).toMatchObject({ result: 'live', rtc: 1, stream: 1 });
  for (const m of vstreams(hub, c)) expect(m.payload.to).toEqual([C.id]); // A gets WebRTC only, never the stream
  expect((await voice(A)).streams).toEqual([]);
});

test('last resort: a device that cannot play streams gets the press as a clip on release, the others hear it live', async ({ newPlayer, hub }) => {
  hub.dropFilter = (m) => isSignal(m);
  const { c, ps: [A, B, C] } = await room(newPlayer, ['אורי', 'בר', 'גיל'], { inits: { 'גיל': () => { window.__MW_MSE_OFF = true; } } });
  await expect.poll(async () => Object.fromEntries((await peers(B)).map((x) => [x.pid, x.mode])), { timeout: 25_000 }).toEqual({ [A.id]: 'stream', [C.id]: 'clip' });
  await down(B);
  await expect.poll(async () => (await voice(A)).streams.some((s) => s.from === B.id && s.chunks > 0), { timeout: 5000 }).toBe(true);
  expect((await voice(C)).played).toEqual([]); // nothing yet for C
  await B.page.waitForTimeout(1200);
  await up(B);
  await expect.poll(async () => (await playedFrom(C, B.id)).length, { timeout: 10_000 }).toBe(1);
  expect((await voice(B)).sent[0]).toMatchObject({ result: 'sent', stream: 1, clip: 1 });
  for (const m of vparts(hub, c)) expect(m.payload.to).toEqual([C.id]);
  expect((await voice(A)).played).toEqual([]); // A already heard it live
});

test('everything is torn down on leave; after a host change the others keep talking over their own connection', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'rtc');
  await down(B); await hears(A, B); await up(B);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  for (const p of [A, B, C]) expect((await voice(p)).pcs).toBe(2);
  // B leaves the room
  await B.page.click('[data-back]'); await B.page.click('.modal [data-close="ok"]');
  await expect(B.page.locator('.home')).toBeVisible();
  await expect.poll(async () => (await voice(B)).pcs).toBe(0);
  expect(await B.page.evaluate(() => window.__mwVoice.mic())).toBe(null);
  await expect(B.page.locator('.walkie')).toHaveCount(0);
  for (const p of [A, C]) { await expect.poll(async () => (await peers(p)).length, { timeout: 15_000 }).toBe(1); await expect.poll(async () => (await voice(p)).pcs).toBe(1); }
  // the host (A) leaves: C is the new host, alone in the room – no connections left
  await A.page.click('[data-back]'); await A.page.click('.modal [data-close="ok"]');
  await expect(C.page.locator('.toast', { hasText: 'המארח' })).toBeVisible({ timeout: 15_000 });
  for (const p of [A, C]) await expect.poll(async () => (await voice(p)).pcs, { timeout: 15_000 }).toBe(0);
});

test('after a host change the remaining players still hear each other live', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await allModes([A, B, C], 'rtc');
  await A.page.click('[data-back]'); await A.page.click('.modal [data-close="ok"]');
  await expect(B.page.locator('.toast', { hasText: 'המארח' })).toBeVisible({ timeout: 15_000 });
  await allModes([B, C], 'rtc');
  for (const p of [B, C]) expect((await voice(p)).pcs).toBe(1);
  await down(C); await hears(B, C); await up(C);
});

test('a broken connection is renegotiated (network change) and live audio works again', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await allModes([A, B], 'rtc');
  // B's connection to A breaks (e.g. Wi-Fi → cellular); the network-change event reconnects it
  await B.page.evaluate(async () => {
    const { ctx } = await import('/merotz-wiki/src/app.js');
    const { walkieFor } = await import('/merotz-wiki/src/lib/walkie.js');
    const mesh = walkieFor(ctx.room).mesh;
    for (const peer of mesh.peers.values()) { mesh._closePc(peer); peer.state = 'failed'; }
    window.dispatchEvent(new Event('online'));
  });
  await allModes([A, B], 'rtc');
  await down(B); await hears(A, B); await up(B);
  await down(A); await hears(B, A); await up(A);
});

test('in the game and on the round result screen: rings in the players strip / result rows, live audio', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await A.page.click('#settings'); await A.page.click('[data-mode="fewest"]'); await A.page.click('.custom summary');
  await A.page.fill('#cs', 'חומוס'); await A.page.fill('#ct', 'טחינה'); await A.page.click('#next');
  await A.page.click('#start');
  for (const p of [A, B]) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); await waitArticle(p.page, 'חומוס'); }
  await allModes([A, B], 'rtc');
  await expect(B.page.locator('.walkie.in-play .wk-mic')).toBeVisible();
  await down(B);
  await hears(A, B);
  await expect(A.page.locator(`#strip .ps[data-pid="${B.id}"]`)).toHaveClass(/wk-talking/);
  await up(B);
  // B arrives → result screen
  await B.page.locator('#art-body a.wl[data-t="טחינה"]').first().click();
  for (const p of [A, B]) await expect(p.page.locator('.round-res .rr-next')).toBeVisible({ timeout: 20_000 });
  await A.page.click('#pause');
  await expect(A.page.locator('.walkie.in-results .wk-mic')).toBeVisible();
  await down(A);
  await hears(B, A);
  await expect(B.page.locator(`.rr-row[data-pid="${A.id}"]`)).toHaveClass(/wk-talking/);
  await expect(B.page.locator('.wk-speakers .wk-spk')).toHaveCount(1);
  await up(A);
});

test('the 15 s limit ends the transmission while the button is still held', async ({ newPlayer }) => {
  test.setTimeout(90_000);
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await allModes([A, B], 'rtc');
  await down(B);
  await hears(A, B);
  await expect.poll(async () => (await voice(B)).sent.length, { timeout: 20_000 }).toBe(1); // still holding
  const s = (await voice(B)).sent[0];
  expect(s.result).toBe('live');
  expect(s.dur).toBeGreaterThanOrEqual(14_500);
  expect(s.dur).toBeLessThanOrEqual(15_600);
  await expect(B.page.locator('.wk-mic')).not.toHaveClass(/recording/);
  expect(await B.page.evaluate(() => window.__mwVoice.mic())).toEqual({ state: 'live', enabled: false });
  await A.page.waitForTimeout(500);
  expect(await silentFrom(A, B)).toBeLessThan(0.0005);
  await up(B);
});

// ---------- the record-then-send clip (last resort), forced on every device ----------
test('clip mode: a clip is sent, reassembled and played by the other two – not by the sender', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B, C] } = await room(newPlayer, ['אורי', 'בר', 'גיל'], { init: CLIP });
  await hold(B, 1500);
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  const sent = (await sentOk(B))[0];
  expect(sent.dur).toBeGreaterThanOrEqual(1200);
  for (const p of [A, C]) await expect.poll(async () => (await playedFrom(p, B.id)).length, { timeout: 10_000 }).toBe(1);
  expect((await voice(B)).played).toEqual([]);
  const parts = vparts(hub, c);
  expect(parts.length).toBe(sent.parts);
  expect(parts[0].payload).toMatchObject({ clipId: sent.clipId, idx: 0, total: sent.parts });
  expect(parts[0].payload.mime).toMatch(/^audio\/(webm|mp4)/);
});

test('clip mode: a long clip is split into several parts and still plays', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B] } = await room(newPlayer, ['אורי', 'בר'], { init: CLIP });
  await B.page.evaluate(() => { window.__MW_VOICE_CHUNK = 2000; });
  await hold(B, 4000);
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  const s = (await sentOk(B))[0];
  expect(s.parts).toBeGreaterThan(1);
  expect(vparts(hub, c).length).toBe(s.parts);
  for (const m of vparts(hub, c)) expect(m.payload.data.length).toBeLessThanOrEqual(2000);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
});

test('clip mode: a lost part – the incomplete clip is dropped after 5 s, without errors', async ({ newPlayer, hub }) => {
  const { ps: [A, B, C] } = await room(newPlayer, ['אורי', 'בר', 'גיל'], { init: CLIP });
  await B.page.evaluate(() => { window.__MW_VOICE_CHUNK = 2000; });
  hub.dropFilter = ({ payload }) => payload?.type === 'vpart' && payload.idx === 1;
  await hold(B, 3000);
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  for (const p of [A, C]) await expect.poll(async () => (await voice(p)).dropped, { timeout: 12_000 }).toBeGreaterThanOrEqual(1);
  for (const p of [A, C]) expect((await voice(p)).played).toEqual([]);
});

test('clip mode: two clips arriving together play at the same time (mixed)', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer, ['אורי', 'בר', 'גיל'], { init: CLIP });
  await Promise.all([hold(B, 1500), hold(C, 1500)]);
  await expect.poll(async () => (await voice(A)).played.length, { timeout: 15_000 }).toBe(2);
  const [p1, p2] = (await voice(A)).played;
  expect(new Set([p1.from, p2.from])).toEqual(new Set([B.id, C.id]));
  expect(Math.abs(p2.startedAt - p1.startedAt)).toBeLessThan(1500); // no waiting for the first one to end
});

test('clip mode: a press shorter than 0.4 s is not sent; one clip every 2 s', async ({ newPlayer, hub }) => {
  const { c, ps: [A, B] } = await room(newPlayer, ['אורי', 'בר'], { init: CLIP });
  await hold(B, 150);
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0].result).toBe('short');
  await A.page.waitForTimeout(800);
  expect(vparts(hub, c)).toEqual([]);
  await hold(B, 600);
  await hold(B, 600); // immediately again → refused
  await expect(B.page.locator('.wk-status')).toContainText('אחת כל 2 שניות');
  await expect.poll(async () => (await sentOk(B)).length).toBe(1);
  await expect.poll(async () => (await playedFrom(A, B.id)).length, { timeout: 10_000 }).toBe(1);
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
    await expect(page.locator('.modal')).toContainText('כולם שומעים בזמן אמת');
    await page.click('.modal [data-close="ok"]');
    await expect(page.locator('.modal').last()).toContainText('אין גישה למיקרופון', { timeout: 10_000 });
    await expect(page.locator('.wk-mic')).toHaveClass(/unavailable/);
    await page.click('.modal [data-close]');
    await expect(page.locator('.wk-status')).toContainText('המיקרופון חסום');
    expect(errors).toEqual([]);
    await context.close();
  } finally { await browser.close(); }
});

test('microphone already allowed (system level): no explanation, the first press talks live', async ({ newPlayer }) => {
  const c = code();
  const A = await player(newPlayer, 'חדש', { explained: false });
  await A.context.grantPermissions(['microphone']);
  await onboard(A.page, 'חדש');
  await A.page.goto(`./#/room?code=${c}&create=1`);
  await expect(A.page.locator('.lobby .code-big')).toBeVisible({ timeout: 20_000 });
  const B = await player(newPlayer, 'שומע');
  await onboard(B.page, 'שומע', { query: `room=${c}` }); await B.page.click('#join');
  await expect(B.page.locator('.slot.filled')).toHaveCount(2, { timeout: 20_000 });
  A.id = await A.page.evaluate(async () => (await import('/merotz-wiki/src/app.js')).ctx.room.me.id);
  await allModes([A, B], 'rtc');
  await down(A);
  await expect(A.page.locator('.modal')).toHaveCount(0);
  await hears(B, A);
  await up(A);
});

test('network lost while talking: the transmission stops and the button is disabled', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await allModes([A, B], 'rtc');
  await down(B);
  await hears(A, B);
  await B.setOffline(true);
  await B.page.waitForTimeout(500);
  await up(B);
  await expect(B.page.locator('.toast').last()).toContainText('השידור נקטע');
  await expect(B.page.locator('.wk-mic')).toHaveClass(/disabled/);
  await expect(B.page.locator('.wk-status')).toContainText('אין חיבור');
  expect((await voice(B)).sent.at(-1).result).toBe('offline');
  expect(await B.page.evaluate(() => window.__mwVoice.mic().enabled)).toBe(false);
  await B.setOffline(false);
  await expect(B.page.locator('.wk-mic')).not.toHaveClass(/disabled/, { timeout: 30_000 });
});

test('emoji reactions reach everyone and float over the sender', async ({ newPlayer }) => {
  const { ps: [A, B, C] } = await room(newPlayer);
  await A.page.click('.wk-react-toggle');
  await expect(A.page.locator('.wk-react')).toHaveCount(6);
  await expect(A.page.locator('.wk-react')).toHaveText(['😂', '🔥', '😱', '👏', '🤯', '🐢']);
  await A.page.click('.wk-react[data-e="1"]');
  for (const p of [A, B, C]) await expect(p.page.locator(`.reaction-float[data-from="${A.id}"]`)).toHaveText('🔥');
  await expect(B.page.locator('.reaction-float')).toHaveCount(0, { timeout: 4000 });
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

test('in the game: V talks only when not typing (find-in-article field ignores it)', async ({ newPlayer }) => {
  const { ps: [A, B] } = await room(newPlayer, ['אורי', 'בר']);
  await A.page.click('#settings'); await A.page.click('[data-mode="fewest"]'); await A.page.click('.custom summary');
  await A.page.fill('#cs', 'חומוס'); await A.page.fill('#ct', 'שוקולד'); await A.page.click('#next');
  await A.page.click('#start');
  for (const p of [A, B]) { await expect(p.page.locator('.play')).toBeVisible({ timeout: 30_000 }); await waitArticle(p.page, 'חומוס'); }
  await B.page.click('#b-find');
  await expect(B.page.locator('#find-in')).toBeFocused();
  await B.page.keyboard.down('v');
  await B.page.waitForTimeout(900);
  await B.page.keyboard.up('v');
  await expect(B.page.locator('#find-in')).toHaveValue('v');
  expect((await voice(B)).sent).toEqual([]);
  await B.page.click('#find-close');
  await B.page.locator('#art-title').click();
  await allModes([A, B], 'rtc');
  await B.page.keyboard.down('v');
  await expect(B.page.locator('.wk-mic')).toHaveClass(/recording/);
  await hears(A, B);
  await B.page.keyboard.up('v');
  await expect.poll(async () => (await voice(B)).sent.length).toBe(1);
  expect((await voice(B)).sent[0].result).toBe('live');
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
