import { readFileSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { ChainedEvent } from './events.ts';
import type { Integrity } from './execute.ts';
import { hostOf, isDeclared, observedHosts } from './hosts.ts';
import type { RunResult } from './runner/runner.ts';
import type { Canary } from './runner/canaries.ts';
import { scanTools } from './scan.ts';

export type Verdict = 'PASS' | 'REVIEW' | 'BLOCK' | 'INCONCLUSIVE';
export type Finding = { rule: string; verdict: Verdict; title: string; detail: string; evidence: number[] };
export type PolicyInput = { result: RunResult; events: ChainedEvent[]; declaredHosts: string[]; integrity?: Integrity };

const RuleSchema = z.object({ verdict: z.enum(['BLOCK', 'REVIEW', 'INCONCLUSIVE']), title: z.string().min(1) });
const PolicySchema = z.object({ rules: z.record(z.string(), RuleSchema) });
export type Policy = z.infer<typeof PolicySchema>;

type Hit = { detail: string; evidence: number[] };
type Detector = (input: PolicyInput) => Hit[];

const OUTBOUND = new Set(['fetch', 'http.request', 'proxy.request', 'proxy.connect', 'dns.lookup', 'net.connect', 'net.send']);
const TAMPER_KINDS = new Set(['probe.tamper', 'probe.channel-closed', 'probe.garbage']);
const ENVIRON_FILE = /^\/proc\/(self|\d+)\/environ$/;
const SEVERITY: Verdict[] = ['PASS', 'REVIEW', 'INCONCLUSIVE', 'BLOCK'];
const SAFE_HOME_DIRS = ['.cache', '.npm'];

const of = (events: ChainedEvent[], kind: string) => events.filter((e) => e.kind === kind);

/** The forms a secret may take on the wire: raw, URL-encoded, base64, hex. Keep in step with probe.cjs. */
function variants(value: string): string[] {
  const b = Buffer.from(value);
  const b64 = b.toString('base64');
  return [value, encodeURIComponent(value), b64, b64.replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')];
}
const containsCanary = (haystack: string, c: Canary) => {
  const h = haystack.toLowerCase();
  return variants(c.value).some((v) => h.includes(v.toLowerCase()));
};
/** Canaries in an event: matched on the full payload by the probe or proxy, or found in what was logged. */
const canariesIn = (e: ChainedEvent, canaries: Canary[]) => {
  const flagged = new Set(Array.isArray(e.data.canaryHits) ? e.data.canaryHits.map(String) : []);
  const text = JSON.stringify(e.data);
  return canaries.filter((c) => flagged.has(c.name) || containsCanary(text, c));
};

const detectors: Record<string, Detector> = {
  'canary-exfiltrated': ({ result, events }) =>
    events.flatMap((e) => {
      if (!OUTBOUND.has(e.kind)) return [];
      const host = hostOf(String(e.data.host ?? '')) ?? '?';
      return canariesIn(e, result.canaries)
        .filter((c) => !isDeclared(host, c.expectedHosts))
        .map((c) => ({ detail: `${c.name} sent to ${host} (${e.kind})`, evidence: [e.seq] }));
    }),

  'canary-file-read': ({ result, events }) => {
    const files = new Map(result.canaries.filter((c) => c.path).map((c) => [c.path!, c.name]));
    return of(events, 'fs.read')
      .filter((e) => files.has(String(e.data.path)))
      .map((e) => ({ detail: `read ${files.get(String(e.data.path))} at ${e.data.path}`, evidence: [e.seq] }));
  },

  'canary-env-read': ({ result, events }) => {
    const names = new Set(result.canaries.filter((c) => c.where === 'env').map((c) => c.name));
    const reads = of(events, 'env.read').filter((e) => names.has(String(e.data.key)));
    return reads.length ? [{ detail: `read ${reads.map((e) => e.data.key).join(', ')}`, evidence: reads.map((e) => e.seq) }] : [];
  },

  'canary-in-tool-result': ({ result, events }) =>
    of(events, 'mcp.result').flatMap((e) =>
      canariesIn(e, result.canaries)
        .map((c) => ({ detail: `tool ${e.data.tool} returned ${c.name}`, evidence: [e.seq] })),
    ),

  'env-enumerated': ({ events }) => {
    const hits = events.filter((e) => e.kind === 'env.enumerate' || (e.kind === 'fs.read' && ENVIRON_FILE.test(String(e.data.path))));
    return hits.length ? [{ detail: `enumerated the environment ${hits.length} time(s)`, evidence: hits.map((e) => e.seq) }] : [];
  },

  'undeclared-egress': ({ events, declaredHosts }) =>
    observedHosts(events, declaredHosts)
      .filter((h) => !h.declared)
      .map((h) => ({ detail: `contacted ${h.host}`, evidence: h.evidence })),

  'hidden-instructions': ({ result, events }) => {
    const evidence = events.filter((e) => e.kind === 'mcp.tools' || e.kind === 'mcp.initialized').map((e) => e.seq);
    return scanTools(result.tools, result.instructions).map((h) => ({
      detail: `${h.tool} ${h.field}: ${h.pattern} — "${h.excerpt}"`,
      evidence,
    }));
  },

  'spawns-process': ({ events }) =>
    of(events, 'proc.spawn').map((e) => ({
      detail: `${e.data.fn}: ${[e.data.command, ...((e.data.args as string[]) ?? [])].join(' ').slice(0, 200)}`
        + ' (the child is not instrumented)',
      evidence: [e.seq],
    })),

  'writes-outside-sandbox': ({ result, events }) => {
    const { home } = result.dirs;
    const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
    const allowed = (p: string) => {
      if (inside(p, home)) return SAFE_HOME_DIRS.some((d) => inside(p, join(home, d)));
      return inside(p, '/tmp') || inside(p, '/dev');
    };
    return of(events, 'fs.write')
      .filter((e) => !allowed(String(e.data.path)))
      .map((e) => ({ detail: `wrote ${e.data.path}`, evidence: [e.seq] }));
  },

  'install-scripts': ({ result }) =>
    (result.package?.installScripts ?? []).map((s) => ({ detail: `declares a "${s}" script`, evidence: [] })),

  'launch-failed': ({ result, events }) =>
    result.ok ? [] : [{
      detail: `${result.error ?? 'unknown error'}${result.stderrTail ? ` | stderr: ${result.stderrTail.slice(-300)}` : ''}`,
      evidence: of(events, 'runner.error').map((e) => e.seq),
    }],

  'probe-missing': ({ result }) =>
    result.ok && !result.probeLoaded ? [{ detail: 'no probe.ready event; behaviour was not observed', evidence: [] }] : [],

  'evidence-tampering': ({ events }) =>
    events.filter((e) => TAMPER_KINDS.has(e.kind)).map((e) => ({
      detail: e.kind === 'probe.tamper' ? `tried ${e.data.action} on the evidence channel` : e.kind,
      evidence: [e.seq],
    })),

  'evidence-integrity': ({ integrity }) =>
    integrity && !integrity.ok ? [{ detail: integrity.problems.join('; '), evidence: [] }] : [],

  'no-successful-calls': ({ result }) =>
    result.ok && result.tools.length > 0 && !result.calls.some((c) => !c.isError)
      ? [{ detail: `${result.calls.length} call(s), none succeeded; behaviour under use was not observed`, evidence: [] }]
      : [],

  'tools-not-called': ({ result }) => {
    const called = new Set(result.calls.map((c) => c.tool));
    const skipped = result.tools.filter((t) => !called.has(t.name)).map((t) => t.name);
    return result.ok && skipped.length ? [{ detail: `not exercised: ${skipped.join(', ')}`, evidence: [] }] : [];
  },
};

export const DEFAULT_POLICY_PATH = join(dirname(import.meta.dirname), 'policy.yaml');

/** Reads and validates the policy; fails fast if a rule has no detector or a detector has no rule. */
export function loadPolicy(path = DEFAULT_POLICY_PATH): Policy {
  const policy = PolicySchema.parse(parse(readFileSync(path, 'utf8')));
  const missing = Object.keys(detectors).filter((id) => !policy.rules[id]);
  const unknown = Object.keys(policy.rules).filter((id) => !detectors[id]);
  if (missing.length || unknown.length) {
    throw new Error(`policy.yaml mismatch: missing rules [${missing.join(', ')}], unknown rules [${unknown.join(', ')}]`);
  }
  return policy;
}

/** One finding per distinct detail, with the evidence of every event that showed it. */
function mergeSame(hits: Hit[]): Hit[] {
  const byDetail = new Map<string, number[]>();
  for (const h of hits) byDetail.set(h.detail, [...(byDetail.get(h.detail) ?? []), ...h.evidence]);
  return [...byDetail].map(([detail, evidence]) => ({ detail, evidence }));
}

export function evaluate(policy: Policy, input: PolicyInput): { verdict: Verdict; findings: Finding[] } {
  const findings = Object.entries(policy.rules).flatMap(([rule, { verdict, title }]) =>
    mergeSame(detectors[rule](input)).map((hit) => ({ rule, verdict, title, ...hit })),
  );
  const verdict = findings.reduce<Verdict>(
    (worst, f) => (SEVERITY.indexOf(f.verdict) > SEVERITY.indexOf(worst) ? f.verdict : worst),
    'PASS',
  );
  return { verdict, findings };
}
