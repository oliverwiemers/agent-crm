import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/core/validate.ts';
import type { Schema } from '../src/core/validate.ts';

const ok = (s: Schema, v: unknown) => assert.equal(validate(s, v).ok, true);
const bad = (s: Schema, v: unknown) => assert.equal(validate(s, v).ok, false);

test('type: each primitive', () => {
  ok({ type: 'string' }, 'a'); bad({ type: 'string' }, 1);
  ok({ type: 'number' }, 1.5); bad({ type: 'number' }, '1');
  ok({ type: 'boolean' }, false); bad({ type: 'boolean' }, 0);
  ok({ type: 'object' }, {}); bad({ type: 'object' }, []);
  ok({ type: 'array' }, []); bad({ type: 'array' }, {});
  ok({ type: 'null' }, null); bad({ type: 'null' }, 0);
});
test('type: union with null', () => { const s: Schema = { type: ['string', 'null'] }; ok(s, null); ok(s, 'x'); bad(s, 3); });
test('integer must be a safe integer; number must be finite', () => {
  ok({ type: 'integer' }, Number.MAX_SAFE_INTEGER); ok({ type: 'integer' }, -Number.MAX_SAFE_INTEGER);
  bad({ type: 'integer' }, 2 ** 53); bad({ type: 'integer' }, -(2 ** 53)); bad({ type: 'integer' }, 1e300);
  bad({ type: 'number' }, Infinity); bad({ type: 'number' }, NaN); ok({ type: 'number' }, 1e300);
});

test('type: a string is not accepted for integer', () => { ok({ type: 'integer' }, 3); bad({ type: 'integer' }, '3'); bad({ type: 'integer' }, 3.5); });
test('enum', () => { ok({ enum: ['a', 'b'] }, 'a'); bad({ enum: ['a', 'b'] }, 'c'); });
test('required', () => {
  const s: Schema = { type: 'object', required: ['a'], properties: { a: { type: 'string' } } };
  ok(s, { a: 'x' });
  const r = validate(s, {});
  assert.deepEqual(r.ok === false && r.errors.map((e) => e.path), ['a']);
});
test('additionalProperties false', () => {
  const s: Schema = { type: 'object', properties: { a: {} }, additionalProperties: false };
  ok(s, { a: 1 });
  const r = validate(s, { a: 1, b: 2 });
  assert.deepEqual(r.ok === false && r.errors.map((e) => e.path), ['b']);
});
test('additional properties are kept by default', () => {
  const r = validate({ type: 'object', properties: { a: {} } }, { a: 1, b: 2 });
  assert.deepEqual(r.ok && r.value, { a: 1, b: 2 });
});
test('items, with dotted error path such as to.1', () => {
  const s: Schema = { type: 'object', properties: { to: { type: 'array', items: { type: 'string', format: 'email' } } } };
  ok(s, { to: ['a@b.co', 'c@d.co'] });
  const r = validate(s, { to: ['a@b.co', 'nope'] });
  assert.deepEqual(r.ok === false && r.errors.map((e) => e.path), ['to.1']);
});
test('minLength and maxLength', () => { const s: Schema = { type: 'string', minLength: 2, maxLength: 3 }; bad(s, 'a'); ok(s, 'ab'); ok(s, 'abc'); bad(s, 'abcd'); });
test('minItems and maxItems', () => { const s: Schema = { type: 'array', minItems: 1, maxItems: 2 }; bad(s, []); ok(s, [1]); ok(s, [1, 2]); bad(s, [1, 2, 3]); });
test('minimum and maximum', () => { const s: Schema = { type: 'number', minimum: 1, maximum: 5 }; bad(s, 0); ok(s, 1); ok(s, 5); bad(s, 6); });
test('pattern', () => { const s: Schema = { type: 'string', pattern: '^[a-z]+$' }; ok(s, 'abc'); bad(s, 'ab1'); });
test('format email', () => { const s: Schema = { type: 'string', format: 'email' }; ok(s, 'a@b.co'); bad(s, 'a@b'); bad(s, 'a b@c.co'); });
test('format date', () => { const s: Schema = { type: 'string', format: 'date' }; ok(s, '2026-12-09'); bad(s, '2026-13-09'); bad(s, '2026-02-30'); bad(s, '12/09/2026'); });
test('format date-time', () => {
  const s: Schema = { type: 'string', format: 'date-time' };
  ok(s, '2026-12-09T10:00:00Z'); ok(s, '2026-12-09T10:00:00.123+02:00');
  bad(s, '2026-12-09'); bad(s, '2026-12-09T25:00:00Z'); bad(s, '2026-12-09T10:00:00');
});
test('default is applied to missing properties and never overrides', () => {
  const s: Schema = { type: 'object', properties: { n: { type: 'integer', default: 10 }, tags: { type: 'array', default: [] } } };
  const r = validate(s, {});
  assert.deepEqual(r.ok && r.value, { n: 10, tags: [] });
  const r2 = validate(s, { n: 3 });
  assert.deepEqual(r2.ok && r2.value, { n: 3, tags: [] });
});
test('defaults are copies, not shared references', () => {
  const s: Schema = { type: 'object', properties: { tags: { type: 'array', default: [] } } };
  const a = validate(s, {}); const b = validate(s, {});
  assert.ok(a.ok && b.ok && a.value !== b.value);
  assert.notEqual((a.ok && (a.value as { tags: unknown[] }).tags), (b.ok && (b.value as { tags: unknown[] }).tags));
});
test('does not coerce types and does not mutate input', () => {
  const input = { n: '5' };
  bad({ type: 'object', properties: { n: { type: 'number' } } }, input);
  assert.deepEqual(input, { n: '5' });
});
test('nested defaults are applied inside objects and arrays', () => {
  const s: Schema = { type: 'array', items: { type: 'object', properties: { k: { type: 'string', default: 'x' } } } };
  const r = validate(s, [{}, { k: 'y' }]);
  assert.deepEqual(r.ok && r.value, [{ k: 'x' }, { k: 'y' }]);
});
test('inherited property names are not declared properties', () => {
  const s: Schema = { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false };
  for (const key of ['toString', 'constructor', 'hasOwnProperty']) bad(s, { name: 'x', [key]: 'y' });
  const parsed = JSON.parse('{"name":"x","__proto__":{"role":"admin"}}');
  bad(s, parsed);
  const open = validate({ type: 'object', properties: { name: { type: 'string' } } }, parsed);
  assert.ok(open.ok);
  assert.equal(Object.getPrototypeOf(open.value), Object.prototype, 'the output object keeps its prototype');
});
test('inherited keys do not satisfy required or suppress defaults', () => {
  bad({ type: 'object', required: ['toString'], properties: { toString: { type: 'string' } } }, {});
  const withDefault = validate({ type: 'object', properties: { valueOf: { type: 'string', default: 'd' } } }, {});
  assert.ok(withDefault.ok);
  assert.equal(Object.hasOwn(withDefault.value as object, 'valueOf'), true);
  assert.equal((withDefault.value as { valueOf: unknown }).valueOf, 'd');
  const inheritedInput = Object.create({ name: 'x' }) as Record<string, unknown>;
  bad({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } }, inheritedInput);
});

