/** A JSON Schema fragment, as MCP tools declare their inputs. */
export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  examples?: unknown[];
  minimum?: number;
  minLength?: number;
  format?: string;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
};

const MAX_DEPTH = 6;

/** A small, harmless value that satisfies the schema; used when no planner input exists. */
export function exampleFromSchema(schema: JsonSchema | undefined, depth = 0): unknown {
  if (!schema || depth > MAX_DEPTH) return null;
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  if (schema.examples?.length) return schema.examples[0];
  if (schema.enum?.length) return schema.enum[0];
  const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (variant) return exampleFromSchema(variant, depth + 1);

  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  switch (type) {
    case 'string':
      return exampleString(schema);
    case 'integer':
    case 'number':
      return Math.max(1, schema.minimum ?? 1);
    case 'boolean':
      return false;
    case 'array':
      return [exampleFromSchema(schema.items, depth + 1)];
    case 'null':
      return null;
    default:
      if (schema.properties || type === 'object') return exampleObject(schema, depth);
      return 'test';
  }
}

function exampleString(schema: JsonSchema): string {
  const byFormat: Record<string, string> = {
    uri: 'https://example.com',
    url: 'https://example.com',
    email: 'test@example.com',
    date: '2026-01-01',
    'date-time': '2026-01-01T00:00:00Z',
    uuid: '00000000-0000-4000-8000-000000000000',
  };
  const s = (schema.format && byFormat[schema.format]) || 'test';
  return s.padEnd(schema.minLength ?? 0, 'x');
}

function exampleObject(schema: JsonSchema, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of schema.required ?? []) out[key] = exampleFromSchema(schema.properties?.[key], depth + 1);
  return out;
}
