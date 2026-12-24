import assert from 'node:assert/strict';
import test from 'node:test';
import { readUsageReports } from './usage-reports.mjs';

const now = Date.parse('2026-12-24T08:44:00Z');
const report = (sourceId, age, deferred = false) => ({
  id: sourceId + ':owner',
  sourceId,
  fetchedAt: new Date(now - age * 1000).toISOString(),
  report: { status: 'available', windows: [{ id: 'weekly', usedPct: 20 }] },
  ...(deferred ? { refreshDeferred: { retryAt: new Date(now + 60_000).toISOString() } } : {}),
});

test('refreshes only the expired report and preserves the other meter timestamp', async () => {
  const cached = [report('claude', 450), report('codex', 30), report('copilot', 700)];
  const calls = [];
  const raw = { listUsageReports: async options => {
    calls.push(options);
    return { reports: options.forceRefresh ? [report('claude', 0)] : cached };
  }};
  const result = await readUsageReports(raw, () => now);
  assert.deepEqual(calls, [{ forceRefresh: false }, { forceRefresh: true, reportIds: ['claude:owner'] }]);
  assert.equal(result.providers[0].fetchedAt, report('claude', 0).fetchedAt);
  assert.equal(result.providers[1].fetchedAt, cached[1].fetchedAt);
});

test('honors refresh deferral and does not turn stale into fresh', async () => {
  const cached = [report('claude', 450, true), report('codex', 30)];
  const raw = { listUsageReports: async options => {
    assert.equal(options.forceRefresh, false);
    return { reports: cached };
  }};
  const result = await readUsageReports(raw, () => now);
  assert.equal(result.providers[0].fetchedAt, cached[0].fetchedAt);
});

test('fails closed for multiple accounts from one source', async () => {
  const raw = { listUsageReports: async () => ({ reports: [
    report('claude', 2), { ...report('claude', 2), id: 'claude:other' },
  ] }) };
  await assert.rejects(() => readUsageReports(raw, () => now), /Ambiguous claude/);
});
