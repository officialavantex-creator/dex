import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeAlerts, syncAlerts } from '../lib/alerts.js';
import { mockDb, setTestEnv, TEST_ORG } from './helpers.js';

setTestEnv(); // syncAlerts talks to the db: it needs a workspace context

const NOW = Date.parse('2026-11-18T12:00:00Z');
const S = { noUploadDays: 7, subDropPct: 3, twoFaOff: true, strike: true };
const kinds = (a) => a.map((x) => x.kind).sort();
const base = { status: 'active', has_2fa: true, backup_left: 5, backup_total: 8, subs: 1000, last_upload_at: '2026-11-17T00:00:00Z' };

test('healthy channel -> no alerts', () => {
  assert.deepEqual(computeAlerts(base, [{ day: '2026-11-10', subs: 1000 }], S, NOW), []);
});

test('no_upload / twofa_off / strike / backup_low / fetch_failed', () => {
  const a = computeAlerts(
    { ...base, last_upload_at: '2026-11-01T00:00:00Z', has_2fa: false, status: 'strike', backup_left: 2, fetch_failures: 3 },
    [],
    S,
    NOW,
  );
  assert.deepEqual(kinds(a), ['backup_low', 'fetch_failed', 'no_upload', 'strike', 'twofa_off']);
  assert.equal(a.find((x) => x.kind === 'twofa_off').severity, 'danger');
  assert.equal(a.find((x) => x.kind === 'strike').severity, 'danger');
  assert.equal(a.find((x) => x.kind === 'no_upload').severity, 'warn');
  assert.equal(a.find((x) => x.kind === 'backup_low').severity, 'info');
});

test('sub_drop vs 7 days ago', () => {
  const stats = [
    { day: '2026-11-09', subs: 1100 },
    { day: '2026-11-11', subs: 1050 },
    { day: '2026-11-18', subs: 1000 },
  ];
  // vs 2026-11-11 (nearest on/before 7 days ago): 1050 -> 1000 = 4.76% drop
  assert.deepEqual(kinds(computeAlerts(base, stats, S, NOW)), ['sub_drop']);
  assert.deepEqual(kinds(computeAlerts(base, stats, { ...S, subDropPct: 5 }, NOW)), []);
});

test('settings switch alerts off; no codes -> no backup_low', () => {
  const a = computeAlerts({ ...base, has_2fa: false, status: 'strike', backup_left: 0, backup_total: 0 }, [], { ...S, twoFaOff: false, strike: false }, NOW);
  assert.deepEqual(a, []);
});

test('syncAlerts: one open per kind, clears resolved', async () => {
  const fake = {};
  const tables = mockDb(fake, {
    cv_alerts: [
      { id: 'a1', channel_id: 'c1', kind: 'strike', severity: 'danger', handled_at: null },
      { id: 'a2', channel_id: 'c1', kind: 'twofa_off', severity: 'danger', handled_at: null },
    ],
  });
  const r = await syncAlerts('c1', [{ kind: 'twofa_off', severity: 'danger', message: 'x' }, { kind: 'no_upload', severity: 'warn', message: 'y' }], fake);
  assert.deepEqual(r, { added: 1, handled: 1, updated: 1 }); // a2 had no text yet
  const open = tables.cv_alerts.filter((a) => !a.handled_at);
  assert.deepEqual(kinds(open), ['no_upload', 'twofa_off']);
  const again = await syncAlerts('c1', [{ kind: 'twofa_off', severity: 'danger', message: 'x' }, { kind: 'no_upload', severity: 'warn', message: 'y' }], fake);
  assert.deepEqual(again, { added: 0, handled: 0, updated: 0 });
});

// 2026-12-09: an open alert's text follows the condition ("No upload for 8 days" must not stay at 8).
test('syncAlerts: refreshes the text and severity of an alert that stays open', async () => {
  const fake = {};
  const tables = mockDb(fake, {
    cv_alerts: [{ id: 'a1', channel_id: 'c1', kind: 'no_upload', severity: 'warn', message: 'No upload for 8 days.', created_at: '2026-11-01T00:00:00.000Z', handled_at: null }],
  });
  const r = await syncAlerts('c1', [{ kind: 'no_upload', severity: 'warn', message: 'No upload for 30 days.' }], fake);
  assert.deepEqual(r, { added: 0, handled: 0, updated: 1 });
  assert.equal(tables.cv_alerts.length, 1);
  assert.deepEqual(tables.cv_alerts[0], { id: 'a1', channel_id: 'c1', kind: 'no_upload', severity: 'warn', message: 'No upload for 30 days.', created_at: '2026-11-01T00:00:00.000Z', handled_at: null, org_id: TEST_ORG });
});
