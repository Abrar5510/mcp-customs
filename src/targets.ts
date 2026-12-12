// What can be inspected: a bundled test fixture, an npm registry package, or a Wellknown record that installs from npm.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, type InspectTarget } from './execute.ts';
import { declaredFromPackage } from './hosts.ts';
import { inspect, type Discovery, type Report, type TimelineStep } from './inspect.ts';
import { describeRecord, wellknownClient } from './wellknown.ts';

/** Registry packages only ("name", "@scope/name", optional "@version-or-range"); no git, tarball or file specs. */
export const NPM_SPEC = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[a-z0-9._^~<>=*+ |-]+)?$/i;

export type ResolvedTarget = { target: InspectTarget; declaredHosts: string[]; discovery?: Discovery };

export async function resolveTarget(spec: string): Promise<ResolvedTarget> {
  if (spec.startsWith('npm:')) {
    const npm = spec.slice(4);
    if (!NPM_SPEC.test(npm)) throw new Error(`not a registry package spec: ${npm}`);
    return { target: { kind: 'npm', spec: npm }, declaredHosts: [] };
  }
  if (spec.startsWith('wellknown:')) {
    const handle = spec.slice(10);
    const record = await wellknownClient({ apiKey: process.env.WELLKNOWN_API_KEY }).agent(handle);
    const { npm, declaredHosts } = describeRecord(record);
    if (!npm) throw new Error(`${handle} is not distributed as an npm package, so it can't be run in a sandbox`);
    if (!NPM_SPEC.test(npm)) throw new Error(`${handle} points at an unsupported package spec: ${npm}`);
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
  throw new Error(`unknown target "${spec}": use fixture:<name>, npm:<package[@version]> or wellknown:<handle>`);
}

/** Builds the runner and fixture bundles the sandbox needs. */
export function bundle(stdio: 'inherit' | 'ignore' = 'ignore'): void {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'bundle.mjs')], { stdio });
}

export type InspectSpec = (spec: string, onStep?: (step: TimelineStep) => void) => Promise<Report>;

/** Resolves a target spec and inspects it; the one path the CLI, web app and MCP server share. */
export const inspectSpec: InspectSpec = async (spec, onStep) => {
  const { target, declaredHosts, discovery } = await resolveTarget(spec);
  return inspect(target, { label: spec, declaredHosts, discovery, onStep });
};
