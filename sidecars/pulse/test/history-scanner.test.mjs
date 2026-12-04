import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { buildHistoryReport, resetHistoryCacheForTest } from '../backend/history-scanner.mjs';

test('buildHistoryReport scans multiple sessions, filters by range, and caches index', async () => {
  resetHistoryCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-hist-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const now = new Date('2026-12-03T12:00:00Z');
    const idToday = '11111111-1111-1111-1111-111111111111';
    const idOld = '22222222-2222-2222-2222-222222222222';

    const dirToday = join(paths.antigravityDir, 'brain', idToday, '.system_generated', 'logs');
    const dirOld = join(paths.antigravityDir, 'brain', idOld, '.system_generated', 'logs');
    mkdirSync(dirToday, { recursive: true });
    mkdirSync(dirOld, { recursive: true });

    writeFileSync(
      join(dirToday, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T09:00:00Z', content: '<USER_REQUEST>Today task</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 1000, created_at: '2026-12-03T09:00:05Z' }),
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      join(dirOld, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-10T09:00:00Z', content: '<USER_REQUEST>Old task</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 2000, created_at: '2026-11-10T09:00:05Z' }),
      ].join('\n'),
      'utf8'
    );

    const allRes = await buildHistoryReport({ range: 'all', paths, nowMs: now.getTime() });
    assert.equal(allRes.totals.sessions, 2);
    assert.equal(allRes.totals.calls, 2);
    assert.equal(allRes.scan_stats.newly_scanned, 2);
    assert.equal(allRes.daily_series.length, 2);
    assert.equal(allRes.model_rankings.length, 2);

    // Second scan should hit cache (newly_scanned === 0) and filter today only
    const todayRes = await buildHistoryReport({ range: 'today', paths, nowMs: now.getTime() });
    assert.equal(todayRes.scan_stats.newly_scanned, 0);
    assert.equal(todayRes.totals.sessions, 1);
    assert.equal(todayRes.recent_sessions[0].session_id, idToday);
  } finally {
    resetHistoryCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
