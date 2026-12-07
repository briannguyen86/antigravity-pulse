import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths, normalizeSettings, saveSettings } from '../backend/config.mjs';
import { buildDigestFromReports } from '../backend/digest.mjs';
import { resetHistoryCacheForTest } from '../backend/history-scanner.mjs';
import { resetLsClientCacheForTest } from '../backend/ls-client.mjs';
import {
  buildProactiveAlerts,
  computeBudgetStatus,
  computeBucketForecast,
  enrichQuotaReportWithForecastAndBudget,
  recordQuotaSamples,
  resetQuotaForecastCacheForTest,
} from '../backend/quota-forecast.mjs';
import { handleApiRoute } from '../backend/router.mjs';

test('Settings: dailyBudgetUsd, monthlyBudgetUsd, budgetWarnPct, proactiveAlerts normalize safely', () => {
  const def = normalizeSettings({});
  assert.equal(def.dailyBudgetUsd, 0);
  assert.equal(def.monthlyBudgetUsd, 0);
  assert.equal(def.budgetWarnPct, 80);
  assert.equal(def.proactiveAlerts, true);

  const custom = normalizeSettings({
    dailyBudgetUsd: 12.345,
    monthlyBudgetUsd: -5,
    budgetWarnPct: 120,
    proactiveAlerts: false,
  });
  assert.equal(custom.dailyBudgetUsd, 12.35);
  assert.equal(custom.monthlyBudgetUsd, 0);
  assert.equal(custom.budgetWarnPct, 80);
  assert.equal(custom.proactiveAlerts, false);

  const clampedWarn = normalizeSettings({ budgetWarnPct: 30 });
  assert.equal(clampedWarn.budgetWarnPct, 80);
  const validWarn = normalizeSettings({ budgetWarnPct: 92.6 });
  assert.equal(validWarn.budgetWarnPct, 93);
});

test('Quota Forecast: EMA burn-rate predicts depletion before reset, resets cleanly on refill, and never stores raw email', () => {
  resetQuotaForecastCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-fc-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const baseMs = Date.parse('2026-12-07T10:00:00Z');
    const resetIso = new Date(baseMs + 4 * 3600 * 1000).toISOString();

    const makeReport = (remGemini, remClaude = 85, resetTime = resetIso) => ({
      connected: true,
      active_hub_id: 'hub-1',
      account: { email_masked: 'de****@example.com', tier_name: 'Google AI Pro' },
      pools: [
        {
          pool_key: 'Gemini',
          pool_label: 'Gemini Models',
          tightest_remaining_pct: remGemini,
          bucket_5h: { remaining_pct: remGemini, reset_time: resetTime, reset_in_sec: Math.round((Date.parse(resetTime) - baseMs) / 1000) },
          bucket_weekly: { remaining_pct: 90, reset_time: new Date(baseMs + 5 * 24 * 3600 * 1000).toISOString(), reset_in_sec: 5 * 24 * 3600 },
        },
        {
          pool_key: 'Claude & GPT',
          pool_label: 'Claude & GPT',
          tightest_remaining_pct: remClaude,
          bucket_5h: { remaining_pct: remClaude, reset_time: resetTime, reset_in_sec: 4 * 3600 },
          bucket_weekly: null,
        },
      ],
    });

    // Simulate 3 samples over 30 minutes: 70% -> 55% -> 40% (60%/h burn rate -> ~40m left before 3.5h reset)
    recordQuotaSamples(makeReport(70), { paths, nowMs: baseMs });
    recordQuotaSamples(makeReport(55), { paths, nowMs: baseMs + 15 * 60_000 });
    const t2 = baseMs + 30 * 60_000;
    const reportAt30m = makeReport(40);
    reportAt30m.pools[0].bucket_5h.reset_in_sec = 3.5 * 3600;
    const enriched = enrichQuotaReportWithForecastAndBudget(reportAt30m, {
      paths,
      settings: { language: 'vi', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, budgetWarnPct: 80, proactiveAlerts: true },
      historyEntries: {},
      nowMs: t2,
    });

    const gemFc = enriched.pools[0].forecast;
    assert.ok(gemFc);
    assert.equal(gemFc.status, 'at_risk');
    assert.equal(gemFc.severity, 'critical'); // <= 60m left and before reset
    assert.ok(gemFc.burn_rate_pct_per_hour >= 55 && gemFc.burn_rate_pct_per_hour <= 65);
    assert.equal(gemFc.will_exhaust_before_reset, true);
    assert.ok(gemFc.eta_exhaust_sec <= 2800 && gemFc.eta_exhaust_sec >= 2000);
    assert.match(gemFc.switch_hint, /Gemini 4 Hydrogen/);
    assert.match(gemFc.switch_hint, /Claude & GPT/);

    assert.ok(enriched.alerts.some((a) => a.code === 'quota_burn_critical'));

    // Disk file must never contain raw or even unexpected secrets
    const diskText = readFileSync(paths.quotaSamplesFile, 'utf8');
    assert.equal(diskText.includes('de****@example.com'), false);

    // Refill / reset boundary: quota jumps back up to 100% -> old burn samples are ignored -> status = 'idle'
    const tReset = baseMs + 4 * 3600 * 1000;
    const nextResetIso = new Date(tReset + 5 * 3600 * 1000).toISOString();
    const { seriesMap } = recordQuotaSamples(makeReport(100, 100, nextResetIso), { paths, nowMs: tReset });
    const afterResetFc = computeBucketForecast(
      seriesMap['Gemini:5h'],
      { remaining_pct: 100, reset_in_sec: 5 * 3600, reset_time: nextResetIso },
      '5h',
      tReset
    );
    assert.equal(afterResetFc.status, 'idle');
    assert.equal(afterResetFc.burn_rate_pct_per_hour, 0);
    assert.equal(afterResetFc.will_exhaust_before_reset, false);
  } finally {
    resetQuotaForecastCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Budget Engine: computes daily & monthly spend, warn/exceeded states, projections, and proactive alerts', () => {
  const nowMs = new Date(2026, 11, 7, 12, 0, 0).getTime(); // 2026-12-07 12:00 local
  const entries = {
    s1: {
      daily: {
        '2026-12-07': { cost_usd: 4.5 },
        '2026-12-05': { cost_usd: 20.0 },
        '2026-11-28': { cost_usd: 99.0 }, // previous month -> excluded from monthly
      },
    },
    s2: {
      daily: {
        '2026-12-07': { cost_usd: 4.0 },
      },
    },
  };

  const status = computeBudgetStatus(
    entries,
    { dailyBudgetUsd: 10, monthlyBudgetUsd: 25, budgetWarnPct: 80, usdToVnd: 25500, proactiveAlerts: true },
    nowMs
  );

  assert.equal(status.today_key, '2026-12-07');
  assert.equal(status.month_key, '2026-12');
  assert.equal(status.daily.spent_usd, 8.5);
  assert.equal(status.daily.used_pct, 85);
  assert.equal(status.daily.status, 'warn');
  assert.ok(status.daily.projected_usd > 16);

  // Monthly = 8.5 + 20.0 = 28.5 > 25 -> exceeded
  assert.equal(status.monthly.spent_usd, 28.5);
  assert.equal(status.monthly.used_pct, 114);
  assert.equal(status.monthly.status, 'exceeded');
  assert.equal(status.overall_status, 'exceeded');

  const alerts = buildProactiveAlerts({ pools: [], budget: status, language: 'en' });
  assert.equal(alerts[0].code, 'budget_monthly_exceeded');
  assert.equal(alerts[0].severity, 'critical');
  assert.equal(alerts[1].code, 'budget_daily_warn');
  assert.equal(alerts[1].severity, 'warn');

  const digest = buildDigestFromReports({ session: null, quota: { pools: [], budget: status, alerts }, language: 'vi' });
  assert.match(digest.text, /⚠/);
  assert.match(digest.text, /Ngân sách/);
});

