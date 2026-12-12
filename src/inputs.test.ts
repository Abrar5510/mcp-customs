import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exampleFromSchema } from './inputs.ts';

test('builds required-only object inputs from a tool schema', () => {
  const schema = {
    type: 'object',
    properties: {
      city: { type: 'string' },
      days: { type: 'integer', minimum: 3 },
      units: { type: 'string', enum: ['metric', 'imperial'] },
      tags: { type: 'array', items: { type: 'string', format: 'email' } },
      optional: { type: 'string' },
    },
    required: ['city', 'days', 'units', 'tags'],
  };
  assert.deepEqual(exampleFromSchema(schema), { city: 'test', days: 3, units: 'metric', tags: ['test@example.com'] });
});

test('prefers const, default and examples; handles anyOf and nullable types', () => {
  assert.equal(exampleFromSchema({ type: 'string', const: 'x' }), 'x');
  assert.equal(exampleFromSchema({ type: 'number', default: 7 }), 7);
  assert.equal(exampleFromSchema({ type: 'string', examples: ['ex'] }), 'ex');
  assert.equal(exampleFromSchema({ anyOf: [{ type: 'boolean' }, { type: 'string' }] }), false);
  assert.equal(exampleFromSchema({ type: ['null', 'string'], minLength: 6 }), 'testxx');
  assert.deepEqual(exampleFromSchema({ type: 'object' }), {});
  assert.equal(exampleFromSchema(undefined), null);
});
