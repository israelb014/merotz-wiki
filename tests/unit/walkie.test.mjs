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
