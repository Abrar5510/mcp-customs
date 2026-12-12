// Checks the submission copy against lablab's field limits and X's 280 characters (a link counts as 23).
import { readFileSync } from 'node:fs';
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const section = (md, heading) => md.split(/^## /m).find((s) => s.startsWith(heading))?.split('\n').slice(1).join('\n').trim() ?? '';
const sub = read('SUBMISSION.md');
const social = read('SOCIAL.md');
const checks = [
  ['title', section(sub, 'Title').length, (n) => n <= 50, '≤ 50 chars'],
  ['short description', section(sub, 'Short description').length, (n) => n <= 255, '≤ 255 chars'],
  ['long description', section(sub, 'Long description').split(/\s+/).filter(Boolean).length, (n) => n >= 100, '≥ 100 words'],
  ['X post', section(social, 'X').replace(/LINK/g, 'x'.repeat(23)).length, (n) => n <= 280, '≤ 280 chars'],
];
let ok = true;
for (const [name, n, pass, rule] of checks) {
  console.log(`${pass(n) ? 'ok  ' : 'FAIL'} ${name}: ${n} (${rule})`);
  ok &&= pass(n);
}
process.exit(ok ? 0 : 1);
