import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSystemLanguage, getRuntimePaths, normalizeSettings, SUPPORTED_LANGUAGES } from '../backend/config.mjs';
import { buildDigestFromReports, buildTopSteps } from '../backend/digest.mjs';
import { exportSessionMarkdown } from '../backend/exporter.mjs';
import { buildSmartHandoff } from '../backend/handoff-builder.mjs';
import { checkIdentity, fetchLiveQuotaState, resetLsClientCacheForTest } from '../backend/ls-client.mjs';
import { auditStaticOverhead } from '../backend/overhead-auditor.mjs';
import { computeTokenCost } from '../backend/pricing.mjs';
import { buildQuotaReport } from '../backend/quota-pools.mjs';
import { analyzeCostTrend, analyzeOptimum, buildEfficiencyStats } from '../backend/session-analytics.mjs';
import { createStandaloneServer } from '../standalone.mjs';

const webDir = join(fileURLToPath(new URL('..', import.meta.url)), 'web');

function startMutableHub(state) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== state.token) {
        res.writeHead(401);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { email: state.email, userTier: { name: 'Pro' } } }));
      } else if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
        res.end(JSON.stringify({
          groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: state.fraction }] }],
        }));
      } else {
        res.end('{}');
      }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, stop: () => new Promise((r) => srv.close(() => r())) }));
  });
}

