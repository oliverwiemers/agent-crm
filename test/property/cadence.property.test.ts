import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { DAY_MS } from '../../src/core/clock.ts';
import { makeEnv } from '../helpers.ts';
import { RUNS } from './arbitraries.ts';

const AS_OF = '2026-02-15';
const AS_OF_END = Date.parse('2026-02-15T23:59:59.000Z');
const CADENCE: Record<string, number> = { key: 3, weekly: 7, monthly: 30 };
const KINDS = ['note', 'call', 'meeting', 'email', 'other'];
const CLOCK_KINDS = new Set(['call', 'email', 'meeting']);
const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const hours = fc.integer({ min: 0, max: 24 * 70 });
const iso = (h: number): string => new Date(t0 + h * 3_600_000).toISOString();
const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

const peopleArb = fc.array(fc.record({ tier: fc.constantFrom(null, 'key', 'weekly', 'monthly'), created: hours }), { minLength: 1, maxLength: 5 });
const activityArb = fc.record({ kind: fc.constantFrom(...KINDS), person: fc.nat(10), at: hours });
const activitiesArb = fc.array(activityArb, { maxLength: 8 });

/** The newest activity of any kind at or before as_of, by time then id, per person: what `last_activity` must show. */
function lastActivity(acts: { id: string; kind: string; person: string; at: number }[], person: string): { id: string; kind: string } | null {
  const mine = acts.filter((a) => a.person === person && t0 + a.at * 3_600_000 <= AS_OF_END);
  mine.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return mine[0] ? { id: mine[0].id, kind: mine[0].kind } : null;
}
/** The time of the newest call, email or meeting at or before as_of, or null. */
function lastInteraction(acts: { kind: string; person: string; at: number }[], person: string): string | null {
  const mine = acts.filter((a) => a.person === person && CLOCK_KINDS.has(a.kind) && t0 + a.at * 3_600_000 <= AS_OF_END);
  return mine.length > 0 ? iso(Math.max(...mine.map((a) => a.at))) : null;
}

/** A second, straightforward answer: who is due, as "id:overdue" in the stated order. */
function reference(people: { id: string; tier: string | null; created: number }[], acts: { kind: string; person: string; at: number }[]): string[] {
  const out: { id: string; overdue: number; cadence: number }[] = [];
  for (const p of people) {
    if (p.tier === null) continue;
    const mine = acts.filter((a) => a.person === p.id && CLOCK_KINDS.has(a.kind) && t0 + a.at * 3_600_000 <= AS_OF_END);
    const clock = mine.length > 0 ? t0 + Math.max(...mine.map((a) => a.at)) * 3_600_000 : t0 + p.created * 3_600_000;
    const dueMs = dayStart(clock) + CADENCE[p.tier]! * DAY_MS;
    if (dueMs <= dayStart(AS_OF_END)) out.push({ id: p.id, overdue: (dayStart(AS_OF_END) - dueMs) / DAY_MS, cadence: CADENCE[p.tier]! });
  }
  out.sort((a, b) => b.overdue - a.overdue || a.cadence - b.cadence || (a.id < b.id ? -1 : 1));
  return out.map((o) => `${o.id}:${o.overdue}`);
}

test('I20: cadence due: matches a second implementation; later activities and notes never change it', async () => {
  await fc.assert(fc.asyncProperty(peopleArb, activitiesArb, activitiesArb, async (peopleSpec, acts, extra) => {
    const env = makeEnv();
    try {
      const people: { id: string; tier: string | null; created: number }[] = [];
      for (const [i, p] of peopleSpec.entries()) {
        env.clock.set(iso(p.created));
        const made = await env.ok('person add', { name: `P${i}`, ...(p.tier ? { tier: p.tier } : {}) });
        people.push({ id: made.id, tier: p.tier, created: p.created });
      }
      const log: { id: string; kind: string; person: string; at: number }[] = [];
      const add = async (a: { kind: string; person: number; at: number }): Promise<void> => {
        const person = people[a.person % people.length]!;
        env.clock.set(iso(a.at));
        const made = await env.ok('activity add', { kind: a.kind, body: 'b', person_id: person.id, occurred_at: iso(a.at) });
        log.push({ id: made.id, kind: a.kind, person: person.id, at: a.at });
      };
      for (const a of acts) await add(a);
      const project = (r: any): string[] => r.due.map((d: any) => `${d.person.id}:${d.overdue_days}`);
      const before = await env.ok('cadence due', { as_of: AS_OF, limit: 500 });
      assert.deepEqual(project(before), reference(people, log));
      assert.equal(before.total, before.due.length);
      assert.equal(before.truncated, false);
      assert.ok(before.due.every((d: any) => d.overdue_days >= 0));
      const shown = (r: any, acts2: typeof log): unknown[] => r.due.map((d: any) => [d.last_interaction_at, d.last_activity === null ? null : { id: d.last_activity.id, kind: d.last_activity.kind }, lastInteraction(acts2, d.person.id), lastActivity(acts2, d.person.id)]);
      for (const [shownInteraction, shownActivity, expectedInteraction, expectedActivity] of shown(before, log) as any[]) {
        assert.equal(shownInteraction, expectedInteraction);
        assert.deepEqual(shownActivity, expectedActivity);
      }

      // after as_of any kind; before as_of only notes
      const later = extra.map((a) => ({ ...a, at: 24 * 46 + a.at % 500 }));
      for (const a of later) await add(a);
      for (const a of extra) await add({ ...a, kind: 'note' });
      const after = await env.ok('cadence due', { as_of: AS_OF, limit: 500 });
      assert.deepEqual(project(after), project(before));
      assert.deepEqual(after.due.map((d: any) => [d.due_at, d.last_interaction_at]), before.due.map((d: any) => [d.due_at, d.last_interaction_at]));
      assert.equal(after.total, before.total);
      // a note before as_of may be newer than the last call, so last_activity may change; it must still be the newest activity of any kind at or before as_of
      for (const [shownInteraction, shownActivity, expectedInteraction, expectedActivity] of shown(after, log) as any[]) {
        assert.equal(shownInteraction, expectedInteraction);
        assert.deepEqual(shownActivity, expectedActivity);
      }
    } finally { env.dispose(); }
  }), { numRuns: RUNS });
});