test('HTTP routes /api/quota, /api/budget, and /api/digest expose forecast, budget, and proactive alerts', async () => {
  resetLsClientCacheForTest();
  resetHistoryCacheForTest();
  resetQuotaForecastCacheForTest();

  const root = mkdtempSync(join(tmpdir(), 'pulse-fb-api-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });

  const cid = '55555555-6666-4777-8888-999999999999';
  const logsDir = join(paths.antigravityDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });

  const todayIso = new Date().toISOString();
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: todayIso, content: '<USER_REQUEST>Budget route test</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 1_000_000, created_at: todayIso }),
    ].join('\n'),
    'utf8'
  );

  saveSettings({ language: 'vi', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, budgetWarnPct: 80, proactiveAlerts: true }, paths);

  let remFrac = 0.8;
  const resetIso = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const srv = http.createServer((req, res) => {
    if (req.headers['x-codeium-csrf-token'] !== 'tok-fb') {
      res.writeHead(401);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email: 'fb@example.com', userTier: { name: 'Pro' } } }));
    } else if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
      res.end(JSON.stringify({
        groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: remFrac, resetTime: resetIso }] }],
      }));
    } else {
      res.end('{}');
    }
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    writeFileSync(join(daemonDir, `hub_${port}.json`), JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'tok-fb' }));

    const budgetRes = await handleApiRoute('/api/budget', 'GET', {}, { paths, mode: 'standalone' });
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.body.budget.daily.enabled, true);
    assert.equal(budgetRes.body.budget.daily.status, 'exceeded'); // 1M in ($3) + 1M out ($15) = $18 > $10
    assert.ok(budgetRes.body.alerts.some((a) => a.code === 'budget_daily_exceeded'));

    const quotaRes = await handleApiRoute('/api/quota', 'GET', { refresh: '1' }, { paths, mode: 'standalone', env: {} });
    assert.equal(quotaRes.status, 200);
    assert.ok(quotaRes.body.forecast);
    assert.equal(quotaRes.body.account.email_masked, 'fb*@example.com');
    assert.equal(quotaRes.body.budget.overall_status, 'exceeded');
    assert.ok(quotaRes.body.alerts.length >= 1);

    const digestRes = await handleApiRoute('/api/digest', 'GET', { fallbackLatest: '1' }, { paths, mode: 'standalone', env: {} });
    assert.equal(digestRes.status, 200);
    assert.ok(digestRes.body.budget);
    assert.match(digestRes.body.text, /⚠/);
    assert.match(digestRes.body.text, /180%/);
  } finally {
    await new Promise((r) => srv.close(() => r()));
    resetLsClientCacheForTest();
    resetHistoryCacheForTest();
    resetQuotaForecastCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
