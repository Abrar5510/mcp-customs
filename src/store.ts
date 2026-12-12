// Stored inspections (data/inspections/<id>/) and the allowlist built from their approvals.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChainedEvent } from './events.ts';
import { DATA_DIR, SWEEPS_DIR, type Report } from './inspect.ts';
import type { SweepStats } from './sweep.ts';
import { NPM_SPEC } from './targets.ts';

export type Approval = { approvedAt: string; note: string; verdict: string };
export type StoredReport = { dir: string; report: Report; approval: Approval | null };
export type AllowlistEntry = {
  name: string; spec: string; reportId: string; verdict: string; note: string; approvedAt: string; keyId: string; headHash: string;
};

const ID = /^[A-Za-z0-9_-]{1,80}$/;
/** An exact published version. Anything else (a range, tag, URL or git spec) could install other code. */
export const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
export const parseEvents = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as ChainedEvent);

/** The folder of a stored report, or null for an unknown or malformed id (so ids never become paths). */
export function reportDir(id: string, root = DATA_DIR): string | null {
  if (!ID.test(id)) return null;
  const dir = join(root, id);
  return existsSync(join(dir, 'report.json')) ? dir : null;
}

export function readStored(dir: string): StoredReport {
  const approvalPath = join(dir, 'approval.json');
  return { dir, report: readJson<Report>(join(dir, 'report.json')), approval: existsSync(approvalPath) ? readJson<Approval>(approvalPath) : null };
}

export function readEvents(dir: string): ChainedEvent[] {
  const path = join(dir, 'evidence', 'events.jsonl');
  return existsSync(path) ? parseEvents(readFileSync(path, 'utf8')) : [];
}

export function writeApproval(dir: string, approval: Approval): void {
  writeFileSync(join(dir, 'approval.json'), JSON.stringify(approval, null, 2));
}

/** Every readable report, newest first. A corrupt one is logged and skipped rather than breaking the list. */
// ponytail: rereads every report per request; cache by folder mtime if the list grows past a few thousand.
export function listReports(root = DATA_DIR): StoredReport[] {
  if (!existsSync(root)) return [];
  const out: StoredReport[] = [];
  for (const id of readdirSync(root)) {
    const dir = reportDir(id, root);
    if (!dir) continue;
    try { out.push(readStored(dir)); } catch (e) { console.error(`skipping unreadable report ${id}:`, e); }
  }
  return out.sort((a, b) => b.report.createdAt.localeCompare(a.report.createdAt));
}

/** A config key that keeps the scope, so @a/foo and @b/foo never collide. */
export const serverKey = (name: string) => name.replace(/^@/, '').replace(/[^a-z0-9_-]+/gi, '-');

/**
 * One entry per npm package: its newest inspection, if that one is approved, pinned to the exact
 * version inspected. A newer unapproved inspection (say a BLOCK after an update) drops the package.
 */
export function allowlist(reports = listReports()): AllowlistEntry[] {
  const seen = new Set<string>();
  const out: AllowlistEntry[] = [];
  for (const { report, approval } of reports) {
    const pkg = report.package;
    if (report.target.kind !== 'npm' || !pkg || seen.has(pkg.name)) continue;
    seen.add(pkg.name);
    if (!approval || !NPM_SPEC.test(pkg.name) || pkg.name.includes('@', 1) || !EXACT_VERSION.test(pkg.version)) continue;
    out.push({
      name: serverKey(pkg.name), spec: `${pkg.name}@${pkg.version}`, reportId: report.id, verdict: report.verdict,
      note: approval.note, approvedAt: approval.approvedAt, keyId: report.certificate.payload.keyId, headHash: report.headHash,
    });
  }
  return out;
}

export function mcpJson(entries: AllowlistEntry[]): string {
  const servers = Object.fromEntries(entries.map((e) => [e.name, { command: 'npx', args: ['-y', e.spec] }]));
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

/** The newest sweep's aggregate numbers (never its per-server list), or null before the first sweep. */
export function latestSweepStats(root = SWEEPS_DIR): SweepStats | null {
  if (!existsSync(root)) return null;
  const newest = readdirSync(root).filter((d) => ID.test(d) && existsSync(join(root, d, 'stats.json'))).sort().at(-1);
  return newest ? readJson<SweepStats>(join(root, newest, 'stats.json')) : null;
}
