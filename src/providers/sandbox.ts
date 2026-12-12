/** What every sandbox provider (local Docker, Sandcovery) must offer. */
export type ExecResult = { code: number; stdout: string; stderr: string };

export interface Sandbox {
  readonly id: string;
  readonly provider: string;
  /** Copy a local file or directory to an absolute path inside the sandbox. */
  upload(localPath: string, remotePath: string): Promise<void>;
  exec(command: string[], opts?: { timeoutMs?: number }): Promise<ExecResult>;
  /** Copy one file out of the sandbox. */
  download(remoteFile: string, localFile: string): Promise<void>;
  /** Cut the sandbox off the network (after installs, before the target runs). Absent = the provider isolates it already. */
  isolate?(): Promise<void>;
  destroy(): Promise<void>;
}

export type CreateOptions = { ttlSeconds: number };
