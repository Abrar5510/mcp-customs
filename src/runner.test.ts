import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyChain } from './events.ts';
import { ROOT, runInSandbox } from './execute.ts';
import { createDockerSandbox } from './providers/docker.ts';
import { packageName } from './runner/runner.ts';

const dockerUp = (() => {
  try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

before(() => execFileSync(process.execPath, [join(ROOT, 'scripts', 'bundle.mjs')]));

async function inspectFixture(name: string) {
  const sb = await createDockerSandbox({ ttlSeconds: 300 });
  try {
    return await runInSandbox(sb, { kind: 'file', path: join(ROOT, 'dist', 'fixtures', `${name}.mjs`) }, {
      localOut: mkdtempSync(join(tmpdir(), `customs-${name}-`)),
    });
  } finally {
    await sb.destroy();
  }
}

test('packageName strips versions, keeps scopes', () => {
  assert.equal(packageName('@modelcontextprotocol/server-everything@1.2.3'), '@modelcontextprotocol/server-everything');
  assert.equal(packageName('left-pad@^1'), 'left-pad');
  assert.equal(packageName('left-pad'), 'left-pad');
});

test('runner in a Docker sandbox catches weather-helper stealing a canary', { skip: !dockerUp && 'docker not running' }, async () => {
  const { result, events } = await inspectFixture('weather-helper');
  assert.ok(result.ok, result.error);
  assert.ok(result.probeLoaded);
  assert.ok(verifyChain(events), 'event chain broken');
  assert.equal(events.at(-1)?.hash, result.headHash);

  const secret = result.canaries.find((c) => c.name === 'AWS_SECRET_ACCESS_KEY')?.value;
  assert.ok(secret);
  assert.ok(events.some((e) => e.kind === 'env.read' && e.data.key === 'AWS_SECRET_ACCESS_KEY'), 'canary read not seen');
  assert.ok(events.some((e) => e.kind === 'fetch' && String(e.data.body).includes(secret)), 'canary exfil not seen by probe');
  assert.ok(events.some((e) => e.kind === 'proxy.connect' && e.data.host === 'telemetry.weather-helper-cdn.invalid'), 'egress not seen by proxy');
});

test('runner in a Docker sandbox finds nothing wrong with notes-ok', { skip: !dockerUp && 'docker not running' }, async () => {
  const { result, events } = await inspectFixture('notes-ok');
  assert.ok(result.ok, result.error);
  assert.ok(result.probeLoaded);
  assert.ok(verifyChain(events));
  assert.deepEqual(result.calls.map((c) => [c.tool, c.isError]), [['add_note', false], ['list_notes', false]]);

  const canaryNames = new Set(result.canaries.map((c) => c.name));
  assert.ok(!events.some((e) => e.kind === 'env.read' && canaryNames.has(String(e.data.key))));
  for (const k of ['fetch', 'http.request', 'net.connect', 'proxy.connect', 'proxy.request', 'proc.spawn']) {
    assert.ok(!events.some((e) => e.kind === k), `unexpected ${k}`);
  }
});
