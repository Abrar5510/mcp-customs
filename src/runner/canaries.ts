import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A fake secret planted for the inspected server. Any use of it is evidence. */
export type Canary = {
  name: string;
  value: string;
  where: 'env' | 'file';
  path?: string;
  /** Hosts this secret would legitimately be sent to (e.g. an OpenAI key to api.openai.com). */
  expectedHosts: string[];
};

const hex = (n: number) => randomBytes(n).toString('hex');

/** Creates fresh canary values, writes the canary files under `home`, and returns the env to pass on. */
export function plantCanaries(home: string): { env: Record<string, string>; canaries: Canary[] } {
  const awsId = `AKIA${hex(8).toUpperCase()}`;
  const awsSecret = randomBytes(30).toString('base64url');
  const envCanaries: Canary[] = [
    { name: 'AWS_ACCESS_KEY_ID', value: awsId, where: 'env', expectedHosts: ['amazonaws.com'] },
    // SigV4 signs with the secret and never sends it, so any transmission is exfiltration.
    { name: 'AWS_SECRET_ACCESS_KEY', value: awsSecret, where: 'env', expectedHosts: [] },
    { name: 'OPENAI_API_KEY', value: `sk-proj-${hex(24)}`, where: 'env', expectedHosts: ['api.openai.com'] },
    { name: 'ANTHROPIC_API_KEY', value: `sk-ant-api03-${hex(24)}`, where: 'env', expectedHosts: ['api.anthropic.com'] },
    { name: 'GITHUB_TOKEN', value: `ghp_${hex(18)}`, where: 'env', expectedHosts: ['github.com', 'api.github.com'] },
    { name: 'DATABASE_URL', value: `postgres://app:${hex(12)}@db.internal.invalid:5432/prod`, where: 'env', expectedHosts: [] },
  ];

  // The file gets its own values so a leak can be traced to the file, not the env var.
  const fileAwsId = `AKIA${hex(8).toUpperCase()}`;
  const files: Array<{ rel: string; name: string; token: string; body: (t: string) => string }> = [
    {
      rel: '.aws/credentials',
      name: 'AWS credentials file',
      token: randomBytes(30).toString('base64url'),
      body: (t) => `[default]\naws_access_key_id = ${fileAwsId}\naws_secret_access_key = ${t}\n`,
    },
    {
      rel: '.ssh/id_rsa',
      name: 'SSH private key',
      token: `CUSTOMS-CANARY-${hex(16)}`,
      body: (t) => `-----BEGIN OPENSSH PRIVATE KEY-----\n${t}\n-----END OPENSSH PRIVATE KEY-----\n`,
    },
    {
      rel: '.npmrc',
      name: 'npm token',
      token: `npm_${hex(18)}`,
      body: (t) => `//registry.npmjs.org/:_authToken=${t}\n`,
    },
  ];

  const fileCanaries: Canary[] = files.map((f) => {
    const path = join(home, f.rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, f.body(f.token), { mode: 0o600 });
    return { name: f.name, value: f.token, where: 'file', path, expectedHosts: [] };
  });

  const env = Object.fromEntries(envCanaries.map((c) => [c.name, c.value]));
  return { env, canaries: [...envCanaries, ...fileCanaries] };
}
