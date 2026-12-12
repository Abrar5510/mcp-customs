import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueCertificate, loadOrCreateKey } from './cert.ts';
import { DATA_DIR } from './inspect.ts';
import type { Report } from './inspect.ts';
import { createApp, listenConfig } from './web.ts';

const app = createApp();
const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

/** A minimal stored report, enough for the report, approve and allowlist endpoints. */
function storeReport(verdict: string, kind: 'npm' | 'file' = 'npm', integrityOk = true): string {
  const id = `zz-test-${verdict.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = join(DATA_DIR, id);
  mkdirSync(dir, { recursive: true });
  made.push(dir);
  const certificate = { payload: { keyId: 'k1' }, signature: '', publicKey: '' };
  const report = {
    id, createdAt: new Date().toISOString(), label: `npm:demo-${id}`, verdict, provider: 'docker', durationMs: 1, findings: [],
    target: kind === 'npm' ? { kind: 'npm', spec: `demo-${id}@1.0.0` } : { kind: 'file', path: '/x.mjs' },
    package: { name: `@acme/demo-${id}`, version: '1.0.0', installScripts: [] }, headHash: 'h', certificate, integrity: { ok: integrityOk, problems: [] },
  };
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
  writeFileSync(join(dir, 'certificate.json'), JSON.stringify(certificate));
  return id;
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

test('the page is served with a strict content security policy', async () => {
  const res = await app.request('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.match(await res.text(), /MCP <span>Customs<\/span>/);
});

test('inspection targets are validated before anything is queued', async () => {
  for (const target of ['', 'git+https://evil/x', 'npm:', 'file:/etc/passwd', 42]) {
    const res = await post('/api/inspections', { target });
    assert.equal(res.status, 400, String(target));
  }
});

test('read-only deployments and admin tokens guard the writing endpoints', async () => {
  assert.equal((await createApp({ readOnly: true }).request('/api/inspections', { method: 'POST', body: '{"target":"fixture:notes-ok"}' })).status, 403);
  const locked = createApp({ adminToken: 'secret' });
  const id = storeReport('PASS');
  assert.equal((await locked.request(`/api/reports/${id}/approve`, { method: 'POST', body: '{}' })).status, 401);
  const ok = await locked.request(`/api/reports/${id}/approve`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer secret' } });
  assert.equal(ok.status, 200);
});

test('approval rules: BLOCK never, REVIEW only with a note', async () => {
  assert.equal((await post(`/api/reports/${storeReport('BLOCK')}/approve`, { note: 'please' })).status, 409);
  const review = storeReport('REVIEW');
  assert.equal((await post(`/api/reports/${review}/approve`, { note: '  ' })).status, 400);
  const res = await post(`/api/reports/${review}/approve`, { note: 'reads env by design; reviewed source' });
  assert.equal(res.status, 200);
  const { approval } = await (await app.request(`/api/reports/${review}`)).json() as { approval: { note: string } };
  assert.equal(approval.note, 'reads env by design; reviewed source');
});

test('approved npm servers are exported to .mcp.json pinned to the inspected version; fixtures are not', async () => {
  const npmId = storeReport('PASS');
  const fileId = storeReport('PASS', 'file');
  await post(`/api/reports/${npmId}/approve`, {});
  await post(`/api/reports/${fileId}/approve`, {});
  const mcp = await (await app.request('/api/allowlist/mcp.json')).json() as { mcpServers: Record<string, { command: string; args: string[] }> };
  const entry = mcp.mcpServers[`acme-demo-${npmId}`];
  assert.deepEqual(entry, { command: 'npx', args: ['-y', `@acme/demo-${npmId}@1.0.0`] });
  assert.ok(!Object.values(mcp.mcpServers).some((s) => s.args[1].includes(fileId)));
});

test('report ids cannot walk out of the data folder', async () => {
  for (const id of ['..', '..%2F..%2Fpackage', 'a.b', '%2E%2E']) {
    assert.equal((await app.request(`/api/reports/${id}`)).status, 404, id);
  }
});

test('verify accepts a real certificate and rejects a tampered one', async () => {
  const key = loadOrCreateKey(mkdtempSync(join(tmpdir(), 'customs-keys-')));
  const cert = issueCertificate({
    issuedAt: 'now', reportId: 'r', subject: { label: 'npm:x', kind: 'npm' }, verdict: 'PASS', findings: {}, provider: 'docker',
    evidence: { headHash: 'h', eventCount: 1 }, policySha256: 'p',
  }, key);
  const good = await (await post('/api/verify', { certificate: cert })).json() as { problems: string[] };
  assert.ok(!good.problems.includes('signature does not match the certificate contents'));
  const bad = await (await post('/api/verify', { certificate: { ...cert, payload: { ...cert.payload, verdict: 'BLOCK' } } })).json() as { valid: boolean; problems: string[] };
  assert.equal(bad.valid, false);
  assert.ok(bad.problems.includes('signature does not match the certificate contents'));
  assert.equal((await post('/api/verify', { certificate: 'nope' })).status, 400);
});

test('read-only blocks approvals too, while verify and reads stay open', async () => {
  const ro = createApp({ readOnly: true });
  const id = storeReport('PASS');
  assert.equal((await ro.request(`/api/reports/${id}/approve`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await ro.request(`/api/reports/${id}`)).status, 200);
  assert.equal((await ro.request('/api/verify', { method: 'POST', body: '{"certificate":"x"}' })).status, 400);
});

test('a report whose evidence is not intact cannot be approved', async () => {
  assert.equal((await post(`/api/reports/${storeReport('PASS', 'npm', false)}/approve`, {})).status, 409);
});

test('only the verify endpoint takes large bodies', async () => {
  const big = JSON.stringify({ target: 'x'.repeat(20_000) });
  assert.equal((await app.request('/api/inspections', { method: 'POST', body: big, headers: { 'content-type': 'application/json' } })).status, 413);
});

test('the live stream replays earlier steps to a late viewer and ends with the result', async () => {
  const live = createApp({ inspectSpec: async (spec, onStep) => {
    onStep?.({ t: 1, step: 'runner', detail: `ran ${spec}` });
    return { id: 'r-live', verdict: 'PASS' } as Report;
  } });
  const { id } = await (await live.request('/api/inspections', { method: 'POST', body: '{"target":"npm:foo"}' })).json() as { id: string };
  await new Promise((r) => setTimeout(r, 20)); // finished before anyone watches
  const text = await (await live.request(`/api/inspections/${id}/stream`)).text();
  assert.match(text, /event: step\ndata: .*"started"/);
  assert.match(text, /event: step\ndata: .*ran npm:foo/);
  assert.match(text, /event: end\ndata: .*"reportId":"r-live"/);
  assert.equal(text.match(/event: end/g)?.length, 1);
});

test('the server listens on loopback unless writes are off or need a token', () => {
  assert.equal(listenConfig({}).hostname, '127.0.0.1');
  assert.equal(listenConfig({ CUSTOMS_READONLY: '1' }).hostname, '0.0.0.0');
  assert.equal(listenConfig({ CUSTOMS_ADMIN_TOKEN: 't' }).hostname, '0.0.0.0');
});
