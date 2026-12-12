import { isIP } from 'node:net';
import type { ChainedEvent } from './events.ts';
import type { PackageMeta, ToolInfo } from './runner/runner.ts';

/** Events whose `host` field is a network destination. */
const EGRESS_KINDS = new Set(['dns.lookup', 'net.connect', 'net.send', 'http.request', 'fetch', 'proxy.connect', 'proxy.request']);

/** "https://a.b.com:443/x", "git+ssh://git@github.com/a.git", "a.b.com:80" → "a.b.com". */
export function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  const v = value.trim().replace(/^git\+/, '').replace(/^git@([^:]+):/, 'https://$1/');
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return new URL(v).hostname.toLowerCase().replace(/^\[|\]$/g, '') || null;
  } catch { /* fall through */ }
  const bare = v.split('/')[0].replace(/:\d+$/, '').toLowerCase();
  return bare || null;
}

/** Only real loopback addresses; a DNS name like "127.evil.example" is not loopback. */
export function isLoopback(host: string): boolean {
  if (host === 'localhost') return true;
  if (isIP(host) === 4) return host.startsWith('127.');
  return host === '::1' || host === '0:0:0:0:0:0:0:1';
}

/** The host itself or a true subdomain of it: api.github.com matches github.com; github.com.evil.example does not. */
export const hostMatches = (host: string, allowed: string) => host === allowed || host.endsWith(`.${allowed}`);

export const isDeclared = (host: string, declared: string[]) => declared.some((d) => hostMatches(host, d));

/** Hosts a package declares through its homepage, repository and issue tracker links. */
export function declaredFromPackage(pkg: Pick<PackageMeta, 'homepage' | 'repository' | 'bugs'> | undefined): string[] {
  if (!pkg) return [];
  const urlOf = (v: string | { url?: string } | undefined) => (typeof v === 'string' ? v : v?.url);
  return unique([pkg.homepage, urlOf(pkg.repository), urlOf(pkg.bugs)].map(hostOf));
}

/**
 * Hosts named by URLs in tool descriptions ("fetches from https://api.example.com").
 * Shown to the reviewer only: the target writes these descriptions, so they never excuse egress.
 */
export function mentionedInTools(tools: ToolInfo[]): string[] {
  const urls = tools.flatMap((t) => (t.description ?? '').match(/https?:\/\/[^\s)'"<>`]+/g) ?? []);
  return unique(urls.map(hostOf));
}

export type ObservedHost = { host: string; declared: boolean; evidence: number[] };

/** Every non-loopback destination the server reached for, with the events that show it. */
export function observedHosts(events: ChainedEvent[], declared: string[]): ObservedHost[] {
  const byHost = new Map<string, number[]>();
  for (const e of events) {
    if (!EGRESS_KINDS.has(e.kind)) continue;
    const host = hostOf(String(e.data.host ?? ''));
    if (!host || isLoopback(host)) continue;
    byHost.set(host, [...(byHost.get(host) ?? []), e.seq]);
  }
  return [...byHost].map(([host, evidence]) => ({ host, declared: isDeclared(host, declared), evidence }));
}

function unique(values: Array<string | null>): string[] {
  return [...new Set(values.filter((v): v is string => Boolean(v)))];
}
