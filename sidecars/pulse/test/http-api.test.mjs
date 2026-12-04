import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { resetHistoryCacheForTest } from '../backend/history-scanner.mjs';
import { createStandaloneServer } from '../standalone.mjs';

test('standalone server enforces token on non-loopback and serves all APIs/exports', async () => {
  assert.throws(
    () => createStandaloneServer({ host: '0.0.0.0', port: 0, token: '' }),
    /requires --token/i
  );

  resetHistoryCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-http-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const cid = '33333333-4444-5555-6666-777777777777';
  const logsDir = join(paths.antigravityDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T10:00:00Z', content: '<USER_REQUEST>Kiểm tra HTTP API</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 4000, cache_read_tokens: 8000, output_tokens: 500, created_at: '2026-12-03T10:00:04Z' }),
    ].join('\n'),
    'utf8'
  );

  const serverCtrl = createStandaloneServer({
    host: '127.0.0.1',
    port: 0,
    token: 'secret-xyz',
    paths,
  });
  const info = await serverCtrl.start();

  try {
    // Unauthenticated API call -> 401
    const unauth = await fetch(`${info.url}/api/health`);
    assert.equal(unauth.status, 401);

    // Authenticated with Bearer token
    const headers = { Authorization: 'Bearer secret-xyz' };
    const health = await fetch(`${info.url}/api/health`, { headers }).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'standalone');

    // Settings update
    const updated = await fetch(`${info.url}/api/settings`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'en', usdToVnd: 26000 }),
    }).then((r) => r.json());
    assert.equal(updated.language, 'en');
    assert.equal(updated.usdToVnd, 26000);

    // Session report (auto-fallback to latest session)
    const session = await fetch(`${info.url}/api/session?fallbackLatest=1`, { headers }).then((r) => r.json());
    assert.equal(session.session_id, cid);
    assert.equal(session.usd_to_vnd, 26000);

    // CSV export includes UTF-8 BOM on the wire
    const csvRes = await fetch(`${info.url}/api/export?conversationId=${cid}&format=csv`, { headers });
    assert.equal(csvRes.status, 200);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.deepEqual([...csvBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const csvText = csvBuf.subarray(3).toString('utf8');
    assert.ok(csvText.startsWith('StepIndex,TurnIndex,'));
    assert.match(csvText, /gemini-4-neon-medium/);

    // Markdown export
    const mdRes = await fetch(`${info.url}/api/export?conversationId=${cid}&format=md`, { headers });
    assert.equal(mdRes.status, 200);
    const mdText = await mdRes.text();
    assert.match(mdText, /Kiểm tra HTTP API/);

    // Module 2: Smart Handoff API
    const handoff = await fetch(`${info.url}/api/handoff?conversationId=${cid}&lang=en`, { headers }).then((r) => r.json());
    assert.equal(handoff.session_id, cid);
    assert.match(handoff.prompt, /Kiểm tra HTTP API/);

    // Module 3: Static Overhead Audit API
    const audit = await fetch(`${info.url}/api/audit?conversationId=${cid}`, { headers }).then((r) => r.json());
    assert.equal(typeof audit.disk_estimated_tokens, 'number');
    assert.ok(Array.isArray(audit.plugins));

    // Module 4: History Model Efficiency metrics
    const history = await fetch(`${info.url}/api/history?range=30d`, { headers }).then((r) => r.json());
    assert.ok(history.model_rankings.length >= 1);
    assert.equal(typeof history.model_rankings[0].avg_cost_per_call, 'number');
    assert.equal(typeof history.model_rankings[0].cache_hit_pct, 'number');
  } finally {
    await serverCtrl.stop();
    resetHistoryCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
