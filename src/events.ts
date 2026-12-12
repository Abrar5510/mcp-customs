import { createHash } from 'node:crypto';

/** One observed fact about an inspection, linked to the one before it by hash. */
export type ChainedEvent = {
  seq: number;
  t: number; // epoch ms
  kind: string;
  data: Record<string, unknown>;
  prev: string;
  hash: string;
};

export type RawEvent = { t: number; kind: string; [key: string]: unknown };

export const GENESIS = '0'.repeat(64);

/** JSON with object keys sorted at every level, so equal values always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as object)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function hashOf(e: Omit<ChainedEvent, 'hash'>): string {
  return sha256(e.prev + canonicalJson({ seq: e.seq, t: e.t, kind: e.kind, data: e.data }));
}

/**
 * Links events in the order the runner received them. Not by timestamp: the sandbox clock can step backwards
 * (seen on Docker under load), and probe timestamps come from the process under inspection.
 */
export function chain(raw: RawEvent[]): ChainedEvent[] {
  const out: ChainedEvent[] = [];
  let prev = GENESIS;
  for (const [seq, e] of raw.entries()) {
    const { t, kind, ...data } = e;
    const link = { seq, t, kind, data, prev };
    const hash = hashOf(link);
    out.push({ ...link, hash });
    prev = hash;
  }
  return out;
}

/** True when every link is intact and in order. */
export function verifyChain(events: ChainedEvent[]): boolean {
  let prev = GENESIS;
  for (const [i, e] of events.entries()) {
    if (e.seq !== i || e.prev !== prev || hashOf(e) !== e.hash) return false;
    prev = e.hash;
  }
  return true;
}

export const headHash = (events: ChainedEvent[]) => events.at(-1)?.hash ?? GENESIS;
