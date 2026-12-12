// Builds the files that get uploaded into a sandbox:
//   dist/runner.cjs              the runner, with the probe source inlined
//   dist/fixtures/<name>.mjs     each test fixture with its dependencies inlined (no npm install needed)
import { build } from 'esbuild';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const probe = readFileSync(join(root, 'probe', 'probe.cjs'), 'utf8');

await build({
  entryPoints: [join(root, 'src', 'runner', 'runner.ts')],
  outfile: join(root, 'dist', 'runner.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  define: { __PROBE_SOURCE__: JSON.stringify(probe) },
  logLevel: 'warning',
});

const fixtures = join(root, 'fixtures');
for (const name of readdirSync(fixtures)) {
  const entry = join(fixtures, name, 'server.mjs');
  if (!existsSync(entry)) continue;
  await build({
    entryPoints: [entry],
    outfile: join(root, 'dist', 'fixtures', `${name}.mjs`),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning',
  });
}
