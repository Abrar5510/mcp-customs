#!/usr/bin/env node
// customs inspect <fixture:NAME | npm:SPEC | wellknown:HANDLE> [--expect PASS,REVIEW] [--json]
// customs resolve "<need>"
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, type InspectTarget } from './execute.ts';
import { declaredFromPackage } from './hosts.ts';
import { trustedKeyId, verifyCertificate, type Certificate } from './cert.ts';
import type { ChainedEvent } from './events.ts';
import { inspect, KEYS_DIR, type Discovery, type Report } from './inspect.ts';
import { describeRecord, resolveNeed, wellknownClient } from './wellknown.ts';

const USAGE = `usage:
  customs inspect fixture:<name> | npm:<package[@version]> | wellknown:<handle> [--expect PASS,REVIEW] [--json]
  customs resolve "<need>"        find candidate MCP servers (Wellknown + npm)
  customs verify <certificate.json> [--events <events.jsonl>]
  exit code without --expect: PASS 0, REVIEW 3, INCONCLUSIVE 4, BLOCK 5`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { expect: { type: 'string' }, json: { type: 'boolean', default: false }, events: { type: 'string' } },
  });
  const [command, spec] = positionals;
  if (!['inspect', 'resolve', 'verify'].includes(command) || !spec) {
    console.error(USAGE);
    return 2;
  }
  const envFile = join(ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (command === 'resolve') return resolveCommand(spec, values.json);
  if (command === 'verify') return verifyCommand(spec, values.events);

  bundle();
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

const EXIT_CODES: Record<Report['verdict'], number> = { PASS: 0, REVIEW: 3, INCONCLUSIVE: 4, BLOCK: 5 };

function verifyCommand(certPath: string, eventsPath?: string): number {
  const cert = JSON.parse(readFileSync(certPath, 'utf8')) as Certificate;
  const events = eventsPath
    ? readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ChainedEvent)
    : undefined;
  const trusted = trustedKeyId(KEYS_DIR);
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

async function resolveTarget(spec: string): Promise<{ target: InspectTarget; declaredHosts: string[]; discovery?: Discovery }> {
  if (spec.startsWith('npm:')) return { target: { kind: 'npm', spec: spec.slice(4) }, declaredHosts: [] };
  if (spec.startsWith('wellknown:')) {
    const handle = spec.slice(10);
    const record = await wellknownClient({ apiKey: process.env.WELLKNOWN_API_KEY }).agent(handle);
    const { npm, declaredHosts } = describeRecord(record);
    if (!npm) throw new Error(`${handle} is not distributed as an npm package, so it can't be run in a sandbox`);
    return {
      target: { kind: 'npm', spec: npm },
      declaredHosts,
      discovery: { source: 'wellknown', handle, url: record.url, status: record.observed?.status, claimed: record.verification?.claimed },
    };
  }
  if (spec.startsWith('fixture:')) {
    const name = spec.slice(8);
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad fixture name: ${name}`);
    const pkgPath = join(ROOT, 'fixtures', name, 'package.json');
    const bundled = join(ROOT, 'dist', 'fixtures', `${name}.mjs`);
    if (!existsSync(pkgPath) || !existsSync(bundled)) throw new Error(`no fixture named ${name}`);
    return { target: { kind: 'file', path: bundled }, declaredHosts: declaredFromPackage(JSON.parse(readFileSync(pkgPath, 'utf8'))) };
  }
  throw new Error(`unknown target "${spec}"\n${USAGE}`);
}

function bundle(): void {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'bundle.mjs')], { stdio: 'inherit' });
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
