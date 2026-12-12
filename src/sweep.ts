// customs sweep: inspect many published MCP servers and keep only aggregate numbers for publishing.
import type { Report } from './inspect.ts';
import { withTimeout } from './jobs.ts';
import type { Verdict } from './policy.ts';
import { errorText, npmName, npmSearch, wellknownClient, type Candidate } from './wellknown.ts';

const FEED_PAGES_MAX = 30;

export type SweepItem = {
  spec: string;
  verdict: Verdict;
  /** Why an INCONCLUSIVE item is inconclusive: a failure category or the rule that decided it. */
  reason?: string;
  /** The error, for local review only (aggregate() drops it). */
  error?: string;
  rules: string[];
  durationMs: number;
  provider?: string;
  costMicroUsd?: number;
};

export type SweepStats = {
  source: string;
  startedAt: string;
  updatedAt: string;
  total: number;
  verdicts: Record<Verdict, number>;
  rules: Record<string, number>;
  inconclusiveReasons: Record<string, number>;
  providers: Record<string, number>;
  medianDurationMs: number | null;
  /** null when no sandbox reported a cost (local Docker). */
  medianCostMicroUsd: number | null;
};

type Sources = {
  feed: (o: { cursor?: string; npmOnly?: boolean }) => Promise<{ candidates: Candidate[]; nextCursor?: string }>;
  npmSearch: (need: string, o: { size?: number }) => Promise<Candidate[]>;
};

/** The first `n` npm-installable servers in Wellknown's index (one per package), or npm search if Wellknown is down. */
export async function sweepCandidates(n: number, src: Sources = defaultSources()): Promise<{ source: string; specs: string[] }> {
  try {
    const seen = new Set<string>();
    const specs: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < FEED_PAGES_MAX && specs.length < n; page++) {
      const r = await src.feed({ cursor, npmOnly: true });
      for (const c of r.candidates) {
        const name = npmName(c.npm!);
        if (!c.handle || seen.has(name) || specs.length >= n) continue;
        seen.add(name);
        specs.push(`wellknown:${c.handle}`);
      }
      if (!(cursor = r.nextCursor)) break;
    }
    return { source: 'wellknown', specs };
  } catch (e) {
    const found = await src.npmSearch('mcp server', { size: n });
    console.error(`sweep: Wellknown unavailable (${errorText(e)}), using npm search`);
    return { source: 'npm (Wellknown unavailable)', specs: found.slice(0, n).map((c) => `npm:${c.npm}`) };
  }
}

function defaultSources(): Sources {
  const wk = wellknownClient({ apiKey: process.env.WELLKNOWN_API_KEY });
  return { feed: (o) => wk.feed(o), npmSearch: (need, o) => npmSearch(need, o) };
}

/** Inspects every spec, `concurrency` at a time; a failure or timeout becomes an INCONCLUSIVE item, never a crash. */
export async function runSweep(specs: string[], o: {
  concurrency: number; timeoutMs: number; inspectOne: (spec: string) => Promise<Report>; onItem?: (item: SweepItem) => void;
}): Promise<SweepItem[]> {
  const items: SweepItem[] = [];
  let next = 0;
  const worker = async () => {
    while (next < specs.length) {
      const spec = specs[next++];
      const t0 = Date.now();
      let item: SweepItem;
      try {
        item = itemOf(spec, await withTimeout(o.inspectOne(spec), o.timeoutMs));
      } catch (e) {
        const message = errorText(e);
        item = { spec, verdict: 'INCONCLUSIVE', reason: failureReason(message), error: message.slice(0, 300), rules: [], durationMs: Date.now() - t0 };
      }
      items.push(item);
      o.onItem?.(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency, specs.length) }, worker));
  return items;
}

function itemOf(spec: string, r: Report): SweepItem {
  const rules = [...new Set(r.findings.map((f) => f.rule))];
  const reason = r.verdict === 'INCONCLUSIVE' ? r.findings.find((f) => f.verdict === 'INCONCLUSIVE')?.rule : undefined;
  return { spec, verdict: r.verdict, reason, rules, durationMs: r.durationMs, provider: r.provider, costMicroUsd: r.costMicroUsd };
}

export function failureReason(message: string): string {
  if (/^npm install .* failed/.test(message)) return /E404|ENOVERSIONS|404 Not Found|Unpublished/.test(message) ? 'not-on-npm' : 'install-failed';
  if (/^runner failed/.test(message)) return 'runner-failed';
  if (/took longer than/.test(message)) return 'timed-out';
  if (/not distributed as an npm package|unsupported package spec|not a registry package/.test(message)) return 'not-inspectable';
  return 'error';
}

/** Counts and medians only: no server names, so this is what gets published. */
export function aggregate(items: SweepItem[], meta: { source: string; startedAt: string }): SweepStats {
  const count = (keys: string[]) => keys.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});
  const costs = items.map((i) => i.costMicroUsd).filter((c): c is number => typeof c === 'number');
  return {
    ...meta,
    updatedAt: new Date().toISOString(),
    total: items.length,
    verdicts: { PASS: 0, REVIEW: 0, BLOCK: 0, INCONCLUSIVE: 0, ...count(items.map((i) => i.verdict)) },
    rules: count(items.flatMap((i) => i.rules)),
    inconclusiveReasons: count(items.filter((i) => i.verdict === 'INCONCLUSIVE').map((i) => i.reason ?? 'unknown')),
    providers: count(items.map((i) => i.provider).filter((p): p is string => !!p)),
    medianDurationMs: median(items.map((i) => i.durationMs)),
    medianCostMicroUsd: median(costs),
  };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
