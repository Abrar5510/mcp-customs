#!/usr/bin/env node
// customs inspect <fixture:NAME | npm:SPEC> [--expect PASS,REVIEW] [--json]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, type InspectTarget } from './execute.ts';
import { declaredFromPackage } from './hosts.ts';
import { inspect, type Report } from './inspect.ts';

const USAGE = `usage:
  customs inspect fixture:<name> | npm:<package[@version]> [--expect PASS,REVIEW] [--json]
  exit code without --expect: PASS 0, REVIEW 3, INCONCLUSIVE 4, BLOCK 5`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { expect: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const [command, spec] = positionals;
  if (command !== 'inspect' || !spec) {
    console.error(USAGE);
    return 2;
  }

  const envFile = join(ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  bundle();
  const { target, declaredHosts } = resolveTarget(spec);
  const report = await inspect(target, {
    label: spec,
    declaredHosts,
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

function resolveTarget(spec: string): { target: InspectTarget; declaredHosts: string[] } {
  if (spec.startsWith('npm:')) return { target: { kind: 'npm', spec: spec.slice(4) }, declaredHosts: [] };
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