test('account switch on the SAME hub is detected by checkIdentity and quota reloads without manual refresh', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-ident-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const daemonDir = join(paths.antigravityDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  const state = { token: 'tok-1', email: 'first@example.com', fraction: 0.8 };
  const hub = await startMutableHub(state);
  try {
    writeFileSync(join(daemonDir, `hub_${hub.port}.json`), JSON.stringify({ pid: process.pid, httpPort: hub.port, csrfToken: state.token }));
    const opts = { paths, env: {}, mode: 'standalone' };

    const first = await checkIdentity(opts);
    assert.equal(first.changed, false);
    assert.equal(first.email_masked, 'fi***@example.com');

    const q1 = buildQuotaReport(await fetchLiveQuotaState({ ...opts, forceRefresh: false }));
    assert.equal(q1.pools[0].bucket_5h.remaining_pct, 80);

    // Same hub, different logged-in account + different quota.
    state.email = 'second@example.com';
    state.fraction = 0.3;

    const second = await checkIdentity(opts);
    assert.equal(second.changed, true);
    assert.notEqual(second.identity_key, first.identity_key);
    assert.equal(JSON.stringify(second).includes('second@example.com'), false, 'raw email must not leak');

    // NOT forced: cache must already have been invalidated by checkIdentity.
    const q2 = buildQuotaReport(await fetchLiveQuotaState({ ...opts, forceRefresh: false }));
    assert.equal(q2.account.email_masked, 'se****@example.com');
    assert.equal(q2.pools[0].bucket_5h.remaining_pct, 30);

    const third = await checkIdentity(opts);
    assert.equal(third.changed, false);
  } finally {
    resetLsClientCacheForTest();
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkIdentity recovers when the hub disappears (no crash, connected=false)', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-ident2-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  try {
    const res = await checkIdentity({ paths, env: {}, mode: 'standalone' });
    assert.equal(res.connected, false);
    assert.equal(typeof res.identity_key, 'string');
  } finally {
    resetLsClientCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test('digest is compact, bilingual, and flags the right actions', () => {
  const session = {
    session_id: 'aaaaaaaa-1111-2222-3333-444444444444',
    title: 'Refactor',
    usd_to_vnd: 25000,
    totals: { total_cost: 1.234, current_context: 190_000, ctx_crit: 200_000, cache_hit_pct: 40 },
    optimum: { score: 22, state: 'new' },
    efficiency_stats: { advisor_hints: [{ severity: 'warn', code: 'cache_reset', text: 'cache reset!' }] },
    steps: [
      { has_usage: true, step_index: 1, cost: 0.1, uncached_input_tokens: 5, output_tokens: 2, cache_hit_rate: 10, tool_details: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] },
      { has_usage: true, step_index: 2, cost: 0.9, uncached_input_tokens: 50, output_tokens: 20, cache_hit_rate: 5, tool_details: [] },
      { has_usage: false, step_index: 3, cost: 9 },
    ],
  };
  const quota = {
    account: { email_masked: 'de****@example.com', tier_name: 'Pro' },
    pools: [{ pool_label: 'Gemini Models', tightest_remaining_pct: 8, bucket_5h: { remaining_pct: 8, reset_in_sec: 3600 }, bucket_weekly: { remaining_pct: 70 } }],
  };
  const d = buildDigestFromReports({ session, quota, audit: { live_static_tokens: 40_000 }, language: 'en' });
  assert.ok(d.text.length < 900, `digest too long: ${d.text.length}`);
  assert.deepEqual(d.actions.map((a) => a.code).slice(0, 3), ['handoff', 'quota_low', 'cache_reset']);
  assert.equal(d.session.ctx_pct, 95);
  assert.match(d.text, /de\*\*\*\*@example\.com/);
  const vi = buildDigestFromReports({ session, quota, language: 'vi' });
  assert.match(vi.text, /Phiên aaaaaaaa/);

  const top = buildTopSteps(session, 1);
  assert.equal(top.length, 1);
  assert.equal(top[0].step, 2);
  assert.equal(buildDigestFromReports({ session: { error: 'x' }, quota: null }).session, null);
});

test('pricing: zero rates are honored and unknown families fall back safely', () => {
  const free = computeTokenCost('gemini-flash', 1_000_000, 0, 0);
  assert.ok(Number.isFinite(free.totalCost));
  const unknown = computeTokenCost('totally-unknown-model-xyz', 1_000_000, 0, 1_000_000);
  assert.equal(unknown.costSource, 'default_fallback');
  assert.ok(unknown.totalCost > 0);
});

test('i18n: every tr.<key> used by app.js exists in all 6 dictionaries with full nested parity', () => {
  const app = readFileSync(join(webDir, 'app.js'), 'utf8');
  const src = readFileSync(join(webDir, 'i18n.js'), 'utf8');
  const win = {};
  new Function('window', src)(win);
  const dict = win.__ANTIGRAVITY_PULSE_DICT__;
  const used = new Set([...app.matchAll(/\btr\.([A-Za-z_]\w*)/g)].map((m) => m[1]));
  const baseKeys = Object.keys(dict.vi).sort();
  for (const lang of SUPPORTED_LANGUAGES) {
    assert.ok(dict[lang], `missing dictionary: ${lang}`);
    const missing = [...used].filter((k) => !(k in dict[lang]));
    assert.deepEqual(missing, [], `missing in ${lang}: ${missing.join(', ')}`);
    assert.deepEqual(Object.keys(dict[lang]).sort(), baseKeys, `top-level key parity mismatch in ${lang}`);
    for (const group of ['tabs', 'tabTitles', 'subtabs', 'ranges']) {
      assert.deepEqual(
        Object.keys(dict[lang][group] || {}).sort(),
        Object.keys(dict.vi[group]).sort(),
        `nested ${group} parity mismatch in ${lang}`
      );
    }
  }
});

test('6-language backend & settings sanitization: all 6 languages and HTTPS-only supportUrl', () => {
  assert.equal(normalizeSettings({ language: 'zh', supportUrl: 'https://buymeacoffee.com/demo' }).language, 'zh');
  assert.equal(normalizeSettings({ language: 'ja' }).language, 'ja');
  assert.equal(normalizeSettings({ language: 'ko' }).language, 'ko');
  assert.equal(normalizeSettings({ language: 'es' }).language, 'es');
  assert.equal(normalizeSettings({ language: 'xx' }).language, detectSystemLanguage());
  assert.equal(normalizeSettings({ supportUrl: 'https://buymeacoffee.com/demo' }).supportUrl, 'https://buymeacoffee.com/demo');
  assert.equal(normalizeSettings({ supportUrl: 'javascript:alert(1)' }).supportUrl, '');
  assert.equal(normalizeSettings({ supportUrl: 'http://insecure.example' }).supportUrl, '');

  const root = mkdtempSync(join(tmpdir(), 'pulse-lang6-'));
  try {
    const cid = 'aaaaaaaa-1111-2222-3333-444444444444';
    const logsDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'logs');
    const cfgPluginDir = join(root, 'config', 'plugins', 'demo-plugin');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(cfgPluginDir, { recursive: true });
    writeFileSync(join(cfgPluginDir, 'plugin.json'), JSON.stringify({
      name: 'demo-plugin',
      description: 'x'.repeat(2500),
    }));
    writeFileSync(join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Build release</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', input_tokens: 180000, cache_read_tokens: 10000, output_tokens: 900, thinking_tokens: 600 }),
    ].join('\n'));
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });

    const sampleSteps = [
      { step_index: 1, input_tokens: 50000, uncached_input_tokens: 40000, cached_tokens: 10000, output_tokens: 1000, thinking_tokens: 600, cache_hit_rate: 20, input_cost: 0.2, output_cost: 0.1, cost: 0.3 },
      { step_index: 2, input_tokens: 90000, uncached_input_tokens: 80000, cached_tokens: 10000, output_tokens: 1000, thinking_tokens: 600, cache_hit_rate: 11, input_cost: 0.3, output_cost: 0.2, cost: 0.5 },
      { step_index: 3, input_tokens: 140000, uncached_input_tokens: 120000, cached_tokens: 20000, output_tokens: 1000, thinking_tokens: 600, cache_hit_rate: 14, input_cost: 0.4, output_cost: 0.3, cost: 0.7 },
      { step_index: 4, input_tokens: 195000, uncached_input_tokens: 160000, cached_tokens: 35000, output_tokens: 1000, thinking_tokens: 600, cache_hit_rate: 18, input_cost: 0.5, output_cost: 0.4, cost: 0.9 },
    ];
    const totals = { output_tokens: 4000, thinking_tokens: 2400, total_cost: 2.4, output_cost: 1.1, current_context: 195000, cache_hit_pct: 16 };
    const sampleReport = {
      session_id: cid,
      title: 'Test',
      primary_model_label: 'Gemini 4 Neon',
      totals,
      optimum: { score: 25, state: 'near', label: 'Nearing', reason: 'ctx high' },
      models: [],
      steps: [],
    };

    const digestTexts = new Set();
    for (const lang of SUPPORTED_LANGUAGES) {
      const opt = analyzeOptimum(sampleSteps, 195000, 16, 2, { language: lang });
      assert.ok(opt.label && opt.reason.length > 10, `optimum empty for ${lang}`);
      const trend = analyzeCostTrend(sampleSteps, lang);
      assert.ok(trend.summary.length > 10, `trend empty for ${lang}`);
      const eff = buildEfficiencyStats({ tokenSteps: sampleSteps, totals, contextBreakdown: { static_overhead_tokens: 30000 }, optimum: opt, language: lang });
      assert.ok(eff.advisor_hints.length > 0, `hints empty for ${lang}`);
      const handoff = buildSmartHandoff(cid, { paths, language: lang });
      assert.ok(handoff.prompt.length > 20, `handoff empty for ${lang}`);
      const audit = auditStaticOverhead({ paths, language: lang });
      assert.ok(audit.recommendations.length > 0, `audit rec empty for ${lang}`);
      const md = exportSessionMarkdown(sampleReport, lang);
      assert.ok(md.includes('Test'), `md empty for ${lang}`);
      const digest = buildDigestFromReports({ session: sampleReport, quota: null, audit, language: lang });
      assert.ok(digest.text.length > 20, `digest empty for ${lang}`);
      digestTexts.add(digest.text);
    }
    assert.equal(digestTexts.size, SUPPORTED_LANGUAGES.length, 'each language should produce distinct localized digest text');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('standalone server hardening: malformed cookie, bad Host, non-JSON POST, invalid JSON, oversize body never crash', async () => {
  resetLsClientCacheForTest();
  const root = mkdtempSync(join(tmpdir(), 'pulse-harden-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root, ANTIGRAVITY_PULSE_DATA_DIR: join(root, 'data') });
  const ctrl = createStandaloneServer({ host: '127.0.0.1', port: 0, token: 'tk', paths });
  const info = await ctrl.start();
  const unauth = createStandaloneServer({ host: '127.0.0.1', port: 0, paths });
  const unauthInfo = await unauth.start();
  try {
    // malformed percent-encoding in cookie must not throw
    const r1 = await rawRequest(info.port, { path: '/api/health', headers: { Cookie: 'ag_pulse_token=%E0%A4%A' } });
    assert.equal(r1.status, 401);

    // DNS-rebinding style Host on a loopback-only, token-less server
    const r2 = await rawRequest(unauthInfo.port, { path: '/api/health', headers: { Host: 'evil.example' } });
    assert.equal(r2.status, 403);

    const jsonHdr = { 'Content-Type': 'application/json' };
    const r3 = await rawRequest(unauthInfo.port, { method: 'POST', path: '/api/settings', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(r3.status, 415);

    const r4 = await rawRequest(unauthInfo.port, { method: 'POST', path: '/api/settings', headers: jsonHdr, body: '{not json' });
    assert.equal(r4.status, 400);

    const r5 = await rawRequest(unauthInfo.port, { method: 'POST', path: '/api/settings', headers: jsonHdr, body: '[1,2]' });
    assert.equal(r5.status, 400);

    const big = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const r6 = await rawRequest(unauthInfo.port, { method: 'POST', path: '/api/settings', headers: jsonHdr, body: big });
    assert.equal(r6.status, 413);

    // server is still alive and serving
    const ok = await rawRequest(unauthInfo.port, { path: '/api/settings' });
    assert.equal(ok.status, 200);
    const ident = await rawRequest(unauthInfo.port, { path: '/api/identity' });
    assert.equal(ident.status, 200);
    assert.equal(typeof JSON.parse(ident.text).identity_key, 'string');
    const digest = await rawRequest(unauthInfo.port, { path: '/api/digest?format=text' });
    assert.equal(digest.status, 200);
    assert.ok(digest.text.startsWith('Pulse'));
  } finally {
    await ctrl.stop();
    await unauth.stop();
    resetLsClientCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
