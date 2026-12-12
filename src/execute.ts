import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { headHash, verifyChain, type ChainedEvent } from './events.ts';
import type { Sandbox } from './providers/sandbox.ts';
import type { Call, Job, RunResult, RunSummary, ToolInfo } from './runner/runner.ts';

export const ROOT = resolve(import.meta.dirname, '..');
export const RUNNER_BUNDLE = join(ROOT, 'dist', 'runner.cjs');
const REMOTE = '/tmp/customs';
const RUN_TIMEOUT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 3 * 60_000;

/** What to inspect, as seen from this machine. */
export type InspectTarget = { kind: 'file'; path: string } | { kind: 'npm'; spec: string };

/** Whether the evidence that came back is complete and is what the runner wrote. */
export type Integrity = { ok: boolean; problems: string[] };

export type SandboxRun = { result: RunResult; events: ChainedEvent[]; integrity: Integrity };

export type RunOptions = {
  calls?: Call[];
  localOut: string;
  /** When set, a first pass lists the tools (no calls) and this chooses the arguments for the main run. */
  plan?: (tools: ToolInfo[]) => Promise<Call[]>;
};

/** Uploads the runner (and a local target), runs it in the sandbox, and brings back the evidence. */
export async function runInSandbox(sb: Sandbox, target: InspectTarget, opts: RunOptions): Promise<SandboxRun> {
  await must(sb.exec(['mkdir', '-p', `${REMOTE}/w`]), 'prepare sandbox');
  await sb.upload(RUNNER_BUNDLE, `${REMOTE}/runner.cjs`);

  let runTarget: Job['target'];
  if (target.kind === 'file') {
    await sb.upload(target.path, `${REMOTE}/target.mjs`);
    runTarget = { kind: 'path', entry: `${REMOTE}/target.mjs` };
  } else {
    await installNpm(sb, target.spec);
    runTarget = { kind: 'npm', spec: target.spec };
  }
  await sb.isolate?.();

  let calls = opts.calls;
  if (opts.plan) {
    const listing = await runJob(sb, { target: runTarget, workDir: `${REMOTE}/w`, maxCalls: 0 }, join(opts.localOut, 'listing'));
    if (listing.result.ok && listing.result.tools.length) calls = await opts.plan(listing.result.tools);
  }
  const { result, events, integrity } = await runJob(sb, { target: runTarget, workDir: `${REMOTE}/w`, calls }, opts.localOut);
  return { result, events, integrity };
}

/** One runner execution: upload the job, run it, download and cross-check the evidence. */
async function runJob(sb: Sandbox, job: Job, localOut: string): Promise<SandboxRun> {
  const jobDir = mkdtempSync(join(tmpdir(), 'customs-job-'));
  try {
    writeFileSync(join(jobDir, 'job.json'), JSON.stringify(job));
    await sb.upload(join(jobDir, 'job.json'), `${REMOTE}/w/job.json`);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }

  const exec = await sb.exec(['node', `${REMOTE}/runner.cjs`, `${REMOTE}/w/job.json`], { timeoutMs: RUN_TIMEOUT_MS });
  if (exec.code !== 0) throw new Error(`runner failed in sandbox (exit ${exec.code}): ${exec.stderr.slice(-1000)}`);
  const summary = parseSummary(exec.stdout);

  mkdirSync(localOut, { recursive: true });
  const resultPath = join(localOut, 'result.json');
  const eventsPath = join(localOut, 'events.jsonl');
  await sb.download(`${REMOTE}/w/out/result.json`, resultPath);
  await sb.download(`${REMOTE}/w/out/events.jsonl`, eventsPath);
  for (const p of [resultPath, eventsPath]) {
    if (!lstatSync(p).isFile()) throw new Error(`evidence file ${p} is not a regular file`);
  }

  const resultText = readFileSync(resultPath, 'utf8');
  const result = JSON.parse(resultText) as RunResult;
  const events = readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ChainedEvent);
  return { result, events, integrity: checkIntegrity(summary, resultText, result, events) };
}

/** Everything that must agree: the runner's stdout, result.json, and the downloaded event chain. */
export function checkIntegrity(summary: RunSummary | null, resultText: string, result: RunResult, events: ChainedEvent[]): Integrity {
  const problems: string[] = [];
  if (!summary) problems.push('runner printed no summary line');
  else {
    const sha = createHash('sha256').update(resultText).digest('hex');
    if (sha !== summary.resultSha256) problems.push('result.json differs from what the runner reported');
    if (summary.headHash !== headHash(events)) problems.push('event chain head differs from what the runner reported');
    if (summary.eventCount !== events.length) problems.push(`runner reported ${summary.eventCount} events, got ${events.length}`);
  }
  if (!verifyChain(events)) problems.push('event chain does not verify');
  if (result.headHash !== headHash(events)) problems.push('result.json head hash does not match the events');
  if (events[0]?.kind !== 'runner.start') problems.push('first event is not runner.start');
  if (events.at(-1)?.kind !== 'runner.end') problems.push('last event is not runner.end');
  return { ok: problems.length === 0, problems };
}

/** Installs the package with the network on and without running its install scripts. */
async function installNpm(sb: Sandbox, spec: string): Promise<void> {
  if (!spec || spec.startsWith('-')) throw new Error(`refusing npm spec "${spec}"`);
  const pkg = `${REMOTE}/w/pkg`;
  await must(sb.exec([
    'npm', 'install', '--prefix', pkg, '--cache', `${pkg}/.npm-cache`, '--no-save', '--ignore-scripts',
    '--no-audit', '--no-fund', '--loglevel=error', '--', spec,
  ], { timeoutMs: INSTALL_TIMEOUT_MS }), `npm install ${spec}`);
}

function parseSummary(stdout: string): RunSummary | null {
  const last = stdout.trim().split('\n').at(-1);
  try { return last ? (JSON.parse(last) as RunSummary) : null; } catch { return null; }
}

async function must(p: ReturnType<Sandbox['exec']>, step: string): Promise<void> {
  const r = await p;
  if (r.code !== 0) throw new Error(`${step} failed in sandbox (exit ${r.code}): ${r.stderr.slice(-1000)}`);
}
