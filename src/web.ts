// Web app: find a server, watch its inspection live (SSE), read the report, approve it, export the allowlist.
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { streamSSE } from 'hono/streaming';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trustedIssuer, verifyCertificate, type Certificate } from './cert.ts';
import type { ChainedEvent } from './events.ts';
import { ROOT } from './execute.ts';
import { KEYS_DIR } from './inspect.ts';
import { createJobQueue, isFinished, JOB_LIMITS, publicJob, type JobQueue } from './jobs.ts';
import { allowlist, latestSweepStats, listReports, mcpJson, parseEvents, readEvents, readStored, reportDir, writeApproval, type Approval } from './store.ts';
import { bundle, inspectSpec, type InspectSpec } from './targets.ts';
import { resolveNeed } from './wellknown.ts';

const WEB_DIR = join(ROOT, 'web');
const MAX_VERIFY_BODY = 5 * 1024 * 1024; // a certificate plus its event log
const MAX_BODY = 16 * 1024;
const MAX_NOTE = 2000;
const HEARTBEAT_MS = 15_000;
const RESOLVE_CACHE_MS = 5 * 60_000;
const RESOLVE_CACHE_SIZE = 100;
const TARGET = /^(fixture|npm|wellknown):\S{1,214}$/;
const STATIC: Record<string, string> = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };

export type AppOptions = { readOnly?: boolean; adminToken?: string; inspectSpec?: InspectSpec; jobs?: JobQueue };

const digest = (s: string) => createHash('sha256').update(s).digest();
const sameSecret = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected));

