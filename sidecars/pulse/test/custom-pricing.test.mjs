import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths, normalizeCustomPricing, saveSettings } from '../backend/config.mjs';
import { exportSessionCsv, exportSessionMarkdown, exportSessionModelsCsv } from '../backend/exporter.mjs';
import { buildHistoryReport, resetHistoryCacheForTest } from '../backend/history-scanner.mjs';
import {
  computeTokenCost,
  getEffectivePricingCatalog,
  getPricingCatalogFingerprint,
  lookupPricingEntry,
} from '../backend/pricing.mjs';
import { handleApiRoute, resetRouterCacheForTest } from '../backend/router.mjs';
import { buildSessionReport } from '../backend/session-analytics.mjs';

test('normalizeCustomPricing sanitizes keys, supports rate aliases, and blocks prototype keys', () => {
  const input = JSON.parse(
    '{"__proto__":{"input":99,"cache":9,"output":99},"constructor":{"input":5},"Claude-Sonnet-4-6":{"input_per_1m":2.5,"cacheRead":0.25,"output_per_1m":12.5},"bad-neg":{"input":-1,"cache":-2,"output":-3},"free-proxy":{"input":0,"cache":0,"output":0}}'
  );
  const norm = normalizeCustomPricing(input);
  assert.equal(Object.prototype.hasOwnProperty.call(norm, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(norm, 'constructor'), false);
  assert.equal(norm['bad-neg'], undefined);
  assert.deepEqual(norm['claude-sonnet-4-6'], { input: 2.5, cache: 0.25, output: 12.5 });
  assert.deepEqual(norm['free-proxy'], { input: 0, cache: 0, output: 0 });

  // Also supports nested { pricing: { ... } } JSON format (compatible with pricing-catalog.json)
  const wrapped = normalizeCustomPricing({ pricing: { 'vts-model-x': { input: 1.2, cached: 0.12, output: 6.0 } } });
  assert.deepEqual(wrapped['vts-model-x'], { input: 1.2, cache: 0.12, output: 6.0 });
});

test('computeTokenCost applies custom pricing and separates uncached input vs cache read', () => {
  const custom = {
    'claude-sonnet-4-6': { input: 2.0, cache: 0.2, output: 10.0 },
    default: { input: 5.0, cache: 0.5, output: 20.0 },
  };
  const hit = lookupPricingEntry('claude-sonnet-4-6', Date.now(), custom);
  assert.equal(hit.source, 'custom');
  assert.equal(hit.entry.input, 2.0);
  assert.equal(hit.entry.cache, 0.2);

  // 500k uncached input ($1.00) + 1M cached read ($0.20) + 100k output ($1.00) = $2.20
  const cost = computeTokenCost('claude-sonnet-4-6', 500_000, 1_000_000, 100_000, Date.now(), custom);
  assert.equal(cost.costSource, 'custom');
  assert.equal(Number(cost.inputCost.toFixed(6)), 1.0);
  assert.equal(Number(cost.cacheCost.toFixed(6)), 0.2);
  assert.equal(Number(cost.outputCost.toFixed(6)), 1.0);
  assert.equal(Number(cost.totalCost.toFixed(6)), 2.2);
  assert.equal(Number(cost.cacheSaved.toFixed(6)), 1.8);
  assert.deepEqual(cost.rates, { input: 2.0, cache: 0.2, output: 10.0 });

  // Unknown model falls back to custom default override
  const fallback = computeTokenCost('custom-proxy-unknown', 1_000_000, 0, 0, Date.now(), custom);
  assert.equal(fallback.costSource, 'custom');
  assert.equal(Number(fallback.totalCost.toFixed(6)), 5.0);

  // Fingerprint changes when custom pricing changes
  const fpDefault = getPricingCatalogFingerprint('', {});
  const fpCustom = getPricingCatalogFingerprint('', custom);
  assert.notEqual(fpDefault, fpCustom);
});

test('mid-session model switch, custom pricing API, history invalidation, and Models CSV export', async () => {
  resetHistoryCacheForTest();
  resetRouterCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-custom-price-'));
  try {
    const cid = 'bbbbbbbb-1111-2222-3333-444444444444';
    const logsDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-20T10:00:00Z', content: '<USER_REQUEST>Compare VTS API billing</USER_REQUEST>' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-20T10:00:05Z',
          model: 'claude-sonnet-4-6',
          input_tokens: 100_000,
          cache_read_tokens: 400_000,
          output_tokens: 10_000,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-20T10:01:05Z',
          model: 'gemini-4-neon-medium',
          input_tokens: 200_000,
          cache_read_tokens: 800_000,
          output_tokens: 20_000,
        }),
      ].join('\n'),
      'utf8'
    );

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const ctx = { paths, mode: 'standalone', env: {} };

    // 1. Baseline history scan with built-in pricing
    const histBefore = await buildHistoryReport({ range: 'all', paths });
    assert.equal(histBefore.totals.sessions, 1);

    // 2. Save custom pricing via POST /api/pricing (merge)
    const setRes = await handleApiRoute(
      '/api/pricing',
      'POST',
      {
        mode: 'merge',
        customPricing: {
          'claude-sonnet-4-6': { input: 1.0, cache: 0.1, output: 5.0 },
          'gemini-4-neon-medium': { input: 2.0, cache: 0.25, output: 10.0 },
        },
      },
      ctx
    );
    assert.equal(setRes.status, 200);
    assert.equal(Object.keys(setRes.body.custom_pricing).length, 2);

    // 3. GET /api/pricing returns effective catalog with custom entries marked
    const getRes = await handleApiRoute('/api/pricing', 'GET', {}, ctx);
    assert.equal(getRes.status, 200);
    assert.ok(getRes.body.models.some((m) => m.model === 'claude-sonnet-4-6' && m.source === 'custom'));

    // 4. Session report uses custom rates for BOTH models in the same session
    // Step 1 (claude-sonnet-4-6): 0.1M * 1.0 + 0.4M * 0.1 + 0.01M * 5.0 = 0.10 + 0.04 + 0.05 = 0.19
    // Step 2 (gemini-4-neon-medium): 0.2M * 2.0 + 0.8M * 0.25 + 0.02M * 10.0 = 0.40 + 0.20 + 0.20 = 0.80
    // Total = 0.99
    const sess = buildSessionReport(cid, {
      paths,
      settings: saveSettings({}, paths),
    });
    assert.equal(sess.models.length, 2);
    assert.equal(Number(sess.totals.total_cost.toFixed(6)), 0.99);
    const sonnetModel = sess.models.find((m) => m.model === 'claude-sonnet-4-6');
    const neonModel = sess.models.find((m) => m.model === 'gemini-4-neon-medium');
    assert.ok(sonnetModel && neonModel);
    assert.equal(sonnetModel.uncached_input_tokens, 100_000);
    assert.equal(sonnetModel.cached_tokens, 400_000);
    assert.equal(Number(sonnetModel.cost.toFixed(6)), 0.19);
    assert.equal(sonnetModel.cost_source, 'custom');
    assert.equal(Number(neonModel.cost.toFixed(6)), 0.8);
    assert.equal(neonModel.cost_source, 'custom');

    // 5. History index automatically re-scans because customPricing fingerprint changed
    const histAfter = await buildHistoryReport({ range: 'all', paths });
    assert.equal(histAfter.scan_stats.newly_scanned, 1);
    assert.equal(Number(histAfter.totals.cost_usd.toFixed(6)), 0.99);

    // 6. Export CSV (per-step) and Models CSV (per-model reconciliation) & Markdown
    const stepCsv = exportSessionCsv(sess, { usdToVnd: 25500 });
    assert.ok(stepCsv.includes('UncachedInputTokens,CachedTokens,TotalInputTokens'));
    assert.ok(stepCsv.includes('SessionId,PriceSource,InputRatePer1M,CacheRatePer1M,OutputRatePer1M,InputCostUSD,CacheCostUSD,OutputCostUSD'));
    assert.ok(stepCsv.includes('claude-sonnet-4-6'));
    assert.ok(stepCsv.includes('gemini-4-neon-medium'));

    const modelsCsvRes = await handleApiRoute(
      '/api/export',
      'GET',
      { conversationId: cid, format: 'models-csv' },
      ctx
    );
    assert.equal(modelsCsvRes.status, 200);
    assert.match(modelsCsvRes.headers['Content-Disposition'], /models\.csv/);
    const modelsCsv = modelsCsvRes.rawBody.replace(/^\uFEFF/, '');
    assert.ok(modelsCsv.startsWith('SessionId,ModelId,ModelLabel,Family,Steps,UncachedInputTokens,CachedTokens,TotalInputTokens,OutputTokens,PriceSource,'));
    const lines = modelsCsv.trim().split(/\r?\n/);
    assert.equal(lines.length, 3, 'header + 2 switched models');
    assert.ok(modelsCsv.includes(`${cid},claude-sonnet-4-6,`));
    assert.ok(modelsCsv.includes(`${cid},gemini-4-neon-medium,`));

    const md = exportSessionMarkdown(sess, 'vi', 'BOTH');
    assert.ok(md.includes('`claude-sonnet-4-6`'));
    assert.ok(md.includes('`gemini-4-neon-medium`'));

    // 7. Delete single custom rate & reset all
    const delRes = await handleApiRoute('/api/pricing', 'POST', { mode: 'delete', model: 'claude-sonnet-4-6' }, ctx);
    assert.equal(Object.keys(delRes.body.custom_pricing).length, 1);
    assert.equal(delRes.body.custom_pricing['claude-sonnet-4-6'], undefined);

    const resetRes = await handleApiRoute('/api/pricing', 'POST', { mode: 'reset' }, ctx);
    assert.deepEqual(resetRes.body.custom_pricing, {});

    const eff = getEffectivePricingCatalog({});
    assert.ok(eff.models.length > 10);
  } finally {
    resetHistoryCacheForTest();
    resetRouterCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
