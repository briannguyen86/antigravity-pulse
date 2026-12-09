import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { fetchLiveQuotaState, resetLsClientCacheForTest } from '../backend/ls-client.mjs';
import { buildQuotaReport, normalizeQuotaFraction } from '../backend/quota-pools.mjs';
import { buildModelSwitchHint } from '../backend/quota-forecast.mjs';
import { handleApiRoute } from '../backend/router.mjs';

test('normalizeQuotaFraction handles Proto3 omitted zero when resetTime is in future', () => {
  const now = Date.parse('2026-12-03T05:00:00Z');
  const exhausted = normalizeQuotaFraction({ resetTime: '2026-12-03T09:00:00Z' }, now);
  assert.equal(exhausted.remaining_pct, 0);
  assert.equal(exhausted.used_pct, 100);
  assert.equal(exhausted.reset_in_sec, 4 * 3600);

  // Empty object means disabled/unallocated -> null
  assert.equal(normalizeQuotaFraction({}, now), null);
});

test('buildQuotaReport normalizes 5h/weekly buckets, model quotas, and masks email', () => {
  const now = Date.parse('2026-12-03T05:00:00Z');
  const liveState = {
    connected: true,
    isStale: false,
    fetchedAtMs: now,
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-12-03T09:00:00Z' },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: '2026-12-08T05:00:00Z' },
          ],
        },
        {
          displayName: 'Claude & GPT',
          buckets: [
            { bucketId: 'claude-5h', window: '5h', remainingFraction: 0.5, resetTime: '2026-12-03T07:00:00Z' },
          ],
        },
      ],
    },
    userStatus: {
      email: 'developer@example.com',
      name: 'Alex',
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' },
            quotaInfo: { remainingFraction: 0.9, resetTime: '2026-12-03T09:00:00Z' },
          },
          {
            label: 'Gemini 4 Carbon',
            modelId: 'gemini-4-carbon-disabled',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M670' },
            quotaInfo: {},
          },
        ],
      },
    },
  };

  const report = buildQuotaReport(liveState, now);
  assert.equal(report.connected, true);
  assert.equal(report.account.email_masked, 'de****@example.com');
  assert.equal(report.account.tier_name, 'Google AI Pro');
  assert.equal(report.pools.length, 2);

  const geminiPool = report.pools.find((p) => p.pool_key === 'Gemini');
  assert.equal(geminiPool.bucket_5h.remaining_pct, 90);
  assert.equal(geminiPool.bucket_weekly.remaining_pct, 85);
  assert.equal(geminiPool.tightest_remaining_pct, 85);
  assert.deepEqual(geminiPool.models, ['Gemini 4 Hydrogen (High)']);

  assert.equal(report.model_quotas.length, 2);
  assert.equal(report.model_quotas[0].available, true);
  assert.equal(report.model_quotas[1].available, false);
});

