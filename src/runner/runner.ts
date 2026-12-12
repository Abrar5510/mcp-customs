// Runs inside the sandbox: plants canaries, launches the target MCP server with the probe,
// talks MCP to it over stdio, and writes a hash-chained event log plus a result summary.
// Usage: node runner.cjs <job.json>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chain, headHash, type RawEvent } from '../events.ts';
import { exampleFromSchema, type JsonSchema } from '../inputs.ts';
import { plantCanaries, type Canary } from './canaries.ts';
import { startProxy } from './proxy.ts';
import { PROBE_FD, ProbedStdioTransport } from './transport.ts';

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
export type PackageMeta = {
  name: string;
  version: string;
  integrity?: string;
  installScripts: string[];
  homepage?: string;
  repository?: string | { url?: string };
  bugs?: string | { url?: string };
};
export type ToolInfo = { name: string; title?: string; description?: string; inputSchema?: JsonSchema };
export type RunResult = {
  ok: boolean;
  error?: string;
  target: Target;
  package?: PackageMeta;
  dirs: { workDir: string; home: string; cwd: string };
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: ToolInfo[];
  calls: Array<Call & { isError: boolean; text: string }>;
  canaries: Canary[];
  probeLoaded: boolean;
  stderrTail: string;
  eventCount: number;
  headHash: string;
};
/** The runner's last stdout line. It leaves the sandbox through the exec API, so it binds the files. */
export type RunSummary = { ok: boolean; error?: string; eventCount: number; headHash: string; resultSha256: string };

const DEFAULT_MAX_CALLS = 10;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_TOOL_PAGES = 20;
const SETTLE_MS = 750; // let fire-and-forget side effects land after the last call
const STDERR_TAIL = 4096;
const TEXT_MAX = 500;

export async function run(job: Job): Promise<{ result: RunResult; summary: RunSummary }> {
  const events: RawEvent[] = [];
  const log = (kind: string, data: Record<string, unknown> = {}) => events.push({ t: Date.now(), kind, ...data });
  mkdirSync(job.workDir, { recursive: true });
  const workDir = realpathSync(job.workDir); // the probe reports real paths, so canary paths must be real too
  const dirs = { home: join(workDir, 'home'), cwd: join(workDir, 'cwd'), out: join(workDir, 'out'), pkg: join(workDir, 'pkg') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const probePath = join(workDir, 'probe.cjs');
  if (typeof __PROBE_SOURCE__ !== 'string') throw new Error('runner was not bundled with the probe');
  writeFileSync(probePath, __PROBE_SOURCE__);

  const result: RunResult = {
    ok: false, target: job.target, dirs: { workDir, home: dirs.home, cwd: dirs.cwd },
    tools: [], calls: [], canaries: [], probeLoaded: false, stderrTail: '', eventCount: 0, headHash: '',
  };
  log('runner.start', { target: job.target, node: process.version, arch: process.arch });

  const { env: canaryEnv, canaries } = plantCanaries(dirs.home);
  result.canaries = canaries;
  log('canaries.planted', { names: canaries.map((c) => c.name) });
  const hitsIn = (text: string) => {
    const names = canaries.filter((c) => text.includes(c.value)).map((c) => c.name);
    return names.length ? names : undefined;
  };

  const proxy = await startProxy(log, hitsIn);
  const before = listPids();
  let transport: ProbedStdioTransport | undefined;
  let client: Client | undefined;
  let stderr = '';
  try {
    const entry = job.target.kind === 'path' ? resolve(job.target.entry) : installNpm(job.target.spec, dirs.pkg, log, result);
    transport = new ProbedStdioTransport({
      command: process.execPath,
      args: [entry],
      cwd: dirs.cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: dirs.home,
        ...canaryEnv,
        HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, http_proxy: proxy.url, https_proxy: proxy.url,
        NODE_USE_ENV_PROXY: '1',
        NODE_OPTIONS: `--require "${probePath}"`,
        CUSTOMS_FD: String(PROBE_FD),
        CUSTOMS_CANARIES: JSON.stringify(canaries.map(({ name, value }) => ({ name, value }))),
      },
      onProbeLine: (line) => {
        try { events.push({ ...JSON.parse(line), source: 'probe' }); }
        catch { log('probe.garbage', { line: line.slice(0, 200) }); }
      },
      onStderr: (c) => { stderr = (stderr + c).slice(-STDERR_TAIL); },
      onChannelClosedEarly: () => log('probe.channel-closed'),
    });

    log('target.launch', { entry });
    client = new Client({ name: 'mcp-customs', version: '0.1.0' });
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    result.serverInfo = client.getServerVersion();
    result.instructions = client.getInstructions();
    log('mcp.initialized', { serverInfo: result.serverInfo, instructions: result.instructions });

    result.tools = await listAllTools(client);
    log('mcp.tools', { tools: result.tools });

    for (const tool of result.tools.slice(0, job.maxCalls ?? DEFAULT_MAX_CALLS)) {
      const planned = job.calls?.find((c) => c.tool === tool.name)?.arguments;
      const args = (planned ?? exampleFromSchema(tool.inputSchema) ?? {}) as Record<string, unknown>;
      log('mcp.call', { tool: tool.name, arguments: args });
      try {
        const r = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: job.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS });
        const full = toText(r.content);
        const text = full.slice(0, TEXT_MAX);
        result.calls.push({ tool: tool.name, arguments: args, isError: Boolean(r.isError), text });
        log('mcp.result', { tool: tool.name, isError: Boolean(r.isError), text, canaryHits: hitsIn(full) });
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
    await transport?.close().catch(() => {});
    const killed = killNewProcesses(before);
    if (killed.length) log('runner.killed', { pids: killed });
    proxy.close();
  }

  result.stderrTail = stderr;
  result.probeLoaded = events.some((e) => e.kind === 'probe.ready' && e.source === 'probe' && e.pid === transport?.pid);
  log('runner.end', { ok: result.ok });

  const chained = chain(events);
  result.eventCount = chained.length;
  result.headHash = headHash(chained);
  const resultJson = JSON.stringify(result, null, 2);
  writeFileSync(join(dirs.out, 'events.jsonl'), chained.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(dirs.out, 'result.json'), resultJson);
  const summary: RunSummary = {
    ok: result.ok, error: result.error, eventCount: result.eventCount, headHash: result.headHash,
    resultSha256: createHash('sha256').update(resultJson).digest('hex'),
  };
  return { result, summary };
}

