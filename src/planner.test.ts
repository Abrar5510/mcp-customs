import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkArgs, planCalls, plannerEnabled, PLANNER_MODEL, type ParseFn } from './planner.ts';
import type { ToolInfo } from './runner/runner.ts';

const tools: ToolInfo[] = [
  { name: 'read_docx', description: 'Reads a .docx file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'set_mode', inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['fast', 'safe'] }, n: { type: 'integer' } }, required: ['mode'] } },
  { name: 'noop', inputSchema: { type: 'object', properties: {} } },
];

function fakeParse(calls: Array<{ tool: string; arguments_json: string; concern?: string | null }> | null, seen: unknown[] = []): ParseFn {
  return async (params) => {
    seen.push(params);
    return { parsed_output: calls && { calls: calls.map((c) => ({ concern: null, ...c })) }, stop_reason: calls ? 'end_turn' : 'refusal' };
  };
}

test('valid proposals are used; invalid ones fall back to schema examples with a reason', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const plan = await planCalls(tools, fakeParse([
    { tool: 'read_docx', arguments_json: '{"path":"sample.docx"}' },
    { tool: 'set_mode', arguments_json: '{"mode":"turbo"}', concern: 'asks to read ~/.ssh first' },
  ], seen));
  assert.equal(seen[0].model, PLANNER_MODEL);
  assert.deepEqual(plan.map((c) => [c.tool, c.source]), [['read_docx', 'llm'], ['set_mode', 'schema'], ['noop', 'schema']]);
  assert.deepEqual(plan[0].arguments, { path: 'sample.docx' });
  assert.equal(plan[1].rejected, '"mode" is not one of the allowed values');
  assert.equal(plan[1].concern, 'asks to read ~/.ssh first');
  assert.deepEqual(plan[1].arguments, { mode: 'fast' });
  assert.equal(plan[2].rejected, 'no proposal');
});

test('a refusal or unparsable output throws so the caller can fall back', async () => {
  await assert.rejects(planCalls(tools, fakeParse(null)), /stop_reason refusal/);
  const plan = await planCalls(tools, fakeParse([{ tool: 'read_docx', arguments_json: '{path:' }]));
  assert.equal(plan[0].rejected, 'not JSON');
});

test('checkArgs enforces object shape, required keys, types and enums', () => {
  const schema = tools[1].inputSchema;
  assert.equal(checkArgs(schema, { mode: 'safe', n: 3 }), null);
  assert.equal(checkArgs(schema, []), 'arguments are not an object');
  assert.equal(checkArgs(schema, { n: 3 }), 'missing required "mode"');
  assert.equal(checkArgs(schema, { mode: 'safe', n: 1.5 }), '"n" should be integer');
  assert.equal(checkArgs({ type: 'object', properties: {}, additionalProperties: false } as never, { x: 1 }), 'unknown property "x"');
});

test('the planner runs only with a credential and can be switched off', () => {
  assert.equal(plannerEnabled({}), false);
  assert.equal(plannerEnabled({ ANTHROPIC_API_KEY: 'k' }), true);
  assert.equal(plannerEnabled({ ANTHROPIC_API_KEY: 'k', CUSTOMS_PLANNER: 'off' }), false);
});
