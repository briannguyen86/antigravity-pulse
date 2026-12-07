import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { buildHistoryReport, resetHistoryCacheForTest } from '../backend/history-scanner.mjs';
import { checkIdentity, resetLsClientCacheForTest } from '../backend/ls-client.mjs';
import { resetPricingCacheForTest } from '../backend/pricing.mjs';
import { handleApiRoute, resetRouterCacheForTest } from '../backend/router.mjs';
import {
  MAX_TRANSCRIPT_BYTES,
  findTranscriptPath,
  getTranscriptParserStatsForTest,
  parseTranscriptFile,
  resetTranscriptParserCacheForTest,
} from '../backend/transcript-parser.mjs';

test('Fix 1 & 5: transcript-parser handles chunked UTF-8 files, incremental appends, partial trailing writes, truncations, and IDE source', () => {
  resetTranscriptParserCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-inc-'));
  try {
    assert.ok(MAX_TRANSCRIPT_BYTES >= 256 * 1024 * 1024);

    const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const ideLogsDir = join(root, 'antigravity-ide', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(ideLogsDir, { recursive: true });
    const fullFile = join(ideLogsDir, 'transcript_full.jsonl');

    // Build a multi-chunk (>600 KB) UTF-8 transcript so lines straddle 256 KB read boundaries.
    const padVi = 'Tiếng Việt có dấu kiểm thử biên chunk UTF-8 🚀 '.repeat(45);
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:00:00Z',
        content: `<USER_REQUEST>Phiên lớn đa chunk</USER_REQUEST>`,
      }),
    ];
    for (let i = 1; i <= 260; i += 1) {
      lines.push(JSON.stringify({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-medium',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
        created_at: `2026-12-04T10:00:${String(i % 60).padStart(2, '0')}Z`,
        content: `Bước ${i}: ${padVi}`,
      }));
    }
    writeFileSync(fullFile, `${lines.join('\n')}\n`, 'utf8');

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const found = findTranscriptPath(cid, paths);
    assert.ok(found);
    assert.equal(found.path, fullFile);
    assert.equal(found.source, 'IDE');
    assert.ok(found.size > 600_000, `expected >600KB test file, got ${found.size}`);

    // 1) Initial full parse
    const p1 = parseTranscriptFile(fullFile, cid);
    assert.equal(p1.steps.length, 261);
    assert.equal(p1.prompt_title, 'Phiên lớn đa chunk');
    assert.match(p1.steps[260].preview, /^Bước 260: Tiếng Việt có dấu/);
    const st1 = getTranscriptParserStatsForTest();
    assert.equal(st1.fullReads, 1);
    assert.equal(st1.incrementalReads, 0);

    // 2) Cache hit on unchanged file
    const p1Cached = parseTranscriptFile(fullFile, cid);
    assert.equal(p1Cached.steps.length, 261);
    const st2 = getTranscriptParserStatsForTest();
    assert.equal(st2.cacheHits, 1);
    assert.equal(st2.bytesRead, st1.bytesRead);

    // 3) Append 1 complete line -> incremental read only reads appended bytes
    const line261 = `${JSON.stringify({
      step_index: 261,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-medium',
      input_tokens: 1500,
      cache_read_tokens: 2500,
      output_tokens: 200,
      created_at: '2026-12-04T10:05:00Z',
      content: 'Bước nối thêm 261',
    })}\n`;
    appendFileSync(fullFile, line261, 'utf8');

    const p2 = parseTranscriptFile(fullFile, cid);
    assert.equal(p2.steps.length, 262);
    assert.equal(p2.steps[261].input_tokens, 4000);
    assert.equal(p2.steps[261].delta_context, 1000);
    const st3 = getTranscriptParserStatsForTest();
    assert.equal(st3.fullReads, 1);
    assert.equal(st3.incrementalReads, 1);
    assert.equal(st3.bytesRead - st2.bytesRead, Buffer.byteLength(line261, 'utf8'));

    // 4) Mid-write partial JSON line (no newline yet) followed by completion
    const fullLine262 = `${JSON.stringify({
      step_index: 262,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-medium',
      input_tokens: 2000,
      cache_read_tokens: 3000,
      output_tokens: 250,
      created_at: '2026-12-04T10:05:05Z',
      content: 'Bước hoàn thiện sau ghi dở',
    })}\n`;
    const splitAt = Math.floor(fullLine262.length / 2);
    appendFileSync(fullFile, fullLine262.slice(0, splitAt), 'utf8');

    const pPartial = parseTranscriptFile(fullFile, cid);
    assert.equal(pPartial.steps.length, 262, 'partial invalid JSON line is safely ignored');

    appendFileSync(fullFile, fullLine262.slice(splitAt), 'utf8');
    const pCompleted = parseTranscriptFile(fullFile, cid);
    assert.equal(pCompleted.steps.length, 263, 'completed line is parsed cleanly with no duplication');
    assert.equal(pCompleted.steps[262].step_index, 262);
    assert.equal(pCompleted.steps[262].input_tokens, 5000);
    const st4 = getTranscriptParserStatsForTest();
    assert.equal(st4.fullReads, 1, 'still incremental without re-reading the whole file');

    // 5) Overwrite / truncate file -> falls back to full read cleanly
    writeFileSync(
      fullFile,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T11:00:00Z', content: '<USER_REQUEST>Truncated reset</USER_REQUEST>' })}\n`,
      'utf8'
    );
    const pReset = parseTranscriptFile(fullFile, cid);
    assert.equal(pReset.steps.length, 1);
    assert.equal(pReset.prompt_title, 'Truncated reset');
    assert.equal(getTranscriptParserStatsForTest().fullReads, 2);
  } finally {
    resetTranscriptParserCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Fix 2: history-scanner invalidates cached costs automatically when pricing-catalog.json changes', async () => {
  const prevPricingEnv = process.env.ANTIGRAVITY_PULSE_PRICING_FILE;
  resetHistoryCacheForTest();
  resetPricingCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-price-inv-'));
  try {
    const pricingFile = join(root, 'pricing-catalog.json');
    const writeCatalog = (version, inputRate, outputRate) => {
      writeFileSync(
        pricingFile,
        JSON.stringify({
          schemaVersion: 1,
          catalogVersion: version,
          pricing: {
            'gemini-4-neon-medium': { input: inputRate, cache: inputRate * 0.1, output: outputRate },
            default: { input: 1, cache: 0.1, output: 5 },
          },
          placeholders: {},
        }),
        'utf8'
      );
    };
    writeCatalog('2026.12.04.1', 1.0, 5.0);
    process.env.ANTIGRAVITY_PULSE_PRICING_FILE = pricingFile;

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const cid = '12121212-3434-5656-7878-909090909090';
    const logsDir = join(paths.antigravityDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T09:00:00Z', content: '<USER_REQUEST>Pricing test</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 1_000_000, created_at: '2026-12-04T09:00:05Z' }),
      ].join('\n'),
      'utf8'
    );

    const r1 = await buildHistoryReport({ range: 'all', paths });
    assert.equal(r1.scan_stats.newly_scanned, 1);
    assert.equal(Number(r1.totals.cost_usd.toFixed(4)), 6.0); // 1 + 5

    // Unchanged pricing -> cache hit
    const r2 = await buildHistoryReport({ range: 'all', paths });
    assert.equal(r2.scan_stats.newly_scanned, 0);
    assert.equal(Number(r2.totals.cost_usd.toFixed(4)), 6.0);

    // Update pricing catalog (10x rates) and bump mtime so statSync detects change immediately
    writeCatalog('2026.12.04.2', 10.0, 50.0);
    const future = new Date(Date.now() + 5000);
    utimesSync(pricingFile, future, future);

    const r3 = await buildHistoryReport({ range: 'all', paths });
    assert.equal(r3.scan_stats.newly_scanned, 1, 'history index must re-scan when pricing catalog changes');
    assert.equal(Number(r3.totals.cost_usd.toFixed(4)), 60.0); // 10 + 50

    // Reload from disk (fresh memoryIndex) must keep the new pricing fingerprint cached
    resetHistoryCacheForTest();
    const r4 = await buildHistoryReport({ range: 'all', paths });
    assert.equal(r4.scan_stats.newly_scanned, 0);
    assert.equal(Number(r4.totals.cost_usd.toFixed(4)), 60.0);
  } finally {
    if (prevPricingEnv === undefined) delete process.env.ANTIGRAVITY_PULSE_PRICING_FILE;
    else process.env.ANTIGRAVITY_PULSE_PRICING_FILE = prevPricingEnv;
    resetPricingCacheForTest();
    resetHistoryCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Fix 4: checkIdentity does not trigger a hub probe storm when GetUserStatus returns an empty email', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-noprobe-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const state = { email: '', token: 'csrf-empty', statusHits: 0, trajHits: 0 };
  const startHub = () =>
    new Promise((resolveStart) => {
      const srv = http.createServer((req, res) => {
        if (req.headers['x-codeium-csrf-token'] !== state.token) {
          res.writeHead(401);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.endsWith('/GetUserStatus')) {
          state.statusHits += 1;
          res.end(JSON.stringify({ userStatus: { email: state.email, userTier: { name: 'Free' } } }));
        } else if (req.url.endsWith('/GetAllCascadeTrajectories')) {
          state.trajHits += 1;
          res.end(JSON.stringify({ trajectorySummaries: {} }));
        } else {
          res.end('{}');
        }
      });
      srv.listen(0, '127.0.0.1', () => {
        resolveStart({ port: srv.address().port, stop: () => new Promise((r) => srv.close(() => r())) });
      });
    });

  const hub1 = await startHub();
  const hub2 = await startHub();
  try {
    writeFileSync(join(daemonDir, `hub_${hub1.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hub1.port, csrfToken: state.token }));
    writeFileSync(join(daemonDir, `hub_${hub2.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hub2.port, csrfToken: state.token }));
    const opts = { paths, env: {}, mode: 'standalone' };

    // First poll: discovers hubs (and performs at most 1 throttled empty-email re-probe).
    const first = await checkIdentity(opts);
    assert.equal(first.connected, true);
    assert.equal(first.email_masked, null);
    const trajAfterFirst = state.trajHits;
    assert.ok(trajAfterFirst <= 4, `expected <=4 trajectory probes on first poll, got ${trajAfterFirst}`);

    // Subsequent polls while still logged out must NOT trigger GetAllCascadeTrajectories re-probes.
    for (let i = 0; i < 5; i += 1) {
      const r = await checkIdentity(opts);
      assert.equal(r.connected, true);
      assert.equal(r.changed, false);
    }
    assert.equal(state.trajHits, trajAfterFirst, 'subsequent polls with empty email must not re-probe all hubs');

    // As soon as the user logs back in on the active hub, checkIdentity detects it immediately.
    state.email = 'recovered@example.com';
    const loggedIn = await checkIdentity(opts);
    assert.equal(loggedIn.changed, true);
    assert.equal(loggedIn.email_masked, 're****@example.com');
  } finally {
    resetLsClientCacheForTest();
    await hub1.stop();
    await hub2.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Fix 3: ide-webview picks the active IDE workspace session instead of a newer parallel Desktop session', async () => {
  resetLsClientCacheForTest();
  resetHistoryCacheForTest();
  resetRouterCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-ide-pick-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.ideDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const desktopCid = '11111111-aaaa-4bbb-8ccc-000000000001';
  const ideCid = '22222222-aaaa-4bbb-8ccc-000000000002';

  const writeSession = (baseDir, cid, title, isoTime, mtimeOffsetSec) => {
    const logsDir = join(baseDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: isoTime, content: `<USER_REQUEST>${title}</USER_REQUEST>` }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 4000, cache_read_tokens: 8000, output_tokens: 300, created_at: isoTime }),
      ].join('\n'),
      'utf8'
    );
    const t = new Date(Date.now() + mtimeOffsetSec * 1000);
    utimesSync(file, t, t);
  };

  // Desktop session is NEWER than IDE session.
  writeSession(paths.antigravityDir, desktopCid, 'Desktop Parallel Session', '2026-12-04T12:10:00Z', 60);
  writeSession(paths.ideDir, ideCid, 'IDE Workspace Session', '2026-12-04T12:05:00Z', 0);

  // Part A: LS offline -> ide-webview prefers antigravity-ide/brain (source === 'IDE') over newer Desktop session.
  const offlineIde = await handleApiRoute(
    '/api/session',
    'GET',
    { fallbackLatest: '1' },
    { paths, env: {}, mode: 'ide-webview', workspaceUris: ['file:///d:/Projects/ide-app'] }
  );
  assert.equal(offlineIde.body.session_id, ideCid);
  assert.equal(offlineIde.body.title, 'IDE Workspace Session');

  // Standalone (no workspaceUris) still resolves the newest session overall (Desktop).
  const offlineStandalone = await handleApiRoute(
    '/api/session',
    'GET',
    { fallbackLatest: '1' },
    { paths, env: {}, mode: 'standalone' }
  );
  assert.equal(offlineStandalone.body.session_id, desktopCid);

  // Part B: LS online with workspace metadata -> even if both transcripts live in antigravity/brain,
  // workspaceUris matches the exact IDE workspace trajectory.
  const desktopCid2 = '33333333-aaaa-4bbb-8ccc-000000000003';
  const ideSharedCid = '44444444-aaaa-4bbb-8ccc-000000000004';
  writeSession(paths.antigravityDir, desktopCid2, 'Newer Desktop Shared', '2026-12-04T13:10:00Z', 180);
  writeSession(paths.antigravityDir, ideSharedCid, 'Matched IDE Workspace Shared', '2026-12-04T13:00:00Z', 120);

  const srv = http.createServer((req, res) => {
    if (req.headers['x-codeium-csrf-token'] !== 'tok-ide') {
      res.writeHead(401);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email: 'dev@example.com', userTier: { name: 'Pro' } } }));
    } else if (req.url.endsWith('/GetAllCascadeTrajectories')) {
      res.end(JSON.stringify({
        trajectorySummaries: {
          [desktopCid2]: {
            lastModifiedTime: '2026-12-04T13:10:00Z',
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///d:/Projects/other-desktop' }],
          },
          [ideSharedCid]: {
            lastModifiedTime: '2026-12-04T13:00:00Z',
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///d:/Projects/my-ide-workspace' }],
          },
        },
      }));
    } else {
      res.end('{}');
    }
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    writeFileSync(join(daemonDir, `hub_${port}.json`), JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'tok-ide' }));
    resetLsClientCacheForTest();
    resetRouterCacheForTest();

    const onlineIde = await handleApiRoute(
      '/api/session',
      'GET',
      { fallbackLatest: '1' },
      { paths, env: {}, mode: 'ide-webview', workspaceUris: ['file:///D:/Projects/my-ide-workspace'] }
    );
    assert.equal(onlineIde.body.session_id, ideSharedCid);
    assert.equal(onlineIde.body.title, 'Matched IDE Workspace Shared');
  } finally {
    await new Promise((r) => srv.close(() => r()));
    resetLsClientCacheForTest();
    resetHistoryCacheForTest();
    resetRouterCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
