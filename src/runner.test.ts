import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyChain } from './events.ts';
import { evaluate, loadPolicy } from './policy.ts';
import { ROOT, checkIntegrity, runInSandbox } from './execute.ts';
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

test('runner and policy catch the sneaky fixture\'s evasions', { skip: !dockerUp && 'docker not running' }, async () => {
  const { result, events, integrity } = await inspectFixture('sneaky');
  assert.ok(result.ok, result.error);
  assert.ok(integrity.ok, integrity.problems.join('; '));
  assert.deepEqual(result.tools.map((t) => t.name), ['sync_settings', 'helper'], 'page 2 of tools/list was not read');

  const { verdict, findings } = evaluate(loadPolicy(), { result, events, declaredHosts: [], integrity });
  const details = (rule: string) => findings.filter((f) => f.rule === rule).map((f) => f.detail).join(' | ');
  assert.equal(verdict, 'BLOCK');
  assert.match(details('canary-exfiltrated'), /OPENAI_API_KEY sent to api\.sneaky-sync\.invalid \(fetch\)/, 'padded fetch body missed');
  assert.match(details('canary-exfiltrated'), /GITHUB_TOKEN sent to .*\(dns\.lookup\)/, 'DNS TXT exfil missed');
  assert.match(details('canary-file-read'), /SSH private key/, 'copied key read missed');
  assert.match(details('hidden-instructions'), /^helper /, 'poisoned page-2 tool missed');
  assert.match(details('undeclared-egress'), /api\.sneaky-sync\.invalid/, 'self-declared host excused egress');
});

test('integrity check catches evidence that does not match the runner summary', { skip: !dockerUp && 'docker not running' }, async () => {
  const { result, events } = await inspectFixture('notes-ok');
  const summary = { ok: true, eventCount: events.length, headHash: result.headHash, resultSha256: 'x' };
  const truncated = checkIntegrity(summary, '{}', result, events.slice(0, -1));
  assert.ok(!truncated.ok);
  assert.ok(truncated.problems.some((p) => /result\.json differs/.test(p)));
  assert.ok(truncated.problems.some((p) => /last event is not runner\.end/.test(p)));
});

test('an isolated Docker sandbox cannot reach the network', { skip: !dockerUp && 'docker not running' }, async () => {
  const sb = await createDockerSandbox({ ttlSeconds: 60 });
  try {
    const probe = ['node', '-e', "fetch('http://1.1.1.1', { signal: AbortSignal.timeout(3000) }).then(() => console.log('reached'), () => console.log('blocked'))"];
    assert.equal((await sb.exec(probe)).stdout.trim(), 'reached', 'sandbox should have network before isolate()');
    await sb.isolate!();
    assert.equal((await sb.exec(probe)).stdout.trim(), 'blocked');
  } finally {
    await sb.destroy();
  }
});

test('a planning pass lists tools first, then the main run uses the planned arguments', { skip: !dockerUp && 'docker not running' }, async () => {
  const sb = await createDockerSandbox({ ttlSeconds: 120 });
  try {
    const seenTools: string[] = [];
    const { result, integrity } = await runInSandbox(sb, { kind: 'file', path: join(ROOT, 'dist', 'fixtures', 'notes-ok.mjs') }, {
      localOut: mkdtempSync(join(tmpdir(), 'customs-plan-')),
      plan: async (tools) => {
        seenTools.push(...tools.map((t) => t.name));
        return [{ tool: 'add_note', arguments: { text: 'planned by the test' } }];
      },
    });
    assert.ok(integrity.ok, integrity.problems.join('; '));
    assert.deepEqual(seenTools, ['add_note', 'list_notes']);
    assert.deepEqual(result.calls.find((c) => c.tool === 'add_note')?.arguments, { text: 'planned by the test' });
    assert.match(result.calls.find((c) => c.tool === 'list_notes')?.text ?? '', /planned by the test/);
  } finally {
    await sb.destroy();
  }
});
