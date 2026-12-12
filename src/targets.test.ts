import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NPM_SPEC, resolveTarget } from './targets.ts';

test('NPM_SPEC accepts registry packages with optional versions or ranges', () => {
  for (const spec of ['foo', '@s/foo', 'foo@1.2.3', 'foo@^1.0.0', 'foo@latest', '@scope/pkg.name@2.0.0-beta.1']) {
    assert.ok(NPM_SPEC.test(spec), spec);
  }
});

test('NPM_SPEC refuses git, tarball, file, URL, alias and flag-like specs', () => {
  const bad = ['', 'git+https://x', 'github:u/r', 'file:../x', 'https://x/y.tgz', '-x', '--registry=x',
    'pkg@git+https://x', 'pkg@npm:evil', '@scope', 'a/b', 'foo@github:u/r', 'foo@file:../x', '../x'];
  for (const spec of bad) assert.ok(!NPM_SPEC.test(spec), spec);
});

test('resolveTarget refuses bad npm specs and unknown or malformed fixtures', async () => {
  await assert.rejects(resolveTarget('npm:git+https://evil/x'), /not a registry package spec/);
  await assert.rejects(resolveTarget('fixture:../../etc'), /bad fixture name/);
  await assert.rejects(resolveTarget('fixture:does-not-exist'), /no fixture named/);
  await assert.rejects(resolveTarget('ftp:x'), /unknown target/);
  assert.deepEqual((await resolveTarget('npm:@s/foo@1.0.0')).target, { kind: 'npm', spec: '@s/foo@1.0.0' });
});
