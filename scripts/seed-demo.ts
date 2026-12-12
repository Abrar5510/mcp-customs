// Copies the newest local inspection of each demo target into demo/inspections for the read-only image.
// demo/ is gitignored: reports contain planted canaries shaped like real keys, which secret scanners flag.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trustedKeyId } from '../src/cert.ts';
import { ROOT } from '../src/execute.ts';
import { KEYS_DIR } from '../src/inspect.ts';
import { latestSweepStats, listReports, writeApproval } from '../src/store.ts';

const DEMO_DIR = join(ROOT, 'demo', 'inspections');
const TARGETS = ['fixture:weather-helper', 'fixture:sneaky', 'fixture:notes-ok', 'npm:@modelcontextprotocol/server-everything'];
const APPROVED = 'npm:@modelcontextprotocol/server-everything';
const APPROVAL_NOTE = 'Demo approval: reference test server; its env reads come from its own get-env tool.';

const reports = listReports();
rmSync(DEMO_DIR, { recursive: true, force: true });
mkdirSync(DEMO_DIR, { recursive: true });
for (const label of TARGETS) {
  const newest = reports.find((r) => r.report.label === label && r.report.integrity?.ok);
  if (!newest) throw new Error(`no intact inspection of ${label} yet: run npm run e2e first`);
  const dest = join(DEMO_DIR, basename(newest.dir));
  cpSync(newest.dir, dest, { recursive: true });
  rmSync(join(dest, 'approval.json'), { force: true });
  if (label === APPROVED) writeApproval(dest, { approvedAt: new Date().toISOString(), note: APPROVAL_NOTE, verdict: newest.report.verdict });
  console.log(`${newest.report.verdict.padEnd(12)} ${label} → demo/inspections/${basename(newest.dir)}`);
}
if (!existsSync(DEMO_DIR)) throw new Error('nothing seeded');

// The newest sweep's aggregate numbers only; its per-server list and reports stay local.
const SWEEP_DIR = join(ROOT, 'demo', 'sweeps');
rmSync(SWEEP_DIR, { recursive: true, force: true });
mkdirSync(SWEEP_DIR, { recursive: true });
const stats = latestSweepStats();
if (stats) {
  const dest = join(SWEEP_DIR, stats.startedAt.replace(/[:.]/g, '-'));
  mkdirSync(dest);
  writeFileSync(join(dest, 'stats.json'), JSON.stringify(stats, null, 2));
  console.log(`sweep stats (${stats.total} servers) → demo/sweeps/${basename(dest)}/stats.json`);
} else console.log('no sweep yet: the image will have no sweep card');
console.log(`\nbuild: docker build --build-arg CUSTOMS_TRUSTED_KEY_ID=${trustedKeyId(KEYS_DIR)} -t mcp-customs .`);
