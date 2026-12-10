// Unit tests: voice clip splitting / reassembly and rate limits (src/lib/walkie-core.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitClip, Reassembler, RateLimiter, VOICE, REACTIONS, pickMime } from '../../src/lib/walkie-core.js';

const b64 = (n) => 'A'.repeat(n);

test('limits from the spec', () => {
  assert.equal(VOICE.MIN_MS, 400); assert.equal(VOICE.MAX_MS, 15000); assert.equal(VOICE.CHUNK, 32 * 1024);
  assert.equal(VOICE.ASSEMBLY_MS, 5000); assert.equal(VOICE.CLIP_GAP_MS, 2000); assert.equal(VOICE.REACT_GAP_MS, 1000); assert.equal(VOICE.BITRATE, 24000);
  assert.deepEqual(REACTIONS, ['😂', '🔥', '😱', '👏', '🤯', '🐢']);
});

test('splitClip: parts of at most 32KB with id, index and total', () => {
  const data = b64(70_000);
  const parts = splitClip(data, { clipId: 'c1', mime: 'audio/webm;codecs=opus' });
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.data.length <= 32 * 1024 && p.clipId === 'c1' && p.total === 3 && p.mime.startsWith('audio/webm')));
  assert.deepEqual(parts.map((p) => p.idx), [0, 1, 2]);
  assert.equal(parts.map((p) => p.data).join(''), data);
  assert.equal(splitClip('', { clipId: 'e', mime: 'x' }).length, 1);
});

test('Reassembler: any arrival order, per sender', () => {
  const r = new Reassembler();
  const data = 'abcdefghij'.repeat(10);
  const parts = splitClip(data, { clipId: 'x', mime: 'audio/mp4', max: 30 });
  assert.equal(r.add('B', parts[2], 0), null);
  assert.equal(r.add('C', parts[0], 0), null); // another sender's clip with the same id is separate
  assert.equal(r.add('B', parts[0], 1), null);
  assert.equal(r.add('B', parts[3], 2), null);
  const out = r.add('B', parts[1], 3);
  assert.equal(out.data, data); assert.equal(out.mime, 'audio/mp4'); assert.equal(out.from, 'B');
  assert.equal(r.pending.size, 1); // C still waiting
});

test('Reassembler: incomplete clip dropped after 5 s; duplicates and garbage ignored', () => {
  const r = new Reassembler();
  const parts = splitClip(b64(100), { clipId: 'y', mime: 'm', max: 40 });
  r.add('B', parts[0], 0);
  r.add('B', parts[0], 10); // duplicate
  r.prune(4999); assert.equal(r.pending.size, 1);
  r.prune(5001); assert.equal(r.pending.size, 0); assert.equal(r.dropped, 1);
  assert.equal(r.add('B', parts[1], 5002), null); // late part of a dropped clip is ignored
  assert.equal(r.pending.size, 0);
  assert.equal(r.add('B', parts[2], 5003), null);
  for (const bad of [null, {}, { clipId: 'z', idx: 5, total: 2, data: 'a' }, { clipId: 'z', idx: 0, total: 0, data: 'a' }, { clipId: 'z', idx: 0, total: 999, data: 'a' }, { clipId: 1, idx: 0, total: 1, data: 'a' }]) assert.equal(r.add('B', bad, 6000), null);
});

test('Reassembler: oversized clips are rejected', () => {
  const r = new Reassembler({ maxChars: 100 });
  const parts = splitClip(b64(300), { clipId: 'big', mime: 'm', max: 60 });
  let out = null;
  for (const p of parts) out = r.add('B', p, 0) || out;
  assert.equal(out, null);
  assert.equal(r.pending.size, 0);
});

test('RateLimiter: one clip / 2 s and one reaction / s per player', () => {
  const clips = new RateLimiter(2000);
  assert.equal(clips.allow('B', 0), true);
  assert.equal(clips.allow('B', 1999), false);
  assert.equal(clips.allow('C', 1999), true);
  assert.equal(clips.allow('B', 2000), true);
  const reacts = new RateLimiter(1000);
  assert.equal(reacts.allow('A', 0), true);
  assert.equal(reacts.allow('A', 500), false);
  assert.equal(reacts.allow('A', 1000), true);
});

test('pickMime: opus webm preferred, mp4 fallback, null without MediaRecorder', () => {
  assert.equal(pickMime({ isTypeSupported: () => true }), 'audio/webm;codecs=opus');
  assert.equal(pickMime({ isTypeSupported: (m) => m === 'audio/mp4' }), 'audio/mp4');
  assert.equal(pickMime(undefined), null);
});

