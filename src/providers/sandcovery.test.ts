import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult, Sandbox } from './sandbox.ts';
import { createSandcoverySandbox, ensureNode, NODE_DIST, shellQuote } from './sandcovery.ts';

type Seen = { method: string; url: string; headers: Record<string, string>; body?: unknown };

/** A fake Sandcovery API: answers by "METHOD path" and records every request. */
function fakeApi(routes: Record<string, (req: Seen) => { status?: number; json?: unknown; bytes?: Buffer }>) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const path = new URL(url).pathname.replace('/api/v1', '');
    const req: Seen = { method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: init.body };
    seen.push(req);
    const route = routes[`${req.method} ${path}`];
    if (!route) return new Response(JSON.stringify({ error: 'not_found', message: path }), { status: 404 });
    const r = route(req);
    if (r.bytes) return new Response(new Uint8Array(r.bytes), { status: r.status ?? 200 });
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { f, seen };
}

const running = {
  id: 'sbx_1', status: 'running', provider: 'daytona', slug: 'daytona/2x4',
  attempts: [
    { provider: 'e2b', duration_ms: 900, failure: { reason: 'capacity', message: 'no room' } },
    { provider: 'daytona', duration_ms: 1200, failure: null },
  ],
};

test('creates through the router, waits for running, and keeps the fallback attempts', async () => {
  let polls = 0;
  const { f, seen } = fakeApi({
    'POST /sandboxes': () => ({ status: 201, json: { id: 'sbx_1', status: 'creating', provider: null, slug: null } }),
    'GET /sandboxes/sbx_1': () => (++polls < 2 ? { json: { id: 'sbx_1', status: 'creating', provider: null, slug: null } } : { json: running }),
  });
  const sb = await createSandcoverySandbox({ apiKey: 'ak_test', slugs: ['sandcovery/2x4:fastest'], ttlSeconds: 300, fetch: f, pollMs: 1, ensureNode: false });

  assert.equal(sb.provider, 'sandcovery/daytona');
  assert.equal(sb.attempts[0].failure?.reason, 'capacity');
  const create = seen[0];
  assert.equal(create.headers.authorization, 'Bearer ak_test');
  assert.ok(create.headers['Idempotency-Key']);
  // No image: Sandcovery's own capacity (EC2) refuses custom images, so Node is installed after create instead.
  assert.deepEqual(JSON.parse(String(create.body)), { slugs: ['sandcovery/2x4:fastest'], ttl_seconds: 300 });
});

test('exec, upload, download and destroy speak the files and exec API', async () => {
  const { f, seen } = fakeApi({
    'POST /sandboxes': () => ({ status: 201, json: running }),
    'POST /sandboxes/sbx_1/exec': () => ({ json: { exit_code: 0, stdout: 'hi\n', stderr: '', duration_ms: 3 } }),
    'PUT /sandboxes/sbx_1/files/content': () => ({ json: { path: '/tmp/a', name: 'a' } }),
    'GET /sandboxes/sbx_1/files/content': () => ({ bytes: Buffer.from('{"ok":true}') }),
    'DELETE /sandboxes/sbx_1': () => ({ json: { ...running, status: 'destroying' } }),
  });
  const sb = await createSandcoverySandbox({ apiKey: 'k', slugs: ['sandcovery/2x4'], ttlSeconds: 60, fetch: f, ensureNode: false });
  const dir = mkdtempSync(join(tmpdir(), 'scv-'));
  writeFileSync(join(dir, 'up.txt'), 'payload');

  const r = await sb.exec(['node', '/tmp/customs/runner.cjs', "it's a job.json"], { timeoutMs: 90_500 });
  assert.deepEqual(r, { code: 0, stdout: 'hi\n', stderr: '' });
  await sb.upload(join(dir, 'up.txt'), '/tmp/customs/up.txt');
  await sb.download('/tmp/customs/w/out/result.json', join(dir, 'result.json'));
  await sb.destroy();

  const exec = seen.find((s) => s.url.endsWith('/exec'))!;
  assert.deepEqual(JSON.parse(String(exec.body)), { command: `node /tmp/customs/runner.cjs 'it'\\''s a job.json'`, timeout_seconds: 91 });
  const put = seen.find((s) => s.method === 'PUT')!;
  assert.match(put.url, /path=%2Ftmp%2Fcustoms%2Fup\.txt$/);
  assert.equal(Buffer.from(put.body as Uint8Array).toString(), 'payload');
  assert.equal(readFileSync(join(dir, 'result.json'), 'utf8'), '{"ok":true}');
  assert.ok(seen.some((s) => s.method === 'DELETE'));
});

