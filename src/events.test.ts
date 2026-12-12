import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chain, verifyChain, headHash, canonicalJson, GENESIS } from './events.ts';

const raw = [
  { t: 3, kind: 'fetch', host: 'b.example' },
  { t: 1, kind: 'probe.ready' },
  { t: 2, kind: 'env.read', key: 'AWS_SECRET_ACCESS_KEY' },
];

test('chain keeps arrival order, whatever the timestamps say, and verifies when intact', () => {
  const ev = chain(raw);
  assert.deepEqual(ev.map((e) => e.kind), ['fetch', 'probe.ready', 'env.read']);
  assert.deepEqual(ev.map((e) => e.t), [3, 1, 2]);
  assert.equal(ev[0].prev, GENESIS);
  assert.equal(ev[1].prev, ev[0].hash);
  assert.equal(headHash(ev), ev[2].hash);
  assert.ok(verifyChain(ev));
});

test('verifyChain fails when an event is edited, removed or reordered', () => {
  const ev = chain(raw);
  const edited = ev.map((e) => (e.seq === 1 ? { ...e, data: { key: 'HOME' } } : e));
  assert.equal(verifyChain(edited), false);
  assert.equal(verifyChain([ev[0], ev[2]]), false);
  assert.equal(verifyChain([ev[1], ev[0], ev[2]]), false);
});

test('canonicalJson ignores key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
});