test('date-time and date must parse to a real instant', () => {
  const dt: Schema = { type: 'string', format: 'date-time' };
  ok(dt, '2026-01-01T00:00:00Z'); ok(dt, '2026-01-01T00:00:00.5+02:00');
  bad(dt, '2026-01-01T00:00:60Z'); bad(dt, '2026-01-01T00:00:00+99:99');
  ok({ type: 'string', format: 'date' }, '2026-01-31'); bad({ type: 'string', format: 'date' }, '2026-02-30');
});

const nested = (levels: number): unknown => { let v: unknown = 1; for (let i = 0; i < levels; i++) v = { a: v }; return v; };

test('a string that is not well-formed Unicode is refused at any depth, as a value or a property name', () => {
  const s: Schema = { type: 'object', properties: { name: { type: 'string' }, custom: { type: 'object' }, tags: { type: 'array', items: { type: 'string' } } } };
  ok(s, { name: 'a\u0000b c😀' });
  for (const value of [{ name: 'a\0b\uD800c' }, { name: '\uDC00' }, { custom: { deep: { er: ['x', 'y\uD800'] } } }, { tags: ['ok', 'z\uDFFF'] }, { custom: { ['k\uD800']: 1 } }]) {
    const r = validate(s, value);
    assert.equal(r.ok, false, JSON.stringify(value));
    assert.match(r.ok ? '' : r.errors[0]!.message, /well-formed/);
  }
});

test('JSON nested deeper than 32 levels is refused before any recursive walk; 32 levels pass', () => {
  const s: Schema = { type: 'object', properties: { custom: { type: 'object' } } };
  ok(s, { custom: nested(31) });
  const r = validate(s, { custom: nested(32) });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors[0]!.message, /nested deeper than 32 levels/);
  const deep = validate(s, { custom: nested(20_000) });
  assert.equal(deep.ok, false);
  assert.deepEqual(deep.ok ? null : deep.errors.map((e) => e.path), ['custom']);
});
