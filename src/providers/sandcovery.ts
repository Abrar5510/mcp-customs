import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import type { CreateOptions, ExecResult, Sandbox } from './sandbox.ts';

export const SANDCOVERY_API = 'https://www.sandcovery.com/api/v1';
const POLL_MS = 1000;
const CREATE_WAIT_MS = 120_000;
const MIN_NODE_MAJOR = 22;
const INSTALL_TIMEOUT_MS = 180_000;

/** The Node build installed where a sandbox has none (same version as the Docker sandbox image). */
export const NODE_DIST = {
  version: 'v24.22.0',
  // From https://nodejs.org/dist/v24.22.0/SHASUMS256.txt; checked inside the sandbox before extracting.
  sha256: {
    x64: '28ea0a438de9a13bd7891fd758eee6c7819ee8af5442dfd8d45bd65e56d4228c',
    arm64: 'b7e7991d5407815adfa74a2a9cd4db683552c8ce32ff4a295c22e972849c3f5d',
  },
};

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
  /** An OCI image; unset uses the provider's default (Sandcovery's own capacity accepts no custom image). */
  image?: string;
  fetch?: typeof fetch;
  pollMs?: number;
  /** Install Node when the image lacks it (default true). */
  ensureNode?: boolean;
};

export type SandcoverySandbox = Sandbox & { attempts: CreateAttempt[]; slug: string | null; costMicroUsd: () => Promise<number | undefined> };

/** Creates a sandbox through Sandcovery's router (its own fallback runs across `slugs`) and waits until it runs. */
export async function createSandcoverySandbox(opts: SandcoveryOptions): Promise<SandcoverySandbox> {
  const call = api(opts.apiKey, opts.fetch ?? fetch);
  let rec = await call<SandboxRecord>('POST', '/sandboxes', {
    json: { slugs: opts.slugs, ttl_seconds: opts.ttlSeconds, ...(opts.image ? { image: opts.image } : {}) },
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
  const sandbox: SandcoverySandbox = {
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
  if (opts.ensureNode !== false) {
    try {
      await ensureNode(sandbox);
    } catch (e) {
      await sandbox.destroy();
      throw e;
    }
  }
  return sandbox;
}

/** Installs the pinned Node build unless the sandbox already has Node 22 or newer. */
export async function ensureNode(sb: Sandbox): Promise<'present' | 'installed'> {
  const found = await sb.exec(['sh', '-c', 'node --version 2>/dev/null']);
  const major = Number(/^v(\d+)\./.exec(found.stdout.trim())?.[1] ?? 0);
  if (found.code === 0 && major >= MIN_NODE_MAJOR) return 'present';
  const r = await sb.exec(['sh', '-c', installNodeScript()], { timeoutMs: INSTALL_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`could not install Node in the sandbox: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return 'installed';
}

function installNodeScript(): string {
  const { version, sha256 } = NODE_DIST;
  return [
    'set -e',
    `case "$(uname -m)" in x86_64|amd64) a=x64; h=${sha256.x64};; aarch64|arm64) a=arm64; h=${sha256.arm64};; *) echo "unsupported arch $(uname -m)" >&2; exit 2;; esac`,
    `f=/tmp/node-${version}-linux-$a.tar.gz`,
    `u=https://nodejs.org/dist/${version}/node-${version}-linux-$a.tar.gz`,
    'if command -v curl >/dev/null 2>&1; then curl -fsSL "$u" -o "$f"; elif command -v wget >/dev/null 2>&1; then wget -qO "$f" "$u"; else echo "neither curl nor wget" >&2; exit 3; fi',
    'echo "$h  $f" | sha256sum -c - >/dev/null',
    'mkdir -p /opt/node && tar -xzf "$f" -C /opt/node --strip-components=1 && rm -f "$f"',
    'ln -sf /opt/node/bin/node /opt/node/bin/npm /opt/node/bin/npx /usr/local/bin/',
    'node --version',
  ].join('\n');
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
