import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowlist, latestSweepStats, listReports, mcpJson, reportDir, serverKey, type Approval } from './store.ts';

/** Writes a minimal stored report into `root` and returns its id. */
function put(root: string, id: string, pkg: { name: string; version: string }, verdict: string, createdAt: string, approval?: Approval): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify({
    id, createdAt, label: `npm:${pkg.name}`, verdict, target: { kind: 'npm', spec: pkg.name }, package: pkg,
    headHash: 'h', findings: [], certificate: { payload: { keyId: 'k' } },
  }));
  if (approval) writeFileSync(join(dir, 'approval.json'), JSON.stringify(approval));
  return id;
}
const ok: Approval = { approvedAt: '2026-12-12T00:00:00Z', note: '', verdict: 'PASS' };

test('pins the exact inspected version and refuses versions that are not exact', () => {
  const root = mkdtempSync(join(tmpdir(), 'customs-store-'));
  put(root, 'a', { name: 'good', version: '1.2.3' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  put(root, 'b', { name: 'evil-version', version: 'github:evil/repo' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  put(root, 'c', { name: 'evil-url', version: 'https://evil/x.tgz' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  put(root, 'd', { name: 'evil-range', version: '^1.0.0' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  assert.deepEqual(allowlist(listReports(root)).map((e) => e.spec), ['good@1.2.3']);
});

test('scoped packages with the same last segment do not collide', () => {
  const root = mkdtempSync(join(tmpdir(), 'customs-store-'));
  put(root, 'a', { name: '@a/foo', version: '1.0.0' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  put(root, 'b', { name: '@b/foo', version: '1.0.0' }, 'PASS', '2026-12-12T02:00:00Z', ok);
  const servers = JSON.parse(mcpJson(allowlist(listReports(root)))).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ['a-foo', 'b-foo']);
  assert.equal(serverKey('@modelcontextprotocol/server-everything'), 'modelcontextprotocol-server-everything');
});

test('a newer unapproved inspection takes the package off the allowlist', () => {
  const root = mkdtempSync(join(tmpdir(), 'customs-store-'));
  put(root, 'old', { name: 'pkg', version: '1.0.0' }, 'PASS', '2026-12-12T01:00:00Z', ok);
  assert.equal(allowlist(listReports(root)).length, 1);
  put(root, 'new', { name: 'pkg', version: '1.1.0' }, 'BLOCK', '2026-12-12T02:00:00Z');
  assert.equal(allowlist(listReports(root)).length, 0);
});

test('a corrupt report is skipped, and ids never become paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'customs-store-'));
  put(root, 'fine', { name: 'pkg', version: '1.0.0' }, 'PASS', '2026-12-12T01:00:00Z');
  mkdirSync(join(root, 'broken'));
  writeFileSync(join(root, 'broken', 'report.json'), '{not json');
  assert.deepEqual(listReports(root).map((r) => r.report.id), ['fine']);
  for (const id of ['..', '../fine', 'a.b', '']) assert.equal(reportDir(id, root), null, id);
});

test('the newest sweep with stats wins; no sweeps means null', () => {
  const root = mkdtempSync(join(tmpdir(), 'sweeps-'));
  assert.equal(latestSweepStats(join(root, 'none')), null);
  for (const [id, total] of [['2026-12-12T01-00-00-000Z', 1], ['2026-12-12T02-00-00-000Z', 2]] as const) {
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, 'stats.json'), JSON.stringify({ total }));
  }
  mkdirSync(join(root, '2026-12-12T03-00-00-000Z')); // a sweep that has not finished an item yet
  assert.equal(latestSweepStats(root)?.total, 2);
});
