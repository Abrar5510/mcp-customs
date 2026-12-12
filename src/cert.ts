// Signed inspection certificates: ed25519 over the canonical JSON of what was inspected and what was seen.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, headHash, sha256, verifyChain, type ChainedEvent } from './events.ts';
import type { Verdict } from './policy.ts';

export const KEY_FILE = 'customs-ed25519.pem';
const KEY_ID_LENGTH = 16;

export type CertificatePayload = {
  v: 1;
  issuer: 'mcp-customs';
  keyId: string;
  issuedAt: string;
  reportId: string;
  subject: {
    label: string;
    kind: 'npm' | 'file';
    package?: { name: string; version: string; integrity?: string };
    /** SHA-256 of the file inspected, for file targets. */
    fileSha256?: string;
  };
  verdict: Verdict;
  /** Finding count per policy rule. */
  findings: Record<string, number>;
  provider: string;
  evidence: { headHash: string; eventCount: number };
  policySha256: string;
};

export type Certificate = { payload: CertificatePayload; signature: string; publicKey: string };

export type SigningKey = { privateKey: KeyObject; publicKey: KeyObject; keyId: string };

const publicDer = (k: KeyObject) => k.export({ type: 'spki', format: 'der' });
export const keyIdOf = (k: KeyObject) => sha256(publicDer(k).toString('hex')).slice(0, KEY_ID_LENGTH);

/** The issuer key from `dir`, generated (private key mode 0600) the first time. */
export function loadOrCreateKey(dir: string): SigningKey {
  const path = join(dir, KEY_FILE);
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const privateKey = createPrivateKey(readFileSync(path));
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey, keyId: keyIdOf(publicKey) };
}

/** The issuer's key id if a key exists in `dir`, without creating one. */
export function trustedKeyId(dir: string): string | undefined {
  const path = join(dir, KEY_FILE);
  return existsSync(path) ? keyIdOf(createPublicKey(createPrivateKey(readFileSync(path)))) : undefined;
}

/**
 * The key id certificates must be signed by: this installation's own key, or for a deployment that
 * only verifies (no private key on the server), the public id in CUSTOMS_TRUSTED_KEY_ID.
 */
export function trustedIssuer(keysDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return trustedKeyId(keysDir) ?? (env.CUSTOMS_TRUSTED_KEY_ID?.trim() || undefined);
}

export function issueCertificate(payload: Omit<CertificatePayload, 'v' | 'issuer' | 'keyId'>, key: SigningKey): Certificate {
  const full: CertificatePayload = { v: 1, issuer: 'mcp-customs', keyId: key.keyId, ...payload };
  return {
    payload: full,
    signature: sign(null, Buffer.from(canonicalJson(full)), key.privateKey).toString('base64'),
    publicKey: publicDer(key.publicKey).toString('base64'),
  };
}

export type VerifyResult = { valid: boolean; problems: string[] };

/**
 * Checks the signature, that the embedded key matches the key id, that the key is the trusted issuer
 * (no trusted id means not valid), and, when the event log is given, that it is the one the certificate names.
 */
export function verifyCertificate(cert: Certificate, opts: { trustedKeyId?: string; events?: ChainedEvent[] } = {}): VerifyResult {
  const problems: string[] = [];
  let key: KeyObject | undefined;
  try {
    key = createPublicKey({ key: Buffer.from(cert.publicKey, 'base64'), format: 'der', type: 'spki' });
  } catch {
    problems.push('public key is not a valid ed25519 key');
  }
  if (key) {
    if (keyIdOf(key) !== cert.payload?.keyId) problems.push('public key does not match the key id');
    let ok = false;
    try { ok = verify(null, Buffer.from(canonicalJson(cert.payload)), key, Buffer.from(cert.signature, 'base64')); } catch { /* malformed */ }
    if (!ok) problems.push('signature does not match the certificate contents');
  }
  if (!opts.trustedKeyId) problems.push('no trusted issuer key is configured here, so who signed it was not checked');
  else if (cert.payload?.keyId !== opts.trustedKeyId) problems.push(`signed by key ${cert.payload?.keyId}, not the trusted issuer ${opts.trustedKeyId}`);
  if (opts.events) {
    if (!verifyChain(opts.events)) problems.push('event log chain is broken');
    if (headHash(opts.events) !== cert.payload?.evidence?.headHash) problems.push('event log head hash differs from the certificate');
    if (opts.events.length !== cert.payload?.evidence?.eventCount) problems.push('event count differs from the certificate');
  }
  return { valid: problems.length === 0, problems };
}
