import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { CreateOptions, ExecResult, Sandbox } from './sandbox.ts';

const run = promisify(execFile);
const IMAGE = 'node:24-slim';
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Local fallback sandbox: a locked-down, non-root container that removes itself when `sleep` ends (the TTL).
 * Files move with `docker cp`, mirroring Sandcovery's upload/download shape (and avoiding bind mounts,
 * which Docker Desktop can't see on external drives).
 */
export async function createDockerSandbox({ ttlSeconds }: CreateOptions): Promise<Sandbox> {
  const { stdout } = await run('docker', [
    'run', '-d', '--rm',
    '--user', 'node',
    '--memory', '1g', '--cpus', '1', '--pids-limit', '512',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    IMAGE, 'sleep', String(ttlSeconds),
  ]);
  const id = stdout.trim();

  return {
    id,
    provider: 'docker',
    async upload(localPath, remotePath) {
      await run('docker', ['cp', localPath, `${id}:${remotePath}`]);
    },
    async exec(command, opts) {
      try {
        const r = await run('docker', ['exec', id, ...command], { timeout: opts?.timeoutMs, maxBuffer: MAX_BUFFER });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
      } catch (e) {
        const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
        return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr || err.message };
      }
    },
    async download(remoteFile, localFile) {
      mkdirSync(dirname(localFile), { recursive: true });
      await run('docker', ['cp', `${id}:${remoteFile}`, localFile]);
    },
    async destroy() {
      await run('docker', ['rm', '-f', id]).catch(() => {});
    },
  };
}
