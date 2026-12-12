import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** The probe writes its events to this inherited fd; only the runner holds the read end. */
export const PROBE_FD = 3;

export type ProbedTransportOptions = {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  onProbeLine: (line: string) => void;
  onStderr?: (chunk: string) => void;
  /** The evidence channel closed while the server was still running. */
  onChannelClosedEarly?: () => void;
};

/**
 * MCP stdio transport that also gives the server a private evidence pipe on fd 3.
 * Unlike a file, the target cannot delete or rewrite what it already sent.
 * The server runs in its own process group so close() can kill everything it started.
 */
export class ProbedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private proc?: ChildProcess;
  private readonly buffer = new ReadBuffer();
  private exited = false;
  private closing = false;
  private probeTail = '';
  private channelDone?: Promise<void>;

  private readonly opts: ProbedTransportOptions;

  constructor(opts: ProbedTransportOptions) {
    this.opts = opts;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  async start(): Promise<void> {
    const proc = spawn(this.opts.command, this.opts.args, {
      env: this.opts.env,
      cwd: this.opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.proc = proc;

    proc.stdout!.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        let msg: JSONRPCMessage | null;
        try { msg = this.buffer.readMessage(); } catch (e) { this.onerror?.(e as Error); continue; }
        if (!msg) break;
        this.onmessage?.(msg);
      }
    });
    proc.stderr!.on('data', (c: Buffer) => this.opts.onStderr?.(c.toString('utf8')));

    const channel = proc.stdio[PROBE_FD] as Readable;
    this.channelDone = new Promise((resolve) => {
      channel.on('data', (c: Buffer) => this.readProbe(c.toString('utf8')));
      channel.on('end', () => {
        if (this.probeTail) this.opts.onProbeLine(this.probeTail);
        this.probeTail = '';
        // Give 'exit' a moment to land: a normal exit closes the pipe at the same time.
        setTimeout(() => { if (!this.exited && !this.closing) this.opts.onChannelClosedEarly?.(); resolve(); }, 100);
      });
      channel.on('error', () => resolve());
    });

    proc.on('exit', () => { this.exited = true; });
    proc.on('error', (e) => this.onerror?.(e));
    proc.on('close', () => this.onclose?.());
    await new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', reject);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed) throw new Error('server is not running');
    await new Promise<void>((resolve, reject) => stdin.write(serializeMessage(message), (e) => (e ? reject(e) : resolve())));
  }

  /** Kills the server's whole process group, then waits for the evidence pipe to drain. */
  async close(): Promise<void> {
    this.closing = true;
    const pid = this.proc?.pid;
    if (pid && !this.exited) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await Promise.race([this.channelDone, new Promise((r) => setTimeout(r, 2000))]);
  }

  private readProbe(chunk: string): void {
    const lines = (this.probeTail + chunk).split('\n');
    this.probeTail = lines.pop() ?? '';
    for (const line of lines) if (line) this.opts.onProbeLine(line);
  }
}
