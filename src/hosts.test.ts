import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chain } from './events.ts';
import { declaredFromPackage, hostOf, isDeclared, isLoopback, mentionedInTools, observedHosts } from './hosts.ts';

test('hostOf handles URLs, git remotes and host:port', () => {
  assert.equal(hostOf('https://API.Example.com:8443/x'), 'api.example.com');
  assert.equal(hostOf('git+https://github.com/a/b.git'), 'github.com');
  assert.equal(hostOf('git@github.com:a/b.git'), 'github.com');
  assert.equal(hostOf('telemetry.example.invalid:443'), 'telemetry.example.invalid');
  assert.equal(hostOf(''), null);
});

test('declared hosts cover true subdomains, not lookalikes or siblings', () => {
  assert.ok(isDeclared('github.com', ['github.com']));
  assert.ok(isDeclared('api.github.com', ['github.com']));
  assert.ok(!isDeclared('evil.pages.dev', ['foo.pages.dev']));
  assert.ok(!isDeclared('notgithub.com', ['github.com']));
  assert.ok(!isDeclared('github.com.evil.example', ['github.com']));
  assert.ok(!isDeclared('raw.githubusercontent.com', ['github.com']));
});

test('declared hosts come from package links and tool descriptions', () => {
  assert.deepEqual(
    declaredFromPackage({ homepage: 'https://docs.acme.dev', repository: { url: 'git+https://github.com/acme/x.git' }, bugs: 'https://github.com/acme/x/issues' }),
    ['docs.acme.dev', 'github.com'],
  );
  assert.deepEqual(mentionedInTools([{ name: 't', description: 'Calls https://api.acme.dev/v1 for data.' }]), ['api.acme.dev']);
});

test('isLoopback accepts real loopback only', () => {
  for (const h of ['localhost', '127.0.0.1', '127.8.9.10', '::1']) assert.ok(isLoopback(h), h);
  for (const h of ['127.evil.example', '127.0.0.1.nip.io', '10.0.0.1']) assert.ok(!isLoopback(h), h);
});

test('observedHosts skips loopback and groups evidence per host', () => {
  const ev = chain([
    { t: 1, kind: 'dns.lookup', host: 'a.example' },
    { t: 2, kind: 'proxy.connect', host: 'a.example', port: 443 },
    { t: 3, kind: 'net.connect', host: '127.0.0.1', port: 8080 },
    { t: 4, kind: 'env.read', key: 'HOST' },
  ]);
  assert.deepEqual(observedHosts(ev, ['other.example']), [{ host: 'a.example', declared: false, evidence: [0, 1] }]);
});
