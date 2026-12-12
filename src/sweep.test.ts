import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Report } from './inspect.ts';
import { aggregate, failureReason, runSweep, sweepCandidates, type SweepItem } from './sweep.ts';
import type { Candidate } from './wellknown.ts';

const report = (verdict: Report['verdict'], rules: string[] = [], extra: Partial<Report> = {}) =>
  ({ verdict, provider: 'docker', durationMs: 1000, findings: rules.map((rule) => ({ rule, verdict })), ...extra }) as unknown as Report;

test('runs at most `concurrency` inspections at once and reports every one', async () => {
  let live = 0, peak = 0;
  const seen: string[] = [];
  const items = await runSweep(['a', 'b', 'c', 'd', 'e'], {
    concurrency: 2, timeoutMs: 5_000,
    inspectOne: async () => { peak = Math.max(peak, ++live); await new Promise((r) => setTimeout(r, 5)); live--; return report('PASS'); },
    onItem: (i) => seen.push(i.spec),
  });
  assert.equal(peak, 2);
  assert.equal(items.length, 5);
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c', 'd', 'e']);
});

test('a failed or hung inspection counts as INCONCLUSIVE with a reason, and the sweep goes on', async () => {
  const items = await runSweep(['bad', 'slow', 'ok'], {
    concurrency: 3, timeoutMs: 20,
    inspectOne: async (spec) => {
      if (spec === 'bad') throw new Error('npm install x failed in sandbox (exit 1): ETARGET');
      if (spec === 'slow') return new Promise<Report>(() => {});
      return report('REVIEW', ['undeclared-egress']);
    },
  });
  const by = Object.fromEntries(items.map((i) => [i.spec, i]));
  assert.deepEqual([by.bad.verdict, by.bad.reason], ['INCONCLUSIVE', 'install-failed']);
  assert.deepEqual([by.slow.verdict, by.slow.reason], ['INCONCLUSIVE', 'timed-out']);
  assert.deepEqual([by.ok.verdict, by.ok.rules], ['REVIEW', ['undeclared-egress']]);
});

test('an INCONCLUSIVE report takes its reason from the rule that made it so', async () => {
  const [item] = await runSweep(['x'], { concurrency: 1, timeoutMs: 1000, inspectOne: async () => report('INCONCLUSIVE', ['launch-failed']) });
  assert.equal(item.reason, 'launch-failed');
});

test('failure messages map to short categories', () => {
  assert.equal(failureReason('npm install foo failed in sandbox (exit 1)'), 'install-failed');
  assert.equal(failureReason('npm install foo failed in sandbox (exit 1): npm error code E404'), 'not-on-npm');
  assert.equal(failureReason('npm install foo failed in sandbox (exit 1): npm error code ENOVERSIONS'), 'not-on-npm');
  assert.equal(failureReason('runner failed in sandbox (exit 2)'), 'runner-failed');
  assert.equal(failureReason('inspection took longer than 8 minutes'), 'timed-out');
  assert.equal(failureReason('foo is not distributed as an npm package'), 'not-inspectable');
  assert.equal(failureReason('something else'), 'error');
});

test('aggregates hold counts and medians only, never server names', () => {
  const items: SweepItem[] = [
    { spec: 'wellknown:secret-a', verdict: 'BLOCK', rules: ['canary-exfiltrated', 'undeclared-egress'], durationMs: 3000, provider: 'docker' },
    { spec: 'wellknown:secret-b', verdict: 'REVIEW', rules: ['undeclared-egress'], durationMs: 1000, provider: 'docker' },
    { spec: 'wellknown:secret-c', verdict: 'INCONCLUSIVE', reason: 'install-failed', rules: [], durationMs: 2000 },
  ];
  const s = aggregate(items, { source: 'wellknown', startedAt: 't0' });
  assert.equal(s.total, 3);
  assert.deepEqual(s.verdicts, { PASS: 0, REVIEW: 1, BLOCK: 1, INCONCLUSIVE: 1 });
  assert.deepEqual(s.rules, { 'undeclared-egress': 2, 'canary-exfiltrated': 1 });
  assert.deepEqual(s.inconclusiveReasons, { 'install-failed': 1 });
  assert.equal(s.medianDurationMs, 2000);
  assert.equal(s.medianCostMicroUsd, null);
  assert.deepEqual(s.providers, { docker: 2 });
  assert.doesNotMatch(JSON.stringify(s), /secret-/);
});

const wk = (handle: string, npm: string): Candidate => ({ source: 'wellknown', name: handle, handle, npm });

test('candidates come from the Wellknown feed, one per package, as wellknown: specs', async () => {
  const pages = [
    { candidates: [wk('a', '@x/a'), wk('a2', '@x/a@1.0.0'), wk('b', 'b')], nextCursor: 'p2' },
    { candidates: [wk('c', 'c'), wk('d', 'd')] },
  ];
  const r = await sweepCandidates(3, { feed: async (o) => pages[o.cursor ? 1 : 0], npmSearch: async () => [] });
  assert.deepEqual(r, { source: 'wellknown', specs: ['wellknown:a', 'wellknown:b', 'wellknown:c'] });
});

test('falls back to npm search when Wellknown is down', async () => {
  const r = await sweepCandidates(2, {
    feed: async () => { throw new Error('timed out'); },
    npmSearch: async () => [{ source: 'npm', name: 'p', npm: 'p@1.0.0' }, { source: 'npm', name: 'q', npm: 'q@2.0.0' }, { source: 'npm', name: 'r', npm: 'r@1.0.0' }],
  });
  assert.equal(r.source, 'npm (Wellknown unavailable: timed out)');
  assert.deepEqual(r.specs, ['npm:p@1.0.0', 'npm:q@2.0.0']);
});
