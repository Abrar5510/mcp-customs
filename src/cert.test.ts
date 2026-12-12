import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueCertificate, loadOrCreateKey, trustedIssuer, trustedKeyId, verifyCertificate, KEY_FILE, type Certificate } from './cert.ts';
import { chain, headHash } from './events.ts';

const keyDir = () => mkdtempSync(join(tmpdir(), 'customs-keys-'));
const events = chain([{ t: 1, kind: 'runner.start' }, { t: 2, kind: 'fetch', host: 'a.example' }, { t: 3, kind: 'runner.end' }]);

function issue(dir = keyDir()): { cert: Certificate; dir: string } {
  const cert = issueCertificate({
    issuedAt: '2026-12-12T08:00:00.000Z',
    reportId: 'r1',
    subject: { label: 'npm:x@1.0.0', kind: 'npm', package: { name: 'x', version: '1.0.0', integrity: 'sha512-abc' } },
    verdict: 'PASS',
    findings: {},
    provider: 'docker',
    evidence: { headHash: headHash(events), eventCount: events.length },
    policySha256: 'p'.repeat(64),
  }, loadOrCreateKey(dir));
  return { cert, dir };
}
const clone = (c: Certificate): Certificate => JSON.parse(JSON.stringify(c));

test('a fresh certificate verifies against its key and its event log', () => {
  const { cert, dir } = issue();
  assert.deepEqual(verifyCertificate(cert, { trustedKeyId: trustedKeyId(dir), events }), { valid: true, problems: [] });
  assert.equal(statSync(join(dir, KEY_FILE)).mode & 0o777, 0o600);
});

test('changing any signed field breaks the signature', () => {
  const { cert } = issue();
  const edits: Array<(c: Certificate) => void> = [
    (c) => { c.payload.verdict = 'BLOCK'; },
    (c) => { c.payload.subject.package!.version = '1.0.1'; },
    (c) => { c.payload.evidence.headHash = '0'.repeat(64); },
    (c) => { c.payload.findings['canary-exfiltrated'] = 0; },
    (c) => { c.signature = Buffer.from('x'.repeat(64)).toString('base64'); },
  ];
  for (const edit of edits) {
    const c = clone(cert);
    edit(c);
    const r = verifyCertificate(c);
    assert.equal(r.valid, false);
    assert.ok(r.problems.includes('signature does not match the certificate contents'), JSON.stringify(r.problems));
  }
});

test('changing any event in the log fails verification', () => {
  const { cert } = issue();
  const tampered = events.map((e) => (e.seq === 1 ? { ...e, data: { host: 'b.example' } } : e));
  assert.ok(verifyCertificate(cert, { events: tampered }).problems.includes('event log chain is broken'));
  assert.ok(verifyCertificate(cert, { events: events.slice(0, 2) }).problems.includes('event count differs from the certificate'));
});

test('a certificate re-signed with someone else\'s key is not trusted', () => {
  const { dir } = issue();
  const { cert: forged } = issue(keyDir());
  const r = verifyCertificate(forged, { trustedKeyId: trustedKeyId(dir) });
  assert.equal(r.valid, false);
  assert.match(r.problems.join(), /not the trusted issuer/);
  const swapped = clone(forged);
  swapped.payload.keyId = trustedKeyId(dir)!;
  assert.ok(verifyCertificate(swapped).problems.includes('public key does not match the key id'));
});

test('the key is created once and reused', () => {
  const dir = keyDir();
  assert.equal(trustedKeyId(dir), undefined);
  assert.equal(loadOrCreateKey(dir).keyId, loadOrCreateKey(dir).keyId);
});

test('without a trusted issuer a certificate is never valid, however good its signature', () => {
  const { cert } = issue();
  const r = verifyCertificate(cert);
  assert.equal(r.valid, false);
  assert.deepEqual(r.problems, ['no trusted issuer key is configured here, so who signed it was not checked']);
});

test('a verify-only deployment trusts the public key id from the environment', () => {
  const empty = keyDir();
  assert.equal(trustedIssuer(empty, {}), undefined);
  assert.equal(trustedIssuer(empty, { CUSTOMS_TRUSTED_KEY_ID: ' abc123 ' }), 'abc123');
  const { dir } = issue();
  assert.equal(trustedIssuer(dir, { CUSTOMS_TRUSTED_KEY_ID: 'other' }), trustedKeyId(dir)); // a local key wins
});
