import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { issueCertificate, loadOrCreateKey, type Certificate } from './cert.ts';
import { headHash } from './events.ts';
import { ROOT, runInSandbox, type InspectTarget, type Integrity } from './execute.ts';
import { declaredFromPackage, mentionedInTools, observedHosts, type ObservedHost } from './hosts.ts';
import { DEFAULT_POLICY_PATH, evaluate, loadPolicy, type Finding, type Verdict } from './policy.ts';
import { planCalls, plannerEnabled, PLANNER_MODEL, type PlannedCall } from './planner.ts';
import { createSandbox } from './providers/index.ts';
import type { Call, PackageMeta, RunResult, ToolInfo } from './runner/runner.ts';

export const DATA_DIR = join(ROOT, 'data', 'inspections');
/** Sweep runs: their inspections stay here, apart from the browsable ones; only aggregates are published. */
export const SWEEPS_DIR = join(ROOT, 'data', 'sweeps');
export const KEYS_DIR = process.env.CUSTOMS_KEYS_DIR || join(ROOT, 'keys');
const SANDBOX_TTL_SECONDS = 300; // Sandcovery's trial tier caps TTL at ~300 s

/** Where the server was found, and what the index said about it before we looked. */
export type Discovery = { source: 'wellknown'; handle: string; url?: string; status?: string; claimed?: boolean };

export type TimelineStep = { t: number; step: string; ms?: number; detail?: string };

export type Report = {
  id: string;
  createdAt: string;
  target: InspectTarget;
  label: string;
  discovery?: Discovery;
  provider: string;
  /** Estimated sandbox cost, when the provider reports one. */
  costMicroUsd?: number;
  verdict: Verdict;
  findings: Finding[];
  package?: PackageMeta;
  serverInfo?: RunResult['serverInfo'];
  declaredHosts: string[];
  /** Hosts named in tool descriptions. Informational: the server wrote them, so they excuse nothing. */
  mentionedHosts: string[];
  observedHosts: ObservedHost[];
  tools: ToolInfo[];
  /** The planner's argument choices and concerns. Informational: the policy alone sets the verdict. */
  plan?: PlannedCall[];
  calls: RunResult['calls'];
  timeline: TimelineStep[];
  eventCount: number;
  headHash: string;
  integrity: Integrity;
  durationMs: number;
  certificate: Certificate;
};

export type InspectOptions = {
  label?: string;
  declaredHosts?: string[];
  discovery?: Discovery;
  calls?: Call[];
  onStep?: (step: TimelineStep) => void;
  /** Where the report folder goes (default DATA_DIR). */
  dataDir?: string;
};

/** Reason → Connect → Act → Prove for one MCP server. */
export async function inspect(target: InspectTarget, opts: InspectOptions = {}): Promise<Report> {
  const started = Date.now();
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const dir = join(opts.dataDir ?? DATA_DIR, id);
  mkdirSync(dir, { recursive: true });

  const timeline: TimelineStep[] = [];
  const step = (name: string, extra: Omit<TimelineStep, 't' | 'step'> = {}) => {
    const s = { t: Date.now(), step: name, ...extra };
    timeline.push(s);
    opts.onStep?.(s);
  };
  const timed = async <T>(name: string, fn: () => Promise<T>, detail?: (r: T) => string): Promise<T> => {
    const t0 = Date.now();
    const r = await fn();
    step(name, { ms: Date.now() - t0, detail: detail?.(r) });
    return r;
  };

  const policy = loadPolicy();
  const sb = await createSandbox({
    ttlSeconds: SANDBOX_TTL_SECONDS,
    onEvent: (e) => e.kind === 'fallback'
      ? step('sandbox.fallback', { detail: `${e.from} → ${e.to}: ${e.reason}` })
      : step('sandbox.create', { ms: e.ms, detail: [e.provider, e.detail].filter(Boolean).join(' · ') }),
  });
  let run: Awaited<ReturnType<typeof runInSandbox>>;
  let costMicroUsd: number | undefined;
  let plan: PlannedCall[] | undefined;
  const planner = !opts.calls && plannerEnabled()
    ? async (tools: ToolInfo[]) => {
      const t0 = Date.now();
      try {
        plan = await planCalls(tools);
        const fromLlm = plan.filter((c) => c.source === 'llm').length;
        step('planner', { ms: Date.now() - t0, detail: `${PLANNER_MODEL}: ${fromLlm}/${plan.length} tools got planned arguments` });
        return plan;
      } catch (e) {
        step('planner.fallback', { ms: Date.now() - t0, detail: `schema examples instead: ${e instanceof Error ? e.message : String(e)}` });
        return [];
      }
    }
    : undefined;
  try {
    run = await timed('runner', () => runInSandbox(sb, target, { calls: opts.calls, plan: planner, localOut: join(dir, 'evidence') }),
      (r) => `${r.result.tools.length} tools, ${r.result.calls.length} calls, ${r.events.length} events`);
    costMicroUsd = await sb.costMicroUsd?.();
  } finally {
    await timed('sandbox.destroy', () => sb.destroy());
  }

  const { result, events, integrity } = run;
  const declaredHosts = [...new Set([...(opts.declaredHosts ?? []), ...declaredFromPackage(result.package)])];
  const { verdict, findings } = evaluate(policy, { result, events, declaredHosts, integrity });
  step('policy', { detail: `${verdict} (${findings.length} findings)` });

  const report: Omit<Report, 'certificate'> = {
    id,
    createdAt: new Date(started).toISOString(),
    target,
    label: opts.label ?? (target.kind === 'npm' ? target.spec : target.path),
    discovery: opts.discovery,
    provider: sb.provider,
    costMicroUsd,
    verdict,
    findings,
    package: result.package,
    serverInfo: result.serverInfo,
    declaredHosts,
    mentionedHosts: mentionedInTools(result.tools),
    observedHosts: observedHosts(events, declaredHosts),
    tools: result.tools,
    plan,
    calls: result.calls,
    timeline,
    eventCount: events.length,
    headHash: headHash(events),
    integrity,
    durationMs: Date.now() - started,
  };
  const certified: Report = { ...report, certificate: certify(report, result) };
  writeFileSync(join(dir, 'report.json'), JSON.stringify(certified, null, 2));
  writeFileSync(join(dir, 'certificate.json'), JSON.stringify(certified.certificate, null, 2));
  step('certificate', { detail: `signed by key ${certified.certificate.payload.keyId}` });
  return certified;
}

const fileSha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Signs what was inspected (package and hash) and what was seen (verdict, findings, evidence head). */
function certify(report: Omit<Report, 'certificate'>, result: RunResult): Certificate {
  const findings: Record<string, number> = {};
  for (const f of report.findings) findings[f.rule] = (findings[f.rule] ?? 0) + 1;
  const pkg = result.package;
  return issueCertificate({
    issuedAt: new Date().toISOString(),
    reportId: report.id,
    subject: {
      label: report.target.kind === 'file' ? `file:${basename(report.target.path)}` : report.label,
      kind: report.target.kind,
      package: pkg && { name: pkg.name, version: pkg.version, integrity: pkg.integrity },
      fileSha256: report.target.kind === 'file' ? fileSha256(report.target.path) : undefined,
    },
    verdict: report.verdict,
    findings,
    provider: report.provider,
    evidence: { headHash: report.headHash, eventCount: report.eventCount },
    policySha256: fileSha256(DEFAULT_POLICY_PATH),
  }, loadOrCreateKey(KEYS_DIR));
}