export function createApp(opts: AppOptions = {}) {
  const app = new Hono();
  const jobs = opts.jobs ?? createJobQueue(opts.inspectSpec ?? inspectSpec);
  const resolveCache = new Map<string, { at: number; value: unknown }>();

  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"],
      frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"], objectSrc: ["'none'"],
    },
  }));
  app.use('/api/*', (c, next) => bodyLimit({
    maxSize: c.req.path === '/api/verify' ? MAX_VERIFY_BODY : MAX_BODY,
    onError: (ctx) => ctx.json({ error: 'request body too large' }, 413),
  })(c, next));

  const guard = (c: Context) => {
    if (opts.readOnly) return c.json({ error: 'this deployment is read-only' }, 403);
    if (opts.adminToken && !sameSecret(c.req.header('authorization') ?? '', `Bearer ${opts.adminToken}`)) {
      return c.json({ error: 'admin token required' }, 401);
    }
    return null;
  };

  for (const [path, file] of Object.entries(STATIC)) {
    app.get(path, (c) => c.body(readFileSync(join(WEB_DIR, file)), 200, { 'content-type': TYPES[file.split('.').pop()!] }));
  }

  app.get('/api/config', (c) => c.json({ readOnly: Boolean(opts.readOnly), adminTokenRequired: Boolean(opts.adminToken) }));

  // ponytail: cached but not rate-limited per client; put a rate limit in front if the public site gets abused.
  app.get('/api/resolve', async (c) => {
    const need = (c.req.query('need') ?? '').trim().toLowerCase().slice(0, 200);
    if (!need) return c.json({ error: 'need is required' }, 400);
    const hit = resolveCache.get(need);
    if (hit && Date.now() - hit.at < RESOLVE_CACHE_MS) return c.json(hit.value);
    const value = await resolveNeed(need, { apiKey: process.env.WELLKNOWN_API_KEY });
    if (resolveCache.size >= RESOLVE_CACHE_SIZE) resolveCache.delete(resolveCache.keys().next().value!);
    resolveCache.set(need, { at: Date.now(), value });
    return c.json(value);
  });

  app.post('/api/inspections', async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = await jsonBody(c);
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    if (!TARGET.test(target)) return c.json({ error: 'target must be fixture:<name>, npm:<package> or wellknown:<handle>' }, 400);
    const job = jobs.submit(target);
    return job ? c.json({ id: job.id }, 202) : c.json({ error: 'too many inspections queued; try again shortly' }, 429);
  });

  app.get('/api/inspections/:id', (c) => {
    const job = jobs.get(c.req.param('id'));
    return job ? c.json(publicJob(job)) : c.json({ error: 'no such inspection' }, 404);
  });

  app.get('/api/inspections/:id/stream', (c) => {
    const job = jobs.get(c.req.param('id'));
    if (!job) return c.json({ error: 'no such inspection' }, 404);
    if (job.listeners.size >= JOB_LIMITS.listenersPerJob) return c.json({ error: 'too many viewers for this inspection' }, 429);
    return streamSSE(c, async (stream) => {
      let sent = 0;
      let ended = false;
      let chain = Promise.resolve();
      // Writes are chained so overlapping changes never interleave or send `end` twice.
      const flush = () => (chain = chain.then(async () => {
        while (sent < job.steps.length) await stream.writeSSE({ event: 'step', data: JSON.stringify(job.steps[sent++]) });
        if (isFinished(job) && !ended) {
          ended = true;
          await stream.writeSSE({ event: 'end', data: JSON.stringify(publicJob(job)) });
        }
      }));
      await new Promise<void>((resolve) => {
        const onChange = () => { flush().then(() => { if (ended) finish(); }, finish); };
        const heartbeat = setInterval(() => { chain = chain.then(() => stream.writeSSE({ event: 'ping', data: '' })).catch(finish); }, HEARTBEAT_MS);
        function finish() { clearInterval(heartbeat); job!.listeners.delete(onChange); resolve(); }
        job.listeners.add(onChange);
        stream.onAbort(finish);
        onChange();
      });
    });
  });

  app.get('/api/sweep', (c) => {
    const stats = latestSweepStats();
    return stats ? c.json(stats) : c.json({ error: 'no sweep yet' }, 404);
  });

  app.get('/api/reports', (c) => c.json(listReports().map(({ report, approval }) => ({
    id: report.id, label: report.label, verdict: report.verdict, createdAt: report.createdAt, provider: report.provider,
    durationMs: report.durationMs, findings: report.findings.length, approved: Boolean(approval),
  }))));

  app.get('/api/reports/:id', (c) => {
    const dir = reportDir(c.req.param('id'));
    if (!dir) return c.json({ error: 'no such report' }, 404);
    const { report, approval } = readStored(dir);
    return c.json({ report, approval });
  });

  app.get('/api/reports/:id/events', (c) => {
    const dir = reportDir(c.req.param('id'));
    return dir ? c.json(readEvents(dir)) : c.json({ error: 'no such report' }, 404);
  });

  app.get('/api/reports/:id/certificate.json', (c) => {
    const dir = reportDir(c.req.param('id'));
    const path = dir && join(dir, 'certificate.json');
    if (!path || !existsSync(path)) return c.json({ error: 'no such certificate' }, 404);
    return c.body(readFileSync(path), 200, {
      'content-type': 'application/json', 'content-disposition': `attachment; filename="customs-${c.req.param('id')}.cert.json"`,
    });
  });

  app.post('/api/reports/:id/approve', async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const dir = reportDir(c.req.param('id'));
    if (!dir) return c.json({ error: 'no such report' }, 404);
    const { report } = readStored(dir);
    const body = await jsonBody(c);
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_NOTE) : '';
    if (report.verdict !== 'PASS' && report.verdict !== 'REVIEW') return c.json({ error: `a ${report.verdict} verdict cannot be approved` }, 409);
    if (!report.integrity?.ok) return c.json({ error: 'the evidence for this report is not intact, so it cannot be approved' }, 409);
    if (report.verdict === 'REVIEW' && !note) return c.json({ error: 'approving a REVIEW verdict needs a note saying why' }, 400);
    const approval: Approval = { approvedAt: new Date().toISOString(), note, verdict: report.verdict };
    writeApproval(dir, approval);
    return c.json(approval);
  });

  app.get('/api/allowlist', (c) => c.json(allowlist()));
  app.get('/api/allowlist/mcp.json', (c) => c.body(mcpJson(allowlist()), 200, {
    'content-type': 'application/json', 'content-disposition': 'attachment; filename=".mcp.json"',
  }));

  app.post('/api/verify', async (c) => {
    const body = await jsonBody(c);
    const cert = body.certificate as Certificate | undefined;
    if (!cert || typeof cert !== 'object' || !cert.payload || typeof cert.signature !== 'string' || typeof cert.publicKey !== 'string') {
      return c.json({ error: 'body must be { certificate, events? } with a certificate JSON object' }, 400);
    }
    let events: ChainedEvent[] | undefined;
    if (typeof body.events === 'string' && body.events.trim()) {
      try { events = parseEvents(body.events); } catch { return c.json({ error: 'events must be the events.jsonl text' }, 400); }
    }
    return c.json({ ...verifyCertificate(cert, { trustedKeyId: trustedIssuer(KEYS_DIR), events }), payload: cert.payload });
  });

  app.notFound((c) => c.json({ error: 'not found' }, 404));
  app.onError((e, c) => {
    console.error(e);
    return c.json({ error: 'internal error' }, 500);
  });
  return app;
}

/** The request's JSON object body, or {} when it is missing, malformed or not an object. */
async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/**
 * Where to listen: all interfaces only when writes are off or need a token; otherwise loopback,
 * so a forgotten setting never exposes open writes.
 */
export function listenConfig(env: NodeJS.ProcessEnv): { hostname: string; readOnly: boolean; adminToken?: string } {
  const readOnly = env.CUSTOMS_READONLY === '1';
  const adminToken = env.CUSTOMS_ADMIN_TOKEN || undefined;
  return { hostname: readOnly || adminToken ? '0.0.0.0' : '127.0.0.1', readOnly, adminToken };
}

export function startServer(port: number): void {
  bundle('inherit');
  const { hostname, readOnly, adminToken } = listenConfig(process.env);
  serve({ fetch: createApp({ readOnly, adminToken }).fetch, port, hostname }, (info) => {
    console.log(`MCP Customs on http://localhost:${info.port}`);
    if (hostname === '127.0.0.1') console.log('Loopback only: set CUSTOMS_READONLY=1 or CUSTOMS_ADMIN_TOKEN to serve other hosts.');
  });
}
