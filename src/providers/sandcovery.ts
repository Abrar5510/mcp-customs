import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import type { CreateOptions, ExecResult, Sandbox } from './sandbox.ts';

export const SANDCOVERY_API = 'https://www.sandcovery.com/api/v1';
const POLL_MS = 1000;
const CREATE_WAIT_MS = 120_000;
const DEFAULT_IMAGE = 'node:24-slim';

/** One provider Sandcovery tried for this sandbox; failures here are the fallback story. */
export type CreateAttempt = { provider?: string; slug?: string; duration_ms?: number; failure?: { reason: string; message: string } | null };
type SandboxRecord = {
  id: string;
  status: 'creating' | 'running' | 'paused' | 'destroying' | 'destroyed' | 'failed';
  provider: string | null;
  slug: string | null;
  attempts?: CreateAttempt[];
  cost?: { estimated_micro_usd: number; hourly_micro_usd: number };
  end_reason?: unknown;
};

export type SandcoveryOptions = CreateOptions & {
  apiKey: string;
  slugs: string[];
  image?: string;
  fetch?: typeof fetch;
  pollMs?: number;
};

export type SandcoverySandbox = Sandbox & { attempts: CreateAttempt[]; slug: string | null; costMicroUsd: () => Promise<number | undefined> };

/** Creates a sandbox through Sandcovery's router (its own fallback runs across `slugs`) and waits until it runs. */
export async function createSandcoverySandbox(opts: SandcoveryOptions): Promise<SandcoverySandbox> {
  const call = api(opts.apiKey, opts.fetch ?? fetch);
  let rec = await call<SandboxRecord>('POST', '/sandboxes', {
    json: { slugs: opts.slugs, ttl_seconds: opts.ttlSeconds, image: opts.image ?? DEFAULT_IMAGE },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  const deadline = Date.now() + CREATE_WAIT_MS;
  while (rec.status === 'creating') {
    if (Date.now() > deadline) throw new Error(`Sandcovery sandbox ${rec.id} still creating after ${CREATE_WAIT_MS / 1000}s`);
    await new Promise((r) => setTimeout(r, opts.pollMs ?? POLL_MS));
    rec = await call<SandboxRecord>('GET', `/sandboxes/${rec.id}`);
  }
  if (rec.status !== 'running') {
    const reasons = (rec.attempts ?? []).map((a) => `${a.provider ?? a.slug}: ${a.failure?.reason ?? 'ok'}`).join('; ');
    throw new Error(`Sandcovery sandbox ${rec.id} is ${rec.status}${reasons ? ` (${reasons})` : ''}`);
  }

  const id = rec.id;
  return {
    id,
    provider: `sandcovery/${rec.provider ?? 'unknown'}`,
    slug: rec.slug,
    attempts: rec.attempts ?? [],
    async upload(localPath, remotePath) {
      if (statSync(localPath).isDirectory()) throw new Error('Sandcovery upload takes files, not directories');
      await call('PUT', `/sandboxes/${id}/files/content?path=${encodeURIComponent(remotePath)}`, { body: readFileSync(localPath) });
    },
    async exec(command, o) {
      const timeout_seconds = o?.timeoutMs ? Math.ceil(o.timeoutMs / 1000) : undefined;
      const r = await call<{ exit_code: number; stdout: string; stderr: string }>('POST', `/sandboxes/${id}/exec`, {
        json: { command: command.map(shellQuote).join(' '), timeout_seconds },
      });
      return { code: r.exit_code, stdout: r.stdout, stderr: r.stderr } satisfies ExecResult;
    },
    async download(remoteFile, localFile) {
      const bytes = await call<ArrayBuffer>('GET', `/sandboxes/${id}/files/content?path=${encodeURIComponent(remoteFile)}`, { raw: true });
      writeFileSync(localFile, Buffer.from(bytes));
    },
    async destroy() {
      await call('DELETE', `/sandboxes/${id}`).catch(() => { /* the TTL destroys it anyway */ });
    },
    async costMicroUsd() {
      const r = await call<SandboxRecord>('GET', `/sandboxes/${id}`).catch(() => undefined);
      return r?.cost?.estimated_micro_usd;
    },
  };
}

/** Provisions an accountless trial organization (no credentials needed). Returns the key and the claim link. */
export async function provisionAccountless(f: typeof fetch = fetch): Promise<{ api_key: string; claim_url: string; expires_at: string }> {
  const res = await f(`${SANDCOVERY_API}/accountless`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'mcp-customs' }),
  });
  if (!res.ok) throw new Error(`Sandcovery accountless ${res.status}: ${await res.text()}`);
  return res.json() as Promise<{ api_key: string; claim_url: string; expires_at: string }>;
}

type CallOpts = { json?: unknown; body?: Buffer; headers?: Record<string, string>; raw?: boolean };

function api(apiKey: string, f: typeof fetch) {
  return async function call<T = unknown>(method: string, path: string, o: CallOpts = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, ...o.headers };
    let body: BodyInit | undefined;
    if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json); }
    if (o.body) { headers['content-type'] = 'application/octet-stream'; body = new Uint8Array(o.body); }
    const res = await f(`${SANDCOVERY_API}${path}`, { method, headers, body });
    if (!res.ok) {
      const text = await res.text();
      let msg = text.slice(0, 300);
      try { const j = JSON.parse(text); msg = `${j.error}: ${j.message}`; } catch { /* not JSON (e.g. a 413 HTML page) */ }
      throw new Error(`Sandcovery ${method} ${path.split('?')[0]} → ${res.status} ${msg}`);
    }
    if (o.raw) return (await res.arrayBuffer()) as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
}

/** POSIX single-quote escaping for one argument. */
export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
