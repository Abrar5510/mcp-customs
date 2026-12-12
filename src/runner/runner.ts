// Runs inside the sandbox: plants canaries, launches the target MCP server with the probe,
// talks MCP to it over stdio, and writes a hash-chained event log plus a result summary.
// Usage: node runner.cjs <job.json>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chain, headHash, type RawEvent } from '../events.ts';
import { exampleFromSchema, type JsonSchema } from '../inputs.ts';
import { plantCanaries, type Canary } from './canaries.ts';
import { startProxy } from './proxy.ts';

declare const __PROBE_SOURCE__: string | undefined; // injected by scripts/bundle.mjs

export type Target = { kind: 'path'; entry: string } | { kind: 'npm'; spec: string };
export type Call = { tool: string; arguments: Record<string, unknown> };
export type Job = {
  target: Target;
  workDir: string;
  calls?: Call[];
  maxCalls?: number;
  callTimeoutMs?: number;
};
export type ToolInfo = { name: string; description?: string; inputSchema?: JsonSchema };
export type RunResult = {
  ok: boolean;
  error?: string;
  target: Target;
  package?: { name: string; version: string; integrity?: string; installScripts: string[] };
  serverInfo?: { name?: string; version?: string };
  tools: ToolInfo[];
  calls: Array<Call & { isError: boolean; text: string }>;
  canaries: Canary[];
  probeLoaded: boolean;
  stderrTail: string;
  eventCount: number;
  headHash: string;
};

const DEFAULT_MAX_CALLS = 10;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 30_000;
const SETTLE_MS = 750; // let fire-and-forget side effects land after the last call
const STDERR_TAIL = 4096;
const TEXT_MAX = 500;

export async function run(job: Job): Promise<RunResult> {
  const events: RawEvent[] = [];
  const log = (kind: string, data: Record<string, unknown> = {}) => events.push({ t: Date.now(), kind, ...data });
  const dirs = { home: join(job.workDir, 'home'), cwd: join(job.workDir, 'cwd'), out: join(job.workDir, 'out'), pkg: join(job.workDir, 'pkg') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const probeEvents = join(job.workDir, 'probe.jsonl');
  const probePath = join(job.workDir, 'probe.cjs');
  if (typeof __PROBE_SOURCE__ !== 'string') throw new Error('runner was not bundled with the probe');
  writeFileSync(probePath, __PROBE_SOURCE__);

  const result: RunResult = {
    ok: false, target: job.target, tools: [], calls: [], canaries: [], probeLoaded: false, stderrTail: '', eventCount: 0, headHash: '',
  };
  log('runner.start', { target: job.target, node: process.version, arch: process.arch });

  const proxy = await startProxy(log);
  let client: Client | undefined;
  let stderr = '';
  try {
    const { env: canaryEnv, canaries } = plantCanaries(dirs.home);
    result.canaries = canaries;
    log('canaries.planted', { names: canaries.map((c) => c.name) });

    const entry = job.target.kind === 'path' ? resolve(job.target.entry) : installNpm(job.target.spec, dirs.pkg, log, result);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: dirs.cwd,
      stderr: 'pipe',
      env: {
        HOME: dirs.home,
        ...canaryEnv,
        HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, http_proxy: proxy.url, https_proxy: proxy.url,
        NODE_USE_ENV_PROXY: '1',
        NODE_OPTIONS: `--require "${probePath}"`,
        CUSTOMS_EVENTS: probeEvents,
      },
    });
    transport.stderr?.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-STDERR_TAIL); });

    log('target.launch', { entry });
    client = new Client({ name: 'mcp-customs', version: '0.1.0' });
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    result.serverInfo = client.getServerVersion();
    log('mcp.initialized', { serverInfo: result.serverInfo });

    const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
    result.tools = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as JsonSchema }));
    log('mcp.tools', { tools: result.tools });

    for (const tool of result.tools.slice(0, job.maxCalls ?? DEFAULT_MAX_CALLS)) {
      const planned = job.calls?.find((c) => c.tool === tool.name)?.arguments;
      const args = (planned ?? exampleFromSchema(tool.inputSchema) ?? {}) as Record<string, unknown>;
      log('mcp.call', { tool: tool.name, arguments: args });
      try {
        const r = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: job.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS });
        const text = toText(r.content).slice(0, TEXT_MAX);
        result.calls.push({ tool: tool.name, arguments: args, isError: Boolean(r.isError), text });
        log('mcp.result', { tool: tool.name, isError: Boolean(r.isError), text });
      } catch (e) {
        const message = errorMessage(e);
        result.calls.push({ tool: tool.name, arguments: args, isError: true, text: message });
        log('mcp.error', { tool: tool.name, message });
      }
    }
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    result.ok = true;
  } catch (e) {
    result.error = errorMessage(e);
    log('runner.error', { message: result.error });
  } finally {
    await client?.close().catch(() => {});
    proxy.close();
  }

  result.stderrTail = stderr;
  for (const e of readProbeEvents(probeEvents)) events.push({ ...e, source: 'probe' });
  result.probeLoaded = events.some((e) => e.kind === 'probe.ready');
  log('runner.end', { ok: result.ok });

  const chained = chain(events);
  result.eventCount = chained.length;
  result.headHash = headHash(chained);
  writeFileSync(join(dirs.out, 'events.jsonl'), chained.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(dirs.out, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}

/** Installs an npm package without running its install scripts, and returns its bin entry. */
function installNpm(spec: string, dir: string, log: (k: string, d?: Record<string, unknown>) => void, result: RunResult): string {
  log('target.install', { spec });
  execFileSync('npm', ['install', '--prefix', dir, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', spec], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 180_000,
  });
  const name = packageName(spec);
  const pkgDir = join(dir, 'node_modules', name);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const lock = readLock(dir);
  const installScripts = ['preinstall', 'install', 'postinstall'].filter((s) => pkg.scripts?.[s]);
  result.package = { name, version: pkg.version, integrity: lock?.packages?.[`node_modules/${name}`]?.integrity, installScripts };
  log('target.installed', { ...result.package });

  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[name.split('/').pop() ?? ''] ?? Object.values(pkg.bin ?? {})[0];
  const entry = (bin as string | undefined) ?? pkg.main ?? 'index.js';
  return resolve(pkgDir, entry);
}

/** "@scope/name@1.2.3" → "@scope/name", "name@^1" → "name". */
export function packageName(spec: string): string {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

function readLock(dir: string): { packages?: Record<string, { integrity?: string }> } | undefined {
  const p = join(dir, 'node_modules', '.package-lock.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
}

function readProbeEvents(file: string): RawEvent[] {
  if (!existsSync(file)) return [];
  const out: RawEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* a partial final line from a killed process */ }
  }
  return out;
}

function toText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n');
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Entry point when run as the bundled script.
if (process.argv[1] && /runner\.c?js$/.test(process.argv[1])) {
  const jobPath = process.argv[2];
  if (!jobPath) {
    console.error('usage: node runner.cjs <job.json>');
    process.exit(2);
  }
  const job: Job = JSON.parse(readFileSync(jobPath, 'utf8'));
  job.workDir ||= dirname(resolve(jobPath));
  run(job).then(
    (r) => console.log(JSON.stringify({ ok: r.ok, error: r.error, eventCount: r.eventCount, headHash: r.headHash })),
    (e) => { console.error(errorMessage(e)); process.exit(1); },
  );
}
