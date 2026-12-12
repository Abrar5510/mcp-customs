import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describeRecord, npmSearch, resolveNeed, wellknownClient, type AgentRecord } from './wellknown.ts';

const FIX = resolve(import.meta.dirname, '..', 'fixtures', 'wellknown');
const load = (name: string) => JSON.parse(readFileSync(join(FIX, name), 'utf8'));

/** Serves saved responses by URL path; anything else hangs until aborted, like the live search did. */
function fakeFetch(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${url.host}${url.pathname}?${url.searchParams}`);
    const body = routes[url.pathname];
    if (body === undefined) {
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const npmBody = {
  objects: [
    { package: { name: '@contextflo/postgres-mcp', version: '0.1.4', description: 'Read-only Postgres MCP server', links: { homepage: 'https://contextflo.com/postgres-mcp' } } },
    { package: { name: 'yarr-mcp', version: '2.0.0', description: 'dupe of a Wellknown hit' } },
  ],
};

test('search maps Wellknown results', async () => {
  const seen: string[] = [];
  const out = await wellknownClient({ apiKey: 'wk_live_x', fetch: fakeFetch({ '/api/v1/search': load('search-postgres.json') }, seen) }).search('postgres');
  assert.equal(out.length, 5);
  assert.deepEqual({ source: out[0].source, handle: out[0].handle, status: out[0].status }, { source: 'wellknown', handle: 'postgres-grafana-stack-generator', status: 'live' });
  assert.equal(out[0].npm, undefined, 'a remote HTTP server is not an npm package');
  assert.match(seen[0], /q=postgres&protocol=mcp/);
});

test('feed keeps npm-installable servers when asked', async () => {
  const { candidates, nextCursor } = await wellknownClient({ fetch: fakeFetch({ '/api/v1/agents': load('agents-feed.json') }) }).feed({ npmOnly: true });
  assert.ok(candidates.length >= 10);
  assert.ok(candidates.every((c) => c.npm && !c.npm.startsWith('npm:')));
  assert.ok(candidates.some((c) => c.npm === '@adeu/mcp-server'));
  assert.ok(nextCursor);
});

test('a record gives its npm package and declared hosts', () => {
  const adeu = describeRecord(load('agent-adeu.json') as AgentRecord);
  assert.deepEqual(adeu, { npm: '@adeu/mcp-server', declaredHosts: ['github.com'] });
  const remote = describeRecord(load('agent-postgres-grafana-stack-generator.json') as AgentRecord);
  assert.equal(remote.npm, undefined);
  assert.ok(remote.declaredHosts.includes('postgres-grafana-stack-generator.getvda.ai'));
});

test('agent() refuses handles that could escape the path', async () => {
  await assert.rejects(wellknownClient({ fetch: fakeFetch({}) }).agent('../admin'), /bad Wellknown handle/);
});

test('resolveNeed merges both sources and drops npm duplicates', async () => {
  const feed = load('search-postgres.json');
  feed.results.push({ handle: 'yarr', name: 'yarr', status: 'unknown', primaryEndpointUrl: 'npm:yarr-mcp' });
  const r = await resolveNeed('postgres', { fetch: fakeFetch({ '/api/v1/search': feed, '/-/v1/search': npmBody }) });
  assert.deepEqual(r.sources, { wellknown: 'ok', npm: 'ok' });
  assert.equal(r.candidates.filter((c) => c.source === 'wellknown').length, 6);
  assert.deepEqual(r.candidates.filter((c) => c.source === 'npm').map((c) => c.npm), ['@contextflo/postgres-mcp@0.1.4']);
});

test('resolveNeed still answers from npm when Wellknown hangs', async () => {
  const r = await resolveNeed('postgres', { fetch: fakeFetch({ '/-/v1/search': npmBody }), timeoutMs: 50 });
  assert.equal(r.sources.wellknown, 'unavailable: timed out');
  assert.equal(r.candidates.length, 2);
});

test('npmSearch asks for MCP-tagged packages', async () => {
  const seen: string[] = [];
  await npmSearch('postgres', { fetch: fakeFetch({ '/-/v1/search': npmBody }, seen) });
  assert.match(decodeURIComponent(seen[0].replace(/\+/g, ' ')), /text=postgres keywords:mcp/);
});
