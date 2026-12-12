#!/usr/bin/env node
// customs inspect <fixture:NAME | npm:SPEC | wellknown:HANDLE> [--expect PASS,REVIEW] [--json]
// customs resolve "<need>"
// customs sweep [--top N] [--concurrency C] [--specs candidates.json] [--live]
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT } from './execute.ts';
import { trustedIssuer, verifyCertificate, type Certificate } from './cert.ts';
import type { ChainedEvent } from './events.ts';
import { inspect, KEYS_DIR, SWEEPS_DIR, type Report } from './inspect.ts';
import { JOB_LIMITS } from './jobs.ts';
import { aggregate, runSweep, sweepCandidates, type SweepItem } from './sweep.ts';
import { bundle, resolveTarget } from './targets.ts';
import { resolveNeed } from './wellknown.ts';

const USAGE = `usage:
  customs inspect fixture:<name> | npm:<package[@version]> | wellknown:<handle> [--expect PASS,REVIEW] [--json]
  customs resolve "<need>"        find candidate MCP servers (Wellknown + npm)
  customs sweep [--top 50] [--concurrency 3] [--specs <candidates.json>] [--live]
                                  inspect many published servers; publishes aggregates only.
                                  Local Docker and no LLM unless --live (which may spend Sandcovery/Anthropic credit)
  customs verify <certificate.json> [--events <events.jsonl>]
  customs serve [port]            web app (default port: $PORT or 8787)
  customs mcp                     MCP server on stdio (tools: customs_inspect, customs_verify)
  exit code without --expect: PASS 0, REVIEW 3, INCONCLUSIVE 4, BLOCK 5`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      expect: { type: 'string' }, json: { type: 'boolean', default: false }, events: { type: 'string' },
      top: { type: 'string' }, concurrency: { type: 'string' }, specs: { type: 'string' }, live: { type: 'boolean', default: false },
    },
  });
  const [command, spec] = positionals;
  const envFile = join(ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (command === 'mcp') {
    await (await import('./mcp-server.ts')).startMcpServer();
    return new Promise<number>(() => {}); // runs until the client disconnects
  }
  if (command === 'serve') {
    (await import('./web.ts')).startServer(Number(spec || process.env.PORT || DEFAULT_PORT));
    return new Promise<number>(() => {}); // runs until stopped
  }
  if (command === 'sweep') return sweepCommand(values);
  if (!['inspect', 'resolve', 'verify'].includes(command) || !spec) {
    console.error(USAGE);
    return 2;
  }
  if (command === 'resolve') return resolveCommand(spec, values.json);
  if (command === 'verify') return verifyCommand(spec, values.events);

  bundle('inherit');
  const { target, declaredHosts, discovery } = await resolveTarget(spec);
  const report = await inspect(target, {
    label: spec,
    declaredHosts,
    discovery,
    onStep: values.json ? undefined : (s) => console.error(`  · ${s.step}${s.ms !== undefined ? ` ${s.ms}ms` : ''}${s.detail ? `  ${s.detail}` : ''}`),
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : summary(report));

  const expected = values.expect?.split(',').map((v) => v.trim().toUpperCase());
  if (expected && !expected.includes(report.verdict)) {
    console.error(`expected ${expected.join(' or ')}, got ${report.verdict}`);
    return 1;
  }
  // Without --expect, the exit code is the gate: PASS 0, REVIEW 3, INCONCLUSIVE 4, BLOCK 5.
  return expected ? 0 : EXIT_CODES[report.verdict];
}

const DEFAULT_PORT = 8787;
const EXIT_CODES: Record<Report['verdict'], number> = { PASS: 0, REVIEW: 3, INCONCLUSIVE: 4, BLOCK: 5 };

const NO_PAID_KEYS = { SANDCOVERY_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };

/** A candidates.json from an earlier sweep: { source, specs: string[] }. */
function readSpecs(file: string): { source: string; specs: string[] } {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { source?: unknown; specs?: unknown };
  if (!Array.isArray(raw.specs) || !raw.specs.every((s) => typeof s === 'string' && s.length > 0)) {
    throw new Error(`${file}: "specs" must be an array of non-empty strings`);
  }
  return { source: typeof raw.source === 'string' ? raw.source.slice(0, 80) : 'specs file', specs: raw.specs };
}

async function sweepCommand(v: { top?: string; concurrency?: string; specs?: string; live?: boolean }): Promise<number> {
  if (!v.live) Object.assign(process.env, NO_PAID_KEYS); // a sweep is many runs: never spend credit by accident
  const top = positiveInt(v.top, v.specs ? Number.MAX_SAFE_INTEGER : 50);
  const concurrency = positiveInt(v.concurrency, 3);
  const picked = v.specs ? readSpecs(v.specs) : await sweepCandidates(top);
  const specs = picked.specs.slice(0, top);
  bundle('inherit');

  const startedAt = new Date().toISOString();
  const dir = join(SWEEPS_DIR, startedAt.replace(/[:.]/g, '-'));
  mkdirSync(join(dir, 'inspections'), { recursive: true });
  writeFileSync(join(dir, 'candidates.json'), JSON.stringify({ source: picked.source, specs }, null, 2));
  console.error(`sweep: ${specs.length} servers from ${picked.source}, ${concurrency} at a time → ${dir}`);

  const items: SweepItem[] = [];
  const stats = () => aggregate(items, { source: picked.source, startedAt });
  await runSweep(specs, {
    concurrency,
    timeoutMs: JOB_LIMITS.timeoutMs,
    inspectOne: async (spec) => {
      const { target, declaredHosts, discovery } = await resolveTarget(spec);
      return inspect(target, { label: spec, declaredHosts, discovery, dataDir: join(dir, 'inspections') });
    },
    onItem: (item) => { // saved as it goes, so a crash keeps what finished
      items.push(item);
      appendFileSync(join(dir, 'items.jsonl'), `${JSON.stringify(item)}\n`);
      writeFileSync(join(dir, 'stats.json'), JSON.stringify(stats(), null, 2));
      console.error(`[${items.length}/${specs.length}] ${item.verdict.padEnd(12)} ${item.spec}${item.reason ? ` (${item.reason})` : ''}  ${(item.durationMs / 1000).toFixed(1)}s`);
    },
  });
  console.log(JSON.stringify(stats(), null, 2));
  return 0;
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`expected a positive whole number, got "${value}"`);
  return n;
}

