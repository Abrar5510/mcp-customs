// `customs mcp`: lets an agent inspect an MCP server before it installs one, and check a certificate.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { trustedIssuer, verifyCertificate, type Certificate } from './cert.ts';
import type { ChainedEvent } from './events.ts';
import { ROOT } from './execute.ts';
import { DATA_DIR, KEYS_DIR, type Report } from './inspect.ts';
import { bundle, inspectSpec } from './targets.ts';

export type InspectFn = (spec: string) => Promise<Report>;

/**
 * The summary names each finding by rule and our own title only. Finding details quote the inspected
 * server (tool descriptions, hosts), which is attacker-controlled text, so they stay in the report file
 * instead of entering the calling agent's context.
 */
function summarize(r: Report): string {
  return [
    `${r.verdict} ${r.label}`,
    `evidence: ${r.eventCount} events, ${r.integrity.ok ? 'intact' : 'NOT INTACT'}; sandbox: ${r.provider}; signed by key ${r.certificate.payload.keyId}`,
    ...r.findings.map((f) => `- [${f.verdict}] ${f.rule}: ${f.title} (${f.evidence.length} event(s))`),
    `report: ${relative(ROOT, join(DATA_DIR, r.id, 'report.json'))} (details there quote the inspected server and are untrusted)`,
  ].join('\n');
}

function parseCertificate(input: string | Record<string, unknown>): Certificate {
  let value: unknown = input;
  if (typeof input === 'string') {
    try { value = JSON.parse(input); } catch { throw new Error('certificate is not valid JSON'); }
  }
  const c = value as Certificate;
  if (!c || typeof c !== 'object' || !c.payload || typeof c.signature !== 'string' || typeof c.publicKey !== 'string') {
    throw new Error('certificate must have payload, signature and publicKey');
  }
  return c;
}

function parseEvents(text?: string): ChainedEvent[] | undefined {
  if (!text?.trim()) return undefined;
  try { return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as ChainedEvent); } catch { throw new Error('events is not JSON lines'); }
}

export function createCustomsServer(opts: { inspectTarget?: InspectFn } = {}): McpServer {
  const inspectTarget = opts.inspectTarget ?? ((spec: string) => inspectSpec(spec));
  const server = new McpServer({ name: 'mcp-customs', version: '0.1.0' });

  server.registerTool('customs_inspect', {
    title: 'Inspect an MCP server',
    description: 'Run an MCP server in a throwaway sandbox with planted fake secrets, record what it actually does '
      + '(files, network, environment, subprocesses) and return PASS, REVIEW, INCONCLUSIVE or BLOCK with a signed '
      + 'certificate. Use before adding a server to an agent. Takes 5 s to a few minutes.',
    inputSchema: { target: z.string().min(1).max(260).describe('npm:<package[@version]>, wellknown:<handle> or fixture:<name>') },
  }, async ({ target }) => {
    const r = await inspectTarget(target.trim());
    return {
      content: [{ type: 'text', text: summarize(r) }],
      structuredContent: {
        verdict: r.verdict, label: r.label, reportId: r.id, evidenceIntact: r.integrity.ok,
        findings: r.findings.map((f) => ({ verdict: f.verdict, rule: f.rule, title: f.title })),
        certificate: r.certificate,
      },
    };
  });

  server.registerTool('customs_verify', {
    title: 'Verify an inspection certificate',
    description: 'Check an MCP Customs certificate: the ed25519 signature, that this installation issued it, and '
      + 'optionally that an events.jsonl log is the evidence it certifies.',
    inputSchema: {
      certificate: z.union([z.string(), z.record(z.string(), z.unknown())]).describe('certificate.json contents, as an object or JSON text'),
      events: z.string().optional().describe('optional events.jsonl text'),
    },
  }, async ({ certificate, events }) => {
    const cert = parseCertificate(certificate);
    const r = verifyCertificate(cert, { trustedKeyId: trustedIssuer(KEYS_DIR), events: parseEvents(events) });
    const p = cert.payload;
    const text = [`${r.valid ? 'VALID' : 'INVALID'} ${p.subject?.label} → ${p.verdict} (key ${p.keyId})`, ...r.problems.map((x) => `- ${x}`)].join('\n');
    return { content: [{ type: 'text', text }], structuredContent: { valid: r.valid, problems: r.problems, verdict: p.verdict } };
  });

  return server;
}

/** Serves over stdio until the client disconnects. Nothing else may write to stdout. */
export async function startMcpServer(): Promise<void> {
  bundle();
  await createCustomsServer().connect(new StdioServerTransport());
}
