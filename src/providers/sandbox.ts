/** What every sandbox provider (local Docker, Sandcovery) must offer. */
export type ExecResult = { code: number; stdout: string; stderr: string };

export interface Sandbox {
  readonly id: string;
  readonly provider: string;
  /** Copy a local file or directory to an absolute path inside the sandbox. */
  upload(localPath: string, remotePath: string): Promise<void>;
  exec(command: string[], opts?: { timeoutMs?: number }): Promise<ExecResult>;
  /** Copy a directory from inside the sandbox to a local directory. */
  download(remoteDir: string, localDir: string): Promise<void>;
  destroy(): Promise<void>;
}

export type CreateOptions = { ttlSeconds: number };