function verifyCommand(certPath: string, eventsPath?: string): number {
  const cert = JSON.parse(readFileSync(certPath, 'utf8')) as Certificate;
  const events = eventsPath
    ? readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ChainedEvent)
    : undefined;
  const trusted = trustedIssuer(KEYS_DIR);
  const r = verifyCertificate(cert, { trustedKeyId: trusted, events });
  const p = cert.payload;
  console.log(`${r.valid ? 'VALID' : 'INVALID'}  ${p?.subject?.label} → ${p?.verdict}  (key ${p?.keyId}${trusted ? '' : ', no local issuer key to trust'}${events ? ', event log checked' : ''})`);
  for (const problem of r.problems) console.log(`  ✗ ${problem}`);
  return r.valid ? 0 : 1;
}

async function resolveCommand(need: string, json: boolean): Promise<number> {
  const r = await resolveNeed(need, { apiKey: process.env.WELLKNOWN_API_KEY });
  if (json) { console.log(JSON.stringify(r, null, 2)); return 0; }
  console.log(`sources: wellknown ${r.sources.wellknown}, npm ${r.sources.npm}`);
  for (const c of r.candidates) {
    const how = c.npm ? `customs inspect ${c.handle ? `wellknown:${c.handle}` : `npm:${c.npm}`}` : `remote ${c.endpoint ?? ''} (not inspectable in a sandbox)`;
    console.log(`  ${c.source.padEnd(9)} ${(c.status ?? '-').padEnd(7)} ${c.name}  ${c.summary?.slice(0, 70) ?? ''}\n            → ${how}`);
  }
  return r.candidates.length ? 0 : 1;
}

function summary(r: Report): string {
  const lines = [
    `\n${r.verdict}  ${r.label}  (${(r.durationMs / 1000).toFixed(1)}s, ${r.provider}, ${r.eventCount} events, evidence ${r.integrity.ok ? 'intact' : 'NOT INTACT'})`,
    ...r.findings.map((f) => `  [${f.verdict}] ${f.rule}: ${f.detail}`),
    `  report: data/inspections/${r.id}/report.json`,
  ];
  return lines.join('\n');
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
