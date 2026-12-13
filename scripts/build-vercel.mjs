// Builds dist/vercel: the read-only demo site as one Vercel function plus its files.
// Run `npm run seed-demo` first; then `vercel deploy dist/vercel --prod`.
// Only seeded demo/ copies ship: example inspections and sweep aggregates, never data/ or keys/.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = dirname(import.meta.dirname);
const OUT = join(ROOT, 'dist', 'vercel');
const keyId = process.env.CUSTOMS_TRUSTED_KEY_ID;
if (!keyId) throw new Error('set CUSTOMS_TRUSTED_KEY_ID (printed by npm run seed-demo)');
if (!existsSync(join(ROOT, 'demo', 'inspections'))) throw new Error('run npm run seed-demo first');

// Clear old output but keep the .vercel project link, or the next deploy creates a new project.
for (const f of existsSync(OUT) ? readdirSync(OUT) : []) if (f !== '.vercel') rmSync(join(OUT, f), { recursive: true, force: true });
await build({
  stdin: {
    contents: [
      `process.env.CUSTOMS_TRUSTED_KEY_ID ??= ${JSON.stringify(keyId)};`,
      `import { createApp } from './src/web.ts';`,
      `const app = createApp({ readOnly: true });`,
      `export default { fetch: (request) => app.fetch(request) };`,
    ].join('\n'),
    resolveDir: ROOT, sourcefile: 'vercel-entry.ts', loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: join(OUT, 'api', 'index.mjs'),
  // Some dependencies are CommonJS and call require().
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'warning',
});
cpSync(join(ROOT, 'web'), join(OUT, 'web'), { recursive: true });
cpSync(join(ROOT, 'policy.yaml'), join(OUT, 'policy.yaml'));
mkdirSync(join(OUT, 'data'));
cpSync(join(ROOT, 'demo', 'inspections'), join(OUT, 'data', 'inspections'), { recursive: true });
if (existsSync(join(ROOT, 'demo', 'sweeps'))) cpSync(join(ROOT, 'demo', 'sweeps'), join(OUT, 'data', 'sweeps'), { recursive: true });
writeFileSync(join(OUT, 'package.json'), JSON.stringify({ private: true, type: 'module', engines: { node: '24.x' } }, null, 2));
writeFileSync(join(OUT, 'vercel.json'), JSON.stringify({
  rewrites: [{ source: '/(.*)', destination: '/api' }],
  functions: { 'api/index.mjs': { includeFiles: '{web/**,data/**,policy.yaml}', maxDuration: 30 } },
}, null, 2));
console.log(`built ${OUT}`);
