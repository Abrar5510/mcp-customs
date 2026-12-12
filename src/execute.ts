import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChainedEvent } from './events.ts';
import type { Sandbox } from './providers/sandbox.ts';
import type { Call, Job, RunResult } from './runner/runner.ts';

export const ROOT = resolve(import.meta.dirname, '..');
export const RUNNER_BUNDLE = join(ROOT, 'dist', 'runner.cjs');
const REMOTE = '/tmp/customs';
const RUN_TIMEOUT_MS = 5 * 60_000;

/** What to inspect, as seen from this machine. */
export type InspectTarget = { kind: 'file'; path: string } | { kind: 'npm'; spec: string };

/** Uploads the runner (and a local target), runs it in the sandbox, and brings back the evidence. */
export async function runInSandbox(
  sb: Sandbox,
  target: InspectTarget,
  opts: { calls?: Call[]; localOut: string },
): Promise<{ result: RunResult; events: ChainedEvent[] }> {
  await must(sb.exec(['mkdir', '-p', `${REMOTE}/w`]), 'prepare sandbox');
  await sb.upload(RUNNER_BUNDLE, `${REMOTE}/runner.cjs`);

  let job: Job;
  if (target.kind === 'file') {
    await sb.upload(target.path, `${REMOTE}/target.mjs`);
    job = { target: { kind: 'path', entry: `${REMOTE}/target.mjs` }, workDir: `${REMOTE}/w`, calls: opts.calls };
  } else {
    job = { target: { kind: 'npm', spec: target.spec }, workDir: `${REMOTE}/w`, calls: opts.calls };
  }
  const jobFile = join(mkdtempSync(join(tmpdir(), 'customs-job-')), 'job.json');
  writeFileSync(jobFile, JSON.stringify(job));
  await sb.upload(jobFile, `${REMOTE}/w/job.json`);

  await must(sb.exec(['node', `${REMOTE}/runner.cjs`, `${REMOTE}/w/job.json`], { timeoutMs: RUN_TIMEOUT_MS }), 'runner');
  await sb.download(`${REMOTE}/w/out`, opts.localOut);

  const result = JSON.parse(readFileSync(join(opts.localOut, 'result.json'), 'utf8')) as RunResult;
  const events = readFileSync(join(opts.localOut, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ChainedEvent);
  return { result, events };
}

async function must(p: ReturnType<Sandbox['exec']>, step: string): Promise<void> {
  const r = await p;
  if (r.code !== 0) throw new Error(`${step} failed in sandbox (exit ${r.code}): ${r.stderr.slice(-1000)}`);
}
