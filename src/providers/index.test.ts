import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, type ProviderDeps, type SandboxEvent } from './index.ts';
import type { SandcoverySandbox } from './sandcovery.ts';
import type { Sandbox } from './sandbox.ts';

const fakeSandbox = (provider: string): Sandbox => ({
  id: `${provider}-1`, provider,
  upload: async () => {}, exec: async () => ({ code: 0, stdout: '', stderr: '' }), download: async () => {}, destroy: async () => {},
});

function deps(sandcovery: 'ok' | 'fail'): ProviderDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    sandcovery: async (o) => {
      calls.push(`sandcovery ${o.slugs.join(',')}`);
      if (sandcovery === 'fail') throw new Error('Sandcovery sandbox sb_1 is failed (e2b: capacity; daytona: quota)');
      return { ...fakeSandbox('sandcovery/e2b'), slug: 'sandcovery/2x4', attempts: [{ provider: 'e2b', failure: null, duration_ms: 900 }], costMicroUsd: async () => 12 } as SandcoverySandbox;
    },
    docker: async () => { calls.push('docker'); return fakeSandbox('docker'); },
  };
}

test('uses Sandcovery with the configured route when a key is set', async () => {
  const d = deps('ok');
  const events: SandboxEvent[] = [];
  const sb = await createSandbox({ ttlSeconds: 60, env: { SANDCOVERY_API_KEY: 'k', SANDCOVERY_ROUTE: 'a:cheapest, b:fastest' }, deps: d, onEvent: (e) => events.push(e) });
  assert.equal(sb.provider, 'sandcovery/e2b');
  assert.deepEqual(d.calls, ['sandcovery a:cheapest,b:fastest']);
  assert.equal(events[0].kind, 'attempt');
  assert.match(String((events[0] as { detail?: string }).detail), /e2b: ok/);
});

test('falls back to Docker when Sandcovery fails, and says why', async () => {
  const d = deps('fail');
  const events: SandboxEvent[] = [];
  const sb = await createSandbox({ ttlSeconds: 60, env: { SANDCOVERY_API_KEY: 'k' }, deps: d, onEvent: (e) => events.push(e) });
  assert.equal(sb.provider, 'docker');
  assert.deepEqual(d.calls, ['sandcovery sandcovery/2x4:fastest', 'docker']);
  assert.deepEqual(events.map((e) => e.kind), ['fallback', 'attempt']);
  assert.match((events[0] as { reason: string }).reason, /capacity/);
});

test('goes straight to Docker without a key', async () => {
  const d = deps('ok');
  const sb = await createSandbox({ ttlSeconds: 60, env: {}, deps: d });
  assert.equal(sb.provider, 'docker');
  assert.deepEqual(d.calls, ['docker']);
});

test('a long Sandcovery error is cut short in the timeline', async () => {
  const d = deps('fail');
  d.sandcovery = async () => { throw new Error('422 unsupported: ' + 'provider: no key; '.repeat(200)); };
  const events: SandboxEvent[] = [];
  await createSandbox({ ttlSeconds: 60, env: { SANDCOVERY_API_KEY: 'k' }, deps: d, onEvent: (e) => events.push(e) });
  const reason = (events[0] as { reason: string }).reason;
  assert.ok(reason.length <= 301, String(reason.length));
  assert.match(reason, /^422 unsupported/);
});