test('a failed create reports every provider it tried', async () => {
  const { f } = fakeApi({
    'POST /sandboxes': () => ({
      status: 201,
      json: { id: 'sbx_2', status: 'failed', provider: null, slug: null, attempts: [{ provider: 'e2b', failure: { reason: 'quota', message: 'x' } }] },
    }),
  });
  await assert.rejects(
    createSandcoverySandbox({ apiKey: 'k', slugs: ['sandcovery/2x4'], ttlSeconds: 60, fetch: f }),
    /sbx_2 is failed \(e2b: quota\)/,
  );
});

test('API errors surface the error code and message', async () => {
  const { f } = fakeApi({ 'POST /sandboxes': () => ({ status: 402, json: { error: 'insufficient_credit', message: 'top up' } }) });
  await assert.rejects(
    createSandcoverySandbox({ apiKey: 'k', slugs: ['sandcovery/2x4'], ttlSeconds: 60, fetch: f }),
    /402 insufficient_credit: top up/,
  );
});

test('shellQuote leaves safe words alone and quotes the rest', () => {
  assert.equal(shellQuote('/tmp/customs/runner.cjs'), '/tmp/customs/runner.cjs');
  assert.equal(shellQuote('a b'), `'a b'`);
  assert.equal(shellQuote(`x'; rm -rf /`), `'x'\\''; rm -rf /'`);
});

/** A sandbox whose exec answers from a list, recording each command. */
function scripted(answers: ExecResult[]) {
  const commands: string[][] = [];
  const sb = { id: 's', provider: 'p', upload: async () => {}, download: async () => {}, destroy: async () => {},
    exec: async (cmd: string[]) => { commands.push(cmd); return answers.shift() ?? { code: 0, stdout: '', stderr: '' }; } } as Sandbox;
  return { sb, commands };
}

test('ensureNode leaves a recent Node alone', async () => {
  const { sb, commands } = scripted([{ code: 0, stdout: 'v24.1.0\n', stderr: '' }]);
  assert.equal(await ensureNode(sb), 'present');
  assert.equal(commands.length, 1);
});

test('ensureNode installs the pinned, checksum-verified Node when it is missing or old', async () => {
  for (const found of ['', 'v18.19.0\n']) {
    const { sb, commands } = scripted([{ code: found ? 0 : 127, stdout: found, stderr: '' }, { code: 0, stdout: `${NODE_DIST.version}\n`, stderr: '' }]);
    assert.equal(await ensureNode(sb), 'installed');
    const script = commands[1].join(' ');
    assert.ok(script.includes(`https://nodejs.org/dist/${NODE_DIST.version}/`), script);
    assert.ok(script.includes(NODE_DIST.sha256.x64) && script.includes(NODE_DIST.sha256.arm64));
    assert.match(script, /sha256sum -c/);
  }
});

test('ensureNode reports a failed install with its output', async () => {
  const { sb } = scripted([{ code: 127, stdout: '', stderr: '' }, { code: 1, stdout: '', stderr: 'FAILED checksum' }]);
  await assert.rejects(ensureNode(sb), /could not install Node.*FAILED checksum/);
});

test('a sandbox where Node cannot be installed is destroyed, not leaked', async () => {
  const { f, seen } = fakeApi({
    'POST /sandboxes': () => ({ status: 201, json: running }),
    'POST /sandboxes/sbx_1/exec': () => ({ json: { exit_code: 1, stdout: '', stderr: 'no network' } }),
    'DELETE /sandboxes/sbx_1': () => ({ json: { ...running, status: 'destroying' } }),
  });
  await assert.rejects(createSandcoverySandbox({ apiKey: 'k', slugs: ['sandcovery/2x4'], ttlSeconds: 60, fetch: f }), /could not install Node/);
  assert.ok(seen.some((s) => s.method === 'DELETE'));
});
