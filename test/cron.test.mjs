// Scheduled jobs. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { parseCron, createScheduler } = createRequire(import.meta.url)('../cron.js');
const at = (s) => new Date(s + 'Z');

test('five-field schedules, in UTC', () => {
  assert.ok(parseCron('*/15 * * * *')(at('2026-12-26T10:45:00'))); assert.ok(!parseCron('*/15 * * * *')(at('2026-12-26T10:46:00')));
  assert.ok(parseCron('41 6 * * *')(at('2026-12-26T06:41:00'))); assert.ok(!parseCron('41 6 * * *')(at('2026-12-26T18:41:00')));
  assert.ok(parseCron('0 0 1 * *')(at('2027-01-01T00:00:00'))); assert.ok(!parseCron('0 0 1 * *')(at('2027-01-02T00:00:00')));
  assert.ok(parseCron('0 9 * * 1-5')(at('2026-12-25T09:00:00'))); assert.ok(!parseCron('0 9 * * 1-5')(at('2026-12-26T09:00:00')));
  assert.ok(parseCron('0 9 * * 7')(at('2026-12-27T09:00:00')), '7 is Sunday'); assert.ok(parseCron('0 9 * * SUN')(at('2026-12-27T09:00:00')));
  assert.ok(parseCron('5/20 1,2 * * *')(at('2026-12-26T02:25:00')));
  assert.ok(parseCron('0 0 13 * 5')(at('2026-12-25T00:00:00')), 'either day field is enough');
  for (const bad of ['* * * *', '61 * * * *', '* 25 * * *', 'x * * * *', '*/0 * * * *', '9-3 * * * *']) assert.throws(() => parseCron(bad), bad);
});

test('a job still running is skipped, a bad schedule is reported once, and jobs share the limit', async () => {
  const logs = []; const calls = []; let release; const gate = new Promise((r) => (release = r)); let most = 0, now = 0;
  const app = { slug: 'a', jobs: [{ path: '/1', schedule: '* * * * *' }, { path: '/2', schedule: '* * * * *' }, { path: '/3', schedule: '* * * * *' }, { path: '/bad', schedule: 'nope' }] };
  const s = createScheduler({ apps: () => [app], jobsOf: (x) => x.jobs, log: (m) => logs.push(m), atOnce: 2, call: async (_, j) => { calls.push(j.path); most = Math.max(most, ++now); await gate; now--; if (j.path === '/2') throw new Error('down'); return '200'; } });
  s.tick(at('2026-12-26T10:00:00')); await new Promise((r) => setTimeout(r, 5));
  s.tick(at('2026-12-26T10:01:00')); await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls, ['/1', '/2']);
  release(); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['/1', '/2', '/3'], 'no repeats'); assert.equal(most, 2);
  assert.equal(logs.filter((l) => l.includes('/bad')).length, 1); assert.ok(logs.some((l) => l.includes('failed: down')));
});
