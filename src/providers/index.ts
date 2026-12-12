import { createDockerSandbox } from './docker.ts';
import { createSandcoverySandbox, type CreateAttempt } from './sandcovery.ts';
import type { CreateOptions, Sandbox } from './sandbox.ts';

const DEFAULT_ROUTE = 'sandcovery/2x4:fastest';
const MAX_REASON = 300; // router errors list every provider; keep the timeline readable

export type SandboxEvent =
  | { kind: 'attempt'; provider: string; ms: number; detail?: string }
  | { kind: 'fallback'; from: string; to: string; reason: string };

export type ProviderDeps = {
  sandcovery: typeof createSandcoverySandbox;
  docker: typeof createDockerSandbox;
};

export type ChosenSandbox = Sandbox & { costMicroUsd?: () => Promise<number | undefined> };

/**
 * Sandcovery when SANDCOVERY_API_KEY is set (its router already falls back across its own providers),
 * otherwise or on failure the local Docker sandbox. Every attempt and fallback is reported via `onEvent`.
 */
export async function createSandbox(
  opts: CreateOptions & { env?: NodeJS.ProcessEnv; onEvent?: (e: SandboxEvent) => void; deps?: ProviderDeps },
): Promise<ChosenSandbox> {
  const env = opts.env ?? process.env;
  const deps = opts.deps ?? { sandcovery: createSandcoverySandbox, docker: createDockerSandbox };
  const emit = opts.onEvent ?? (() => {});

  const apiKey = env.SANDCOVERY_API_KEY?.trim();
  if (apiKey) {
    const slugs = (env.SANDCOVERY_ROUTE || DEFAULT_ROUTE).split(',').map((s) => s.trim()).filter(Boolean);
    const t0 = Date.now();
    try {
      const sb = await deps.sandcovery({ apiKey, slugs, ttlSeconds: opts.ttlSeconds });
      emit({ kind: 'attempt', provider: sb.provider, ms: Date.now() - t0, detail: describeAttempts(sb.attempts) });
      return sb;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      emit({ kind: 'fallback', from: 'sandcovery', to: 'docker', reason: reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON)}…` : reason });
    }
  }

  const t0 = Date.now();
  const sb = await deps.docker({ ttlSeconds: opts.ttlSeconds });
  emit({ kind: 'attempt', provider: sb.provider, ms: Date.now() - t0 });
  return sb;
}

/** "e2b: capacity → daytona: ok": the router's own fallback story, for the timeline. */
function describeAttempts(attempts: CreateAttempt[]): string | undefined {
  if (!attempts.length) return undefined;
  return attempts.map((a) => `${a.provider ?? a.slug}: ${a.failure ? a.failure.reason : 'ok'}${a.duration_ms ? ` (${a.duration_ms}ms)` : ''}`).join(' → ');
}