function startMockLsHub({ email, tierName, remainingFraction, workspaceUri, expectedToken }) {
  return new Promise((resolveStart) => {
    const srv = http.createServer((req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== expectedToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { email, userTier: { name: tierName } } }));
      } else if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
        res.end(JSON.stringify({
          groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction }] }],
        }));
      } else if (req.url.endsWith('/GetAllCascadeTrajectories')) {
        res.end(JSON.stringify({
          trajectorySummaries: {
            t1: { workspaces: workspaceUri ? [{ workspaceFolderAbsoluteUri: workspaceUri }] : [] },
          },
        }));
      } else {
        res.end('{}');
      }
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolveStart({ server: srv, port, stop: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

test('multi-hub discovery matches IDE workspace, switches accounts on POST /api/quota/select, and re-probes on forceRefresh without leaking tokens', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-multihub-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const secretA = 'SECRET_CSRF_TOKEN_A';
  const secretB = 'SECRET_CSRF_TOKEN_B';
  const hubA = await startMockLsHub({
    email: 'alpha@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.83,
    workspaceUri: 'file:///c:/workspace/ws-alpha',
    expectedToken: secretA,
  });
  const hubB = await startMockLsHub({
    email: 'beta@example.com',
    tierName: 'Google AI Pro Trial',
    remainingFraction: 0.25,
    workspaceUri: 'file:///c:/workspace/ws-beta',
    expectedToken: secretB,
  });

  try {
    writeFileSync(
      join(daemonDir, `hub_${hubA.port}.json`),
      JSON.stringify({ pid: process.pid, httpPort: hubA.port, csrfToken: secretA })
    );
    // Make Hub B newer by mtimeMs so naive discovery would pick B even for ws-alpha
    writeFileSync(
      join(daemonDir, `hub_${hubB.port}.json`),
      JSON.stringify({ pid: process.pid, httpPort: hubB.port, csrfToken: secretB })
    );

    // 1. Auto mode in IDE matches workspace URI -> picks Hub A despite Hub B existing
    const ideQuota = await fetchLiveQuotaState({
      forceRefresh: true,
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-alpha'],
    });
    const ideReport = buildQuotaReport(ideQuota);
    assert.equal(ideReport.account.email_masked, 'al***@example.com');
    assert.equal(ideReport.available_accounts.length, 2);
    assert.equal(ideReport.pools[0].bucket_5h.remaining_pct, 83);

    // Ensure zero secrets leak in serialized quota report
    const serialized = JSON.stringify(ideReport);
    assert.equal(serialized.includes(secretA), false);
    assert.equal(serialized.includes(secretB), false);

    // 2. Switching account via POST /api/quota/select switches immediately to Hub B
    const bAcc = ideReport.available_accounts.find((a) => a.email_masked.startsWith('be'));
    assert.ok(bAcc);
    const selectRes = await handleApiRoute('/api/quota/select', 'POST', { hubId: bAcc.hub_id }, {
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-alpha'],
    });
    assert.equal(selectRes.status, 200);
    assert.equal(selectRes.body.account.email_masked, 'be**@example.com');
    assert.equal(selectRes.body.pools[0].bucket_5h.remaining_pct, 25);

    // 3. Switching back to Auto + forcing refresh after Hub B exits switches cleanly
    await hubB.stop();
    const autoRes = await handleApiRoute('/api/quota/select', 'POST', { hubId: 'auto' }, {
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-alpha'],
    });
    assert.equal(autoRes.body.account.email_masked, 'al***@example.com');
  } finally {
    resetLsClientCacheForTest();
    await hubA.stop().catch(() => null);
    await hubB.stop().catch(() => null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('multi-window hubs sharing the same account collapse into one entry and survive window close', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-sameacc-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const hubA1 = await startMockLsHub({
    email: 'same@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.91,
    workspaceUri: 'file:///c:/workspace/ws-one',
    expectedToken: 'TOK_1',
  });
  const hubA2 = await startMockLsHub({
    email: 'same@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.91,
    workspaceUri: 'file:///c:/workspace/ws-two',
    expectedToken: 'TOK_2',
  });
  const hubB = await startMockLsHub({
    email: 'other@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.44,
    workspaceUri: 'file:///c:/workspace/ws-three',
    expectedToken: 'TOK_3',
  });

  try {
    writeFileSync(join(daemonDir, `hub_${hubA1.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubA1.port, csrfToken: 'TOK_1' }));
    writeFileSync(join(daemonDir, `hub_${hubA2.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubA2.port, csrfToken: 'TOK_2' }));
    writeFileSync(join(daemonDir, `hub_${hubB.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubB.port, csrfToken: 'TOK_3' }));

    const report = buildQuotaReport(await fetchLiveQuotaState({
      forceRefresh: true,
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-three'],
    }));

    assert.equal(report.available_accounts.length, 2);
    const sameAcc = report.available_accounts.find((a) => a.email_masked.startsWith('sa'));
    assert.ok(sameAcc);
    assert.equal(sameAcc.window_count, 2);
    assert.deepEqual(sameAcc.workspace_names.sort(), ['ws-one', 'ws-two']);

    // Pin same@example.com via one of its hubs, then close that window -> falls back to the sibling window of same@example.com
    const sel = await handleApiRoute('/api/quota/select', 'POST', { hubId: sameAcc.hub_id }, {
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-three'],
    });
    assert.equal(sel.status, 200);
    assert.equal(sel.body.account.email_masked, 'sa**@example.com');

    if (sameAcc.hub_id.endsWith(`:${hubA1.port}`)) await hubA1.stop();
    else await hubA2.stop();

    const afterClose = await handleApiRoute('/api/quota', 'GET', { refresh: '1' }, {
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///C%3A/workspace/ws-three'],
    });
    assert.equal(afterClose.status, 200);
    assert.equal(afterClose.body.account.email_masked, 'sa**@example.com');
    assert.equal(afterClose.body.available_accounts.length, 2);
  } finally {
    resetLsClientCacheForTest();
    await hubA1.stop().catch(() => null);
    await hubA2.stop().catch(() => null);
    await hubB.stop().catch(() => null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('available_accounts groups multiple windows signed into the same account into a single clean entry', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-dedup-acc-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const hubA1 = await startMockLsHub({
    email: 'shared@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.9,
    workspaceUri: 'file:///c:/workspace/workspace-alpha',
    expectedToken: 'tok-a1',
  });
  const hubA2 = await startMockLsHub({
    email: 'shared@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.9,
    workspaceUri: 'file:///c:/workspace/workspace-beta',
    expectedToken: 'tok-a2',
  });
  const hubB = await startMockLsHub({
    email: 'second@example.com',
    tierName: 'Google AI Pro',
    remainingFraction: 0.4,
    workspaceUri: 'file:///c:/workspace/other-proj',
    expectedToken: 'tok-b',
  });

  try {
    writeFileSync(join(daemonDir, `hub_${hubA1.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubA1.port, csrfToken: 'tok-a1' }));
    writeFileSync(join(daemonDir, `hub_${hubA2.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubA2.port, csrfToken: 'tok-a2' }));
    writeFileSync(join(daemonDir, `hub_${hubB.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hubB.port, csrfToken: 'tok-b' }));

    const state = await fetchLiveQuotaState({
      forceRefresh: true,
      paths,
      env: {},
      mode: 'ide-webview',
      workspaceUris: ['file:///c:/workspace/workspace-beta'],
    });
    const report = buildQuotaReport(state);
    assert.equal(report.available_accounts.length, 2);
    const shared = report.available_accounts.find((a) => a.email_masked.startsWith('sh'));
    assert.ok(shared);
    assert.equal(shared.window_count, 2);
    assert.equal(shared.active, true);
    assert.ok(shared.workspace_names.includes('workspace-alpha'));
    assert.ok(shared.workspace_names.includes('workspace-beta'));
  } finally {
    resetLsClientCacheForTest();
    await hubA1.stop().catch(() => null);
    await hubA2.stop().catch(() => null);
    await hubB.stop().catch(() => null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('exhausted weekly pool caps per-model quotaInfo 100% down to 0%, marks exhausted, and recommends an external available pool', () => {
  const now = Date.parse('2026-12-09T02:20:00Z');
  const liveState = {
    connected: true,
    isStale: false,
    fetchedAtMs: now,
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.123, resetTime: '2026-12-14T14:20:00Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.222, resetTime: '2026-12-09T06:40:00Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime: '2026-12-10T08:20:00Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, disabled: true },
          ],
        },
      ],
    },
    userStatus: {
      email: 'developer@example.com',
      userTier: { id: 'pro', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Carbon (Medium)',
            modelId: 'gemini-4-carbon-medium',
            quotaInfo: { remainingFraction: 0.266, resetTime: '2026-12-09T06:40:00Z' },
          },
          {
            label: 'Claude Opus 5.5 (Low)',
            modelId: 'claude-opus-5-5-low',
            quotaInfo: { remainingFraction: 1, resetTime: '2026-12-09T07:20:00Z' },
          },
        ],
      },
    },
  };

  const report = buildQuotaReport(liveState, now);
  const geminiPool = report.pools.find((p) => p.pool_key === 'Gemini');
  const claudePool = report.pools.find((p) => p.pool_key === 'Claude & GPT');

  assert.ok(geminiPool.models.includes('Gemini 4 Carbon (Medium)'));
  assert.equal(claudePool.tightest_remaining_pct, 0);
  // 5h disabled bucket inherits weekly reset timer instead of null/0
  assert.equal(claudePool.bucket_5h.reset_in_sec, 30 * 3600);

  const carbonRow = report.model_quotas.find((m) => m.model_id === 'gemini-4-carbon-medium');
  assert.equal(carbonRow.pool_key, 'Gemini');
  assert.equal(carbonRow.available, true);
  assert.equal(carbonRow.exhausted, false);
  assert.equal(carbonRow.remaining_pct, 12.3);

  const claudeRow = report.model_quotas.find((m) => m.model_id === 'claude-opus-5-5-low');
  assert.equal(claudeRow.available, false);
  assert.equal(claudeRow.exhausted, true);
  assert.equal(claudeRow.remaining_pct, 0);
  assert.equal(claudeRow.reset_in_sec, 30 * 3600);

  const hint = buildModelSwitchHint(claudePool, report.pools, 'vi');
  assert.doesNotMatch(hint, /Claude Sonnet/i);
  assert.match(hint, /Gemini 4 Hydrogen/);
  assert.match(hint, /Gemini Models/);
});
