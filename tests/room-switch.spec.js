// Switching from one room to another on a slow network (B19 – found by the monkey run in CI, seed 25):
// the lobby used to wait for the previous room to disconnect before drawing anything → blank screen for up to ~20s.
// Now: "connecting…" right away, at most 2s waiting for the old room, which keeps closing in the background.
import { test, expect } from './fixtures.js';
import { onboard } from './helpers.js';

test.describe.configure({ mode: 'parallel' });
const code = () => String(1000 + Math.floor(Math.random() * 9000));
const SLOW_MS = 8000; // each leave step of the old room (untrack, phx_leave) hangs 8s – over 2 × 8s without the cap

async function enterRoom(page, c) {
  await page.evaluate((c) => { location.hash = `#/room?code=${c}&create=1`; }, c);
}
/** Count moments where #app is empty (checked on every DOM change and every animation frame). */
async function watchBlank(page) {
  await page.evaluate(() => {
    window.__blank = 0;
    const check = () => { const a = document.getElementById('app'); if (!a || a.innerHTML.length === 0) window.__blank++; };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true });
    const loop = () => { check(); window.__blankRaf = requestAnimationFrame(loop); };
    loop();
  });
}
function slowLeave(hub, c) {
  hub.delayFilter = ({ topic, event, payload }) =>
    topic === `realtime:room-${c}` && (event === 'phx_leave' || (event === 'presence' && payload?.event === 'untrack')) ? SLOW_MS : 0;
}

test('slow network, room → room: "connecting" shows at once, never a blank screen, new lobby within ~2s', async ({ page, hub }) => {
  const A = code(); let B = code(); while (B === A) B = code();
  await onboard(page, 'דנה');
  await enterRoom(page, A);
  await expect(page.locator('.lobby .code-big')).toHaveText(A, { timeout: 20_000 });
  await expect.poll(() => hub.presence(`room-${A}`).length).toBe(1);

  slowLeave(hub, A);
  await watchBlank(page);
  const t0 = Date.now();
  await enterRoom(page, B);
  await expect(page.locator('#app')).toContainText(`מתחבר לחדר ${B}`, { timeout: 1000 });
  await expect(page.locator('.lobby .code-big')).toHaveText(B, { timeout: 8000 });
  const took = Date.now() - t0;
  expect(took, 'did not wait for the slow disconnect beyond the 2s cap').toBeLessThan(SLOW_MS - 2000);
  expect(await page.evaluate(() => window.__blank), 'blank #app moments').toBe(0);

  // the new room works, and the old one finishes leaving in the background
  await expect.poll(() => hub.presence(`room-${B}`).map((m) => m.name)).toEqual(['דנה']);
  await expect(page.locator('.lobby .slot.filled')).toHaveCount(1);
  await expect.poll(() => hub.presence(`room-${A}`).length, { timeout: 2 * SLOW_MS + 5000 }).toBe(0);
  await expect(page.locator('.lobby .code-big')).toHaveText(B); // the late close of A does not disturb B
  await expect(page.locator('.wk-mic')).toBeVisible();
});

test('slow network, room → room → another room quickly: lands in the last one only', async ({ page, hub }) => {
  const A = code(); let B = code(); while (B === A) B = code(); let C = code(); while (C === A || C === B) C = code();
  await onboard(page, 'דנה');
  await enterRoom(page, A);
  await expect(page.locator('.lobby .code-big')).toHaveText(A, { timeout: 20_000 });
  slowLeave(hub, A);
  await watchBlank(page);
  await enterRoom(page, B);
  await expect(page.locator('#app')).toContainText(`מתחבר לחדר ${B}`, { timeout: 1000 });
  await enterRoom(page, C); // while A is still closing
  await expect(page.locator('.lobby .code-big')).toHaveText(C, { timeout: 8000 });
  expect(await page.evaluate(() => window.__blank), 'blank #app moments').toBe(0);
  await expect.poll(() => hub.presence(`room-${C}`).length).toBe(1);
  await page.waitForTimeout(2500);
  expect(hub.presence(`room-${B}`), 'never joined the skipped room').toEqual([]);
  await expect(page.locator('.lobby .code-big')).toHaveText(C);
});