// ---------------- live push-to-talk: signaling, mode fallback, chunk ordering, pacing ----------------
import { LIVE, shouldOffer, validSignal, peerMode, pressTarget, StreamSequencer, TokenBucket, chunkString } from '../../src/lib/walkie-core.js';

test('live constants: public STUN only, 6 s WebRTC timeout, 250 ms slices, broadcast budget', () => {
  assert.deepEqual(LIVE.STUN, ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']);
  assert.ok(LIVE.STUN.every((u) => u.startsWith('stun:'))); // no TURN
  assert.equal(LIVE.CONNECT_MS, 6000); assert.equal(LIVE.SLICE_MS, 250);
  assert.ok(LIVE.SEND_RATE <= 10 && LIVE.STREAM_PART <= 8000);
});

test('signaling: exactly one side offers; only well-formed messages addressed to me are accepted', () => {
  assert.equal(shouldOffer('a1', 'b2'), true);
  assert.equal(shouldOffer('b2', 'a1'), false);
  for (const [x, y] of [['k-1', 'k-2'], ['zz', 'aa'], ['5', '10']]) assert.notEqual(shouldOffer(x, y), shouldOffer(y, x));
  const base = { from: 'B', to: 'A', cid: 'c1' };
  assert.equal(validSignal({ ...base, kind: 'offer', sdp: 'v=0' }, 'A'), true);
  assert.equal(validSignal({ ...base, kind: 'answer', sdp: 'v=0' }, 'A'), true);
  assert.equal(validSignal({ ...base, kind: 'ice', cands: [{ candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' }] }, 'A'), true);
  assert.equal(validSignal({ ...base, kind: 'reset' }, 'A'), true);
  assert.equal(validSignal({ ...base, kind: 'offer', sdp: 'v=0' }, 'C'), false);          // not for me
  assert.equal(validSignal({ ...base, from: 'A', kind: 'reset' }, 'A'), false);           // from myself
  assert.equal(validSignal({ ...base, kind: 'bye' }, 'A'), false);                        // unknown kind
  assert.equal(validSignal({ ...base, kind: 'offer' }, 'A'), false);                      // no SDP
  assert.equal(validSignal({ ...base, kind: 'offer', sdp: 'x'.repeat(LIVE.MAX_SDP + 1) }, 'A'), false);
  assert.equal(validSignal({ ...base, kind: 'ice', cands: [] }, 'A'), false);
  assert.equal(validSignal({ ...base, kind: 'ice', cands: Array(LIVE.MAX_CANDS + 1).fill({ candidate: 'c' }) }, 'A'), false);
  assert.equal(validSignal({ ...base, kind: 'ice', cands: [{ candidate: 5 }] }, 'A'), false);
  assert.equal(validSignal({ ...base, cid: '', kind: 'reset' }, 'A'), false);
  assert.equal(validSignal(null, 'A'), false);
});

test('mode fallback: WebRTC → (6 s) → stream → clip', () => {
  const t0 = 1000;
  const m = (o) => peerMode({ since: t0, canStream: true, canClip: true, peerMse: true, ...o });
  assert.equal(m({ rtc: 'connected', now: t0 + 10 }), 'rtc');
  assert.equal(m({ rtc: 'connecting', now: t0 + 5999 }), 'connecting');
  assert.equal(m({ rtc: 'connecting', now: t0 + 6000 }), 'stream');          // not connected within 6 s
  assert.equal(m({ rtc: 'failed', now: t0 + 10 }), 'stream');
  assert.equal(m({ rtc: 'none', now: t0 }), 'stream');                       // no WebRTC on this device
  assert.equal(m({ rtc: 'failed', now: t0, peerMse: false }), 'clip');       // peer cannot play streams
  assert.equal(m({ rtc: 'failed', now: t0, peerMse: null }), 'clip');        // unknown peer (older app)
  assert.equal(m({ rtc: 'failed', now: t0, canStream: false }), 'clip');     // this device cannot stream (no webm)
  assert.equal(m({ rtc: 'failed', now: t0, canStream: false, canClip: false }), 'none');
  assert.equal(m({ rtc: 'connected', now: t0, force: 'clip' }), 'clip');
  assert.equal(m({ rtc: 'connected', now: t0, force: 'stream' }), 'stream');
  // what a press sends meanwhile: connecting peers are streamed to, so nothing is lost
  assert.equal(pressTarget('rtc'), 'rtc');
  assert.equal(pressTarget('connecting', { peerMse: true }), 'stream');
  assert.equal(pressTarget('connecting', { peerMse: null }), 'clip');
  assert.equal(pressTarget('stream'), 'stream');
  assert.equal(pressTarget('clip'), 'clip');
  assert.equal(pressTarget('none'), 'none');
});

test('chunk ordering: out-of-order chunks come out in order, duplicates ignored, end after the last chunk', () => {
  const s = new StreamSequencer({ gapMs: 500 });
  const c = (seq, extra = {}) => ({ sid: 's1', seq, data: `d${seq}`, ...extra });
  assert.deepEqual(s.push('B', c(1), 0), []);
  assert.deepEqual(s.push('B', c(2), 0), []);
  const ev = s.push('B', c(0, { mime: 'audio/webm;codecs=opus' }), 10);
  assert.deepEqual(ev.map((e) => e.kind), ['start', 'data', 'data', 'data']);
  assert.equal(ev[0].mime, 'audio/webm;codecs=opus');
  assert.deepEqual(ev.filter((e) => e.kind === 'data').map((e) => e.data), ['d0', 'd1', 'd2']);
  assert.deepEqual(s.push('B', c(1), 20), []); // duplicate / stale
  assert.deepEqual(s.push('B', { sid: 's1', seq: 4, end: true }, 30), []);
  const ev2 = s.push('B', c(3), 40);
  assert.deepEqual(ev2.map((e) => e.kind), ['data', 'end']);
  assert.deepEqual(s.push('B', c(5), 50), []); // the stream is over
});

test('chunk ordering: a lost middle chunk is skipped after the gap; a lost header drops the stream; senders are separate', () => {
  const s = new StreamSequencer({ gapMs: 500 });
  s.push('B', { sid: 's', seq: 0, data: 'h', mime: 'm' }, 0);
  assert.deepEqual(s.push('B', { sid: 's', seq: 2, data: 'x' }, 100), []); // 1 is missing
  assert.deepEqual(s.tick(300), []);
  const skip = s.tick(700);
  assert.deepEqual(skip.map((e) => [e.kind, e.seq]), [['data', 2]]);
  // header never arrives → dropped, nothing played
  assert.deepEqual(s.push('C', { sid: 'q', seq: 1, data: 'y' }, 0), []);
  const t = s.tick(800);
  assert.ok(t.some((e) => e.from === 'C' && e.kind === 'drop'));
  assert.ok(!t.some((e) => e.from === 'C' && e.kind === 'data'));
  // a new stream from the same sender ends the previous one
  const n = s.push('B', { sid: 's2', seq: 0, data: 'h2', mime: 'm' }, 900);
  assert.deepEqual(n.map((e) => [e.sid, e.kind]), [['s', 'end'], ['s2', 'start'], ['s2', 'data']]);
  // malformed messages are ignored
  for (const bad of [null, { sid: 's3' }, { sid: 's3', seq: -1, data: 'a' }, { sid: 's3', seq: 1.5, data: 'a' }, { sid: 's3', seq: 0 }, { sid: '', seq: 0, data: 'a' }]) assert.deepEqual(s.push('D', bad, 0), []);
});

test('chunk ordering: too many buffered chunks (a stuck stream) end it', () => {
  const s = new StreamSequencer({ gapMs: 10_000, maxBuffered: 5 });
  s.push('B', { sid: 's', seq: 0, data: 'h' }, 0);
  let ev = [];
  for (let i = 2; i < 9; i++) ev = ev.concat(s.push('B', { sid: 's', seq: i, data: 'x' }, 0));
  assert.ok(ev.some((e) => e.kind === 'end'));
});

test('pacing: token bucket keeps the broadcast rate; chunkString splits without losing data', () => {
  const b = new TokenBucket(10, 3);
  assert.equal([b.take(0), b.take(0), b.take(0), b.take(0)].filter(Boolean).length, 3);
  assert.ok(b.wait(0) > 0 && b.wait(0) <= 100);
  assert.equal(b.take(100), true);   // refilled one token after 100 ms
  assert.equal(b.take(100), false);
  let sent = 0;
  for (let t = 0; t <= 2000; t += 10) if (b.take(t)) sent++;
  assert.ok(sent <= 21 + 3, `sent ${sent}`);
  const s = 'abcdefghij'.repeat(50);
  const parts = chunkString(s, 64);
  assert.ok(parts.every((p) => p.length <= 64));
  assert.equal(parts.join(''), s);
  assert.deepEqual(chunkString('', 10), ['']);
});