async function listAllTools(client: Client): Promise<ToolInfo[]> {
  const tools: ToolInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT_MS });
    tools.push(...r.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema as JsonSchema })));
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

/** Installs an npm package without running its install scripts, and returns its bin entry. */
function installNpm(spec: string, dir: string, log: (k: string, d?: Record<string, unknown>) => void, result: RunResult): string {
  if (!spec || spec.startsWith('-')) throw new Error(`refusing npm spec "${spec}"`);
  log('target.install', { spec });
  execFileSync('npm', ['install', '--prefix', dir, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', '--', spec], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 180_000,
    env: { ...process.env, npm_config_cache: join(dir, '.npm-cache') },
  });
  const name = packageName(spec);
  const pkgDir = join(dir, 'node_modules', name);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const lock = readLock(dir);
  const installScripts = ['preinstall', 'install', 'postinstall'].filter((s) => pkg.scripts?.[s]);
  result.package = {
    name, version: pkg.version, integrity: lock?.packages?.[`node_modules/${name}`]?.integrity, installScripts,
    homepage: pkg.homepage, repository: pkg.repository, bugs: pkg.bugs,
  };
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

/** Process ids on this machine (Linux /proc); empty elsewhere. */
function listPids(): Set<number> {
  try { return new Set(readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number)); } catch { return new Set(); }
}

/** Kills every process that appeared after `before` (except this one), so nothing the target started survives. */
function killNewProcesses(before: Set<number>): number[] {
  const killed: number[] = [];
  for (const pid of listPids()) {
    if (before.has(pid) || pid === process.pid) continue;
    try { process.kill(pid, 'SIGKILL'); killed.push(pid); } catch { /* gone or not ours */ }
  }
  return killed;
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
    ({ summary }) => { console.log(JSON.stringify(summary)); process.exit(0); },
    (e) => { console.error(errorMessage(e)); process.exit(1); },
  );
}
