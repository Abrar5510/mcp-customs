import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Report } from './inspect.ts';
import { createJobQueue, JOB_LIMITS } from './jobs.ts';

const report = (id: string) => ({ id, verdict: 'PASS' }) as Report;
const tick = () => new Promise((r) => setImmediate(r));

/** An inspector whose runs finish only when the test says so. */
function controlled() {
  const pending: Array<{ spec: string; done: (r: Report) => void; fail: (e: Error) => void }> = [];
  const fn = (spec: string) => new Promise<Report>((done, fail) => { pending.push({ spec, done, fail }); });
  return { fn, pending };
}

test('runs at most `running` inspections at once, then drains the queue', async () => {
  const { fn, pending } = controlled();
  const q = createJobQueue(fn, { ...JOB_LIMITS, running: 2, queued: 5 });
  const jobs = ['a', 'b', 'c'].map((t) => q.submit(`npm:${t}`)!);
  await tick();
  assert.equal(pending.length, 2);
  assert.deepEqual(q.stats(), { running: 2, queued: 1, kept: 3 });
  pending[0].done(report('r-a'));
  await tick(); await tick();
  assert.equal(pending.length, 3);
  assert.equal(jobs[0].state, 'done');
  assert.equal(jobs[0].reportId, 'r-a');
  assert.equal(jobs[2].state, 'running');
});

test('refuses new work when the queue is full', () => {
  const { fn } = controlled();
  const q = createJobQueue(fn, { ...JOB_LIMITS, running: 1, queued: 1 });
  assert.ok(q.submit('npm:a'));
  assert.ok(q.submit('npm:b'));
  assert.equal(q.submit('npm:c'), null);
});

test('a failed inspection is reported with its message and frees its slot', async () => {
  const { fn, pending } = controlled();
  const q = createJobQueue(fn, { ...JOB_LIMITS, running: 1 });
  const job = q.submit('npm:bad')!;
  const next = q.submit('npm:next')!;
  await tick();
  pending[0].fail(new Error('not a registry package spec'));
  await tick(); await tick();
  assert.equal(job.state, 'failed');
  assert.match(job.error!, /not a registry package spec/);
  assert.equal(next.state, 'running');
});

test('an inspection that never finishes times out', async () => {
  const { fn } = controlled();
  const q = createJobQueue(fn, { ...JOB_LIMITS, timeoutMs: 20 });
  const job = q.submit('npm:slow')!;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(job.state, 'failed');
  assert.match(job.error!, /took longer than/);
});
