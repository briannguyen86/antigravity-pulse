import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { buildHistoryReport, resetHistoryCacheForTest } from '../backend/history-scanner.mjs';
import { buildVsixPackage } from '../scripts/build-vsix.mjs';

test('getRuntimePaths & history-scanner include antigravity-ide transcripts alongside desktop/cli', async () => {
  resetHistoryCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-ide-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    assert.ok(paths.brainDirs.some((d) => d.includes('antigravity-ide')));
    assert.ok(paths.daemonDirs.some((d) => d.includes('antigravity-ide')));

    const cid = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const ideLogsDir = join(paths.ideDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(ideLogsDir, { recursive: true });
    writeFileSync(
      join(ideLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T12:00:00Z', content: '<USER_REQUEST>IDE session check</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 3000, cache_read_tokens: 6000, output_tokens: 400, created_at: '2026-12-03T12:00:04Z' }),
      ].join('\n'),
      'utf8'
    );

    const hist = await buildHistoryReport({ range: 'all', paths });
    assert.equal(hist.totals.sessions, 1);
    assert.equal(hist.recent_sessions[0].session_id, cid);
    assert.equal(hist.recent_sessions[0].title, 'IDE session check');
  } finally {
    resetHistoryCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildVsixPackage produces a valid ZIP archive containing manifest, extension.js, and bundled Pulse backend', () => {
  const res = buildVsixPackage();
  assert.ok(existsSync(res.outPath));
  assert.ok(res.bytes > 50_000);
  assert.ok(res.fileCount >= 20);

  const buf = readFileSync(res.outPath);
  // ZIP local file header magic: PK\x03\x04
  assert.deepEqual([...buf.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  // Filenames appear inside central directory / local headers
  const textView = buf.toString('latin1');
  assert.ok(textView.includes('[Content_Types].xml'));
  assert.ok(textView.includes('extension.vsixmanifest'));
  assert.ok(textView.includes('extension/extension.js'));
  assert.ok(textView.includes('extension/pulse/web/index.html'));
  assert.ok(textView.includes('extension/pulse/pricing-catalog.json'));
});
