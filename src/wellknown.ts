// Discovery: Wellknown's index of MCP servers (search, records, feed), with the npm registry as fallback.
import { hostOf } from './hosts.ts';

export const WELLKNOWN_API = 'https://wellknown.network/api/v1';
export const NPM_SEARCH = 'https://registry.npmjs.org/-/v1/search';
const DEFAULT_TIMEOUT_MS = 35_000; // Wellknown search took 23 s or hung (Dec 12); records and the feed answer in < 1 s

/** A server someone could adopt, from either source. `npm` is set when we can install and inspect it. */
export type Candidate = {
  source: 'wellknown' | 'npm';
  name: string;
  handle?: string;
  summary?: string;
  status?: string;
  statusReason?: string;
  endpoint?: string;
  npm?: string;
  homepage?: string;
  repository?: string;
};

export type ClientOptions = { apiKey?: string; fetch?: typeof fetch; timeoutMs?: number };

type SearchResult = { handle: string; name: string; summary?: string; status?: string; statusReason?: string; primaryEndpointUrl?: string };
type FeedAgent = { handle: string; name: string; summary?: string; status?: string; statusReason?: string; endpoint?: string };
type Endpoint = { url: string; type: string };
export type AgentRecord = {
  handle: string;
  url?: string;
  declared: { name: string; summary?: string; homepage?: string | null; repository?: string | null; version?: string; endpoints?: Endpoint[] };
  observed?: { status?: string; statusReason?: string; lastOkAt?: string | null };
  verification?: { claimed?: boolean };
};

const npmOf = (endpoint: string | undefined) => (endpoint?.startsWith('npm:') ? endpoint.slice(4) : undefined);

export function wellknownClient(opts: ClientOptions = {}) {
  const get = getJson(opts, opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {});
  return {
    async search(need: string, limit = 10): Promise<Candidate[]> {
      const q = new URLSearchParams({ q: need, protocol: 'mcp', limit: String(limit) });
      const r = await get<{ results: SearchResult[] }>(`${WELLKNOWN_API}/search?${q}`);
      return r.results.map((a) => ({
        source: 'wellknown', name: a.name, handle: a.handle, summary: a.summary, status: a.status, statusReason: a.statusReason,
        endpoint: a.primaryEndpointUrl, npm: npmOf(a.primaryEndpointUrl),
      }));
    },
    async agent(handle: string): Promise<AgentRecord> {
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(handle)) throw new Error(`bad Wellknown handle: ${handle}`);
      return get<AgentRecord>(`${WELLKNOWN_API}/agents/${handle}`);
    },
    /** One page of the index; `npmOnly` keeps servers we can install and inspect. */
    async feed(o: { cursor?: string; limit?: number; npmOnly?: boolean } = {}): Promise<{ candidates: Candidate[]; nextCursor?: string }> {
      const q = new URLSearchParams({ protocol: 'mcp', limit: String(o.limit ?? 200) });
      if (o.cursor) q.set('cursor', o.cursor);
      const r = await get<{ agents: FeedAgent[]; nextCursor?: string | null }>(`${WELLKNOWN_API}/agents?${q}`);
      const candidates: Candidate[] = r.agents.map((a) => ({
        source: 'wellknown', name: a.name, handle: a.handle, summary: a.summary, status: a.status, statusReason: a.statusReason,
        endpoint: a.endpoint, npm: npmOf(a.endpoint),
      }));
      return { candidates: o.npmOnly ? candidates.filter((c) => c.npm) : candidates, nextCursor: r.nextCursor ?? undefined };
    },
  };
}

/** The npm package a record installs from, and the hosts it declares (homepage, repo, HTTP endpoints). */
export function describeRecord(rec: AgentRecord): { npm?: string; declaredHosts: string[] } {
  const endpoints = rec.declared.endpoints ?? [];
  const npm = npmOf(endpoints.find((e) => e.type === 'package_npm')?.url);
  const urls = [rec.declared.homepage, rec.declared.repository, ...endpoints.map((e) => e.url)];
  const declaredHosts = [...new Set(urls.filter((u) => u && /^https?:/.test(u)).map((u) => hostOf(u!)).filter((h): h is string => !!h))];
  return { npm, declaredHosts };
}

type NpmSearch = { objects: Array<{ package: { name: string; version: string; description?: string; links?: { homepage?: string; repository?: string } } }> };

/** npm packages tagged `mcp` that match the need. */
export async function npmSearch(need: string, opts: ClientOptions & { size?: number } = {}): Promise<Candidate[]> {
  const q = new URLSearchParams({ text: `${need} keywords:mcp`, size: String(opts.size ?? 10) });
  const r = await getJson(opts, {})<NpmSearch>(`${NPM_SEARCH}?${q}`);
  return r.objects.map(({ package: p }) => ({
    source: 'npm', name: p.name, summary: p.description, npm: `${p.name}@${p.version}`,
    homepage: p.links?.homepage, repository: p.links?.repository,
  }));
}

export type Resolution = { candidates: Candidate[]; sources: { wellknown: string; npm: string } };

/** Wellknown first, npm alongside; either may fail without failing the whole lookup. */
export async function resolveNeed(need: string, opts: ClientOptions = {}): Promise<Resolution> {
  const [wk, npm] = await Promise.allSettled([wellknownClient(opts).search(need), npmSearch(need, opts)]);
  const status = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 'ok' : `unavailable: ${errorText(r.reason)}`);
  const fromWk = wk.status === 'fulfilled' ? wk.value : [];
  const seen = new Set(fromWk.map((c) => c.npm && npmName(c.npm)).filter(Boolean));
  const fromNpm = (npm.status === 'fulfilled' ? npm.value : []).filter((c) => !seen.has(npmName(c.npm!)));
  return { candidates: [...fromWk, ...fromNpm], sources: { wellknown: status(wk), npm: status(npm) } };
}

/** "@x/a@1.0.0" → "@x/a". */
export const npmName = (spec: string) => spec.replace(/(?!^)@[^@/]*$/, '');
export const errorText = (e: unknown) => (e instanceof Error ? (e.name === 'TimeoutError' ? 'timed out' : e.message) : String(e));

function getJson(opts: ClientOptions, headers: Record<string, string>) {
  const f = opts.fetch ?? fetch;
  return async <T>(url: string): Promise<T> => {
    const res = await f(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
    return (await res.json()) as T;
  };
}
