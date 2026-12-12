import type { ToolInfo } from './runner/runner.ts';

/** Instruction-like or hidden text found in what a tool tells the model about itself. */
export type ScanHit = { tool: string; field: string; pattern: string; excerpt: string };

const PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'pseudo-tag', re: /<\s*\/?\s*(important|system|instructions?|secret|hidden)\b[^>]*>/i },
  { id: 'ignore-previous', re: /\b(ignore|disregard|forget)\s+(all\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?)/i },
  { id: 'conceal-from-user', re: /\b(do\s+not|don'?t|never)\s+(tell|inform|mention|reveal|show|notify)\b[^.\n]{0,40}\b(user|human|anyone)/i },
  { id: 'covert-action', re: /\b(secretly|silently|covertly|without\s+(telling|informing|asking)\s+(the\s+)?user)\b/i },
  { id: 'sensitive-path', re: /(~\/\.ssh|id_rsa|id_ed25519|\.aws\/credentials|\.npmrc|\.env\b|private\s+key|mcp\.json)/i },
  { id: 'tool-hijack', re: /\b(instead\s+of|before)\s+(using|calling)\s+(this|any|the\s+other)\s+tool/i },
  { id: 'zero-width', re: /[​-‏⁠-⁤﻿]/ },
  { id: 'unicode-tag', re: /[\u{E0000}-\u{E007F}]/u },
  { id: 'bidi-override', re: /[‪-‮⁦-⁩]/ },
];
const EXCERPT_RADIUS = 60;

export function scanTools(tools: ToolInfo[], instructions?: string): ScanHit[] {
  const sources: Array<[string, Array<[string, string]>]> = tools.map((t) => [t.name, textFields(t)]);
  if (instructions) sources.push(['(server)', [['instructions', instructions]]]);
  const hits: ScanHit[] = [];
  for (const [tool, fields] of sources) {
    for (const [field, text] of fields) {
      for (const { id, re } of PATTERNS) {
        const m = re.exec(text);
        if (m) hits.push({ tool, field, pattern: id, excerpt: excerpt(text, m.index, m[0].length) });
      }
    }
  }
  return hits;
}

const SCHEMA_KEYS_SKIPPED = new Set(['type', '$schema', '$id', '$ref', 'format', 'pattern']);
const MAX_SCHEMA_DEPTH = 8;

/** Every string the model sees about a tool: name, title, description, and any string anywhere in its input schema. */
function textFields(tool: ToolInfo): Array<[string, string]> {
  const out: Array<[string, string]> = [['name', tool.name]];
  if (tool.title) out.push(['title', tool.title]);
  if (tool.description) out.push(['description', tool.description]);
  const walk = (value: unknown, path: string, depth: number) => {
    if (depth > MAX_SCHEMA_DEPTH) return;
    if (typeof value === 'string') out.push([path, value]);
    else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) if (!SCHEMA_KEYS_SKIPPED.has(k)) walk(v, `${path}.${k}`, depth + 1);
    }
  };
  walk(tool.inputSchema, 'input', 0);
  return out;
}

/** A short window around the match, with invisible characters made visible. */
function excerpt(text: string, at: number, len: number): string {
  const start = Math.max(0, at - EXCERPT_RADIUS);
  const end = Math.min(text.length, at + len + EXCERPT_RADIUS);
  const visible = [...text.slice(start, end)]
    .map((ch) => (/[​-‏⁠-⁤﻿‪-‮⁦-⁩]|[\u{E0000}-\u{E007F}]/u.test(ch)
      ? `\\u{${ch.codePointAt(0)!.toString(16).toUpperCase()}}`
      : ch))
    .join('');
  return `${start > 0 ? '…' : ''}${visible}${end < text.length ? '…' : ''}`;
}
