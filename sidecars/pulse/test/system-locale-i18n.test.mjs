import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  PLUGIN_MANIFEST_FILE,
  SIDECAR_ROOT,
  detectSystemDefaults,
  formatLocalMoney,
  getRuntimePaths,
  normalizeLanguage,
  normalizeSettings,
  readPluginVersion,
} from '../backend/config.mjs';
import { buildDigestFromReports } from '../backend/digest.mjs';
import { exportSessionCsv, exportSessionMarkdown } from '../backend/exporter.mjs';
import { buildVsixPackage } from '../scripts/build-vsix.mjs';
import { createStandaloneServer } from '../standalone.mjs';

test('System locale auto-detection maps international & Vietnamese environments accurately', () => {
  // US / Europe / UTC CI -> English + USD
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'en-US', timeZone: 'America/New_York' }),
    { language: 'en', currency: 'USD' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: { LANG: 'C.UTF-8' }, intlLocale: 'en-US', timeZone: 'UTC' }),
    { language: 'en', currency: 'USD' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'fr-FR', timeZone: 'Europe/Paris' }),
    { language: 'en', currency: 'USD' }
  );

  // Native supported international languages -> matched language + USD
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'ja-JP', timeZone: 'Asia/Tokyo' }),
    { language: 'ja', currency: 'USD' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: { LANG: 'ko_KR.UTF-8' }, intlLocale: 'en-US', timeZone: 'Asia/Seoul' }),
    { language: 'ko', currency: 'USD' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'zh-Hans-CN', timeZone: 'Asia/Shanghai' }),
    { language: 'zh', currency: 'USD' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'es-MX', timeZone: 'America/Mexico_City' }),
    { language: 'es', currency: 'USD' }
  );

  // Vietnam: explicit vi-VN OR en-US Windows with Asia/Saigon / Asia/Ho_Chi_Minh -> vi + BOTH (USD & VND)
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'vi-VN', timeZone: 'Asia/Ho_Chi_Minh' }),
    { language: 'vi', currency: 'BOTH' }
  );
  assert.deepEqual(
    detectSystemDefaults({ env: {}, intlLocale: 'en-US', timeZone: 'Asia/Saigon' }),
    { language: 'vi', currency: 'BOTH' }
  );

  // Explicit env override wins even in Asia/Saigon timezone
  assert.deepEqual(
    detectSystemDefaults({ env: { ANTIGRAVITY_PULSE_LANG: 'en' }, intlLocale: 'en-US', timeZone: 'Asia/Saigon' }),
    { language: 'en', currency: 'USD' }
  );

  // normalizeSettings applies detected defaults when settings are empty, and honors explicit user choices
  const usDefaults = normalizeSettings({}, { env: {}, intlLocale: 'en-US', timeZone: 'America/Chicago' });
  assert.equal(usDefaults.language, 'en');
  assert.equal(usDefaults.currency, 'USD');

  const vnDefaults = normalizeSettings({}, { env: {}, intlLocale: 'en-US', timeZone: 'Asia/Saigon' });
  assert.equal(vnDefaults.language, 'vi');
  assert.equal(vnDefaults.currency, 'BOTH');

  assert.equal(normalizeLanguage('zh-TW', 'en'), 'zh');
  assert.equal(normalizeLanguage('ja_JP', 'en'), 'ja');
});

test('Digest & Markdown export omit VND symbol for international USD users and keep VND for Vietnamese/BOTH', () => {
  const sampleSession = {
    session_id: 'bbbbbbbb-1111-2222-3333-444444444444',
    title: 'Intl Check',
    primary_model_label: 'Gemini 4 Carbon',
    usd_to_vnd: 25500,
    totals: {
      total_cost: 0.45,
      cache_saved: 0.12,
      current_context: 40_000,
      ctx_crit: 200_000,
      cache_hit_pct: 80,
    },
    optimum: { score: 92, state: 'ok', label: 'Continue', reason: 'Healthy' },
    models: [],
    steps: [],
  };

  const enDigest = buildDigestFromReports({ session: sampleSession, quota: null, language: 'en', currency: 'USD' });
  assert.equal(enDigest.text.includes('₫'), false, 'USD international digest must not print VND symbol');
  assert.match(enDigest.text, /\$0\.450/);

  const viDigest = buildDigestFromReports({ session: sampleSession, quota: null, language: 'vi', currency: 'BOTH' });
  assert.equal(viDigest.text.includes('₫'), true, 'Vietnamese BOTH digest includes VND equivalent');

  const enMd = exportSessionMarkdown(sampleSession, 'en', 'USD');
  assert.equal(enMd.includes('₫'), false);

  const viMd = exportSessionMarkdown(sampleSession, 'vi', 'BOTH');
  assert.equal(viMd.includes('₫'), true);
});

test('Standalone token login page localizes automatically from Accept-Language header and manifests are English', async () => {
  const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST_FILE, 'utf8'));
  const sidecarMeta = JSON.parse(readFileSync(join(SIDECAR_ROOT, 'sidecar.json'), 'utf8'));
  assert.ok(manifest.suggestedPrompts.every((p) => /^[A-Za-z0-9\s.,&/-]+$/.test(p)), 'suggestedPrompts should be English');
  assert.match(sidecarMeta.description, /Live session cost/i);

  const root = mkdtempSync(join(tmpdir(), 'pulse-auth-i18n-'));
  const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
  const srv = createStandaloneServer({ host: '127.0.0.1', port: 0, token: 'secret-token', paths });
  const info = await srv.start();
  try {
    const resEn = await fetch(`${info.url}/`, { headers: { 'Accept-Language': 'en-US,en;q=0.9' } });
    assert.equal(resEn.status, 401);
    const htmlEn = await resEn.text();
    assert.match(htmlEn, /<html lang="en">/);
    assert.match(htmlEn, /Enter the access token/);

    const resJa = await fetch(`${info.url}/`, { headers: { 'Accept-Language': 'ja-JP,ja;q=0.9' } });
    const htmlJa = await resJa.text();
    assert.match(htmlJa, /<html lang="ja">/);
    assert.match(htmlJa, /アクセストークン/);

    const resVi = await fetch(`${info.url}/`, { headers: { 'Accept-Language': 'vi-VN,vi;q=0.9' } });
    const htmlVi = await resVi.text();
    assert.match(htmlVi, /<html lang="vi">/);
    assert.match(htmlVi, /Nhập access token/);
  } finally {
    await srv.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Multi-currency presets, formatting, CSV/MD exports, and v1.1.0 Marketplace VSIX metadata', () => {
  // Default local currency follows language when omitted
  const jaSet = normalizeSettings({ language: 'ja', currency: 'BOTH' });
  assert.equal(jaSet.localCurrency, 'JPY');
  assert.equal(jaSet.fxRate, 155);

  const koSet = normalizeSettings({ language: 'ko', currency: 'LOCAL' });
  assert.equal(koSet.localCurrency, 'KRW');
  assert.equal(koSet.fxRate, 1400);

  const zhSet = normalizeSettings({ language: 'zh', currency: 'BOTH' });
  assert.equal(zhSet.localCurrency, 'CNY');
  assert.equal(zhSet.fxRate, 7.25);

  const eurSet = normalizeSettings({ language: 'en', currency: 'BOTH', localCurrency: 'EUR', fxRate: 0.9 });
  assert.equal(eurSet.localCurrency, 'EUR');
  assert.equal(eurSet.fxRate, 0.9);

  // Legacy usdToVnd update stays synchronized with VND fxRate
  const vndLegacy = normalizeSettings({ language: 'vi', currency: 'BOTH', usdToVnd: 26000 });
  assert.equal(vndLegacy.localCurrency, 'VND');
  assert.equal(vndLegacy.usdToVnd, 26000);
  assert.equal(vndLegacy.fxRate, 26000);

  assert.match(formatLocalMoney(10, 'EUR', 0.9), /€/);
  assert.match(formatLocalMoney(10, 'GBP', 0.8), /£/);
  assert.match(formatLocalMoney(10, 'JPY', 155), /¥/);
  assert.match(formatLocalMoney(10, 'KRW', 1400), /₩/);
  assert.match(formatLocalMoney(10, 'CNY', 7.25), /CN¥/);
  assert.match(formatLocalMoney(10, 'VND', 25500), /₫/);

  const sampleReport = {
    session_id: 'cccccccc-1111-2222-3333-444444444444',
    title: 'Multi Currency',
    primary_model_label: 'Gemini 4 Carbon',
    usd_to_vnd: 25500,
    totals: { total_cost: 2.0, cache_saved: 1.0, current_context: 10000, ctx_crit: 200000, cache_hit_pct: 50 },
    optimum: { score: 90, state: 'ok', label: 'Continue', reason: 'Good' },
    models: [],
    steps: [
      {
        step_index: 1,
        turn_index: 1,
        timestamp: 1733560000,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-carbon',
        uncached_input_tokens: 1000,
        cached_tokens: 1000,
        input_tokens: 2000,
        output_tokens: 200,
        thinking_tokens: 0,
        total_tokens: 2200,
        delta_context: 2000,
        cache_hit_rate: 50,
        cost: 2.0,
        cache_saved: 1.0,
        cum_cost: 2.0,
        tool_details: [],
      },
    ],
  };

  const eurDigest = buildDigestFromReports({
    session: sampleReport,
    quota: null,
    language: 'en',
    currency: 'BOTH',
    localCurrency: 'EUR',
    fxRate: 0.92,
  });
  assert.match(eurDigest.text, /€/);
  assert.equal(eurDigest.text.includes('₫'), false);

  const jpyMd = exportSessionMarkdown(sampleReport, 'ja', 'LOCAL', 'JPY', 155);
  assert.match(jpyMd, /¥310/);

  const csvEur = exportSessionCsv(sampleReport, { localCurrency: 'EUR', fxRate: 0.92 });
  assert.match(csvEur, /CostUSD,CostVND,CostEUR/);
  assert.match(csvEur, /1\.8400/);

  const vsix = buildVsixPackage();
  const expectedVer = readPluginVersion();
  assert.equal(vsix.version, expectedVer);
  assert.ok(vsix.outPath.endsWith(`antigravity-pulse-ide-${expectedVer}.vsix`));
  const vsixBuf = readFileSync(vsix.outPath);
  let pos = 0;
  let manifestXml = '';
  while (pos + 30 <= vsixBuf.length && vsixBuf.readUInt32LE(pos) === 0x04034b50) {
    const method = vsixBuf.readUInt16LE(pos + 8);
    const compSize = vsixBuf.readUInt32LE(pos + 18);
    const nameLen = vsixBuf.readUInt16LE(pos + 26);
    const extraLen = vsixBuf.readUInt16LE(pos + 28);
    const name = vsixBuf.toString('utf8', pos + 30, pos + 30 + nameLen);
    const dataStart = pos + 30 + nameLen + extraLen;
    if (name === 'extension.vsixmanifest') {
      const payload = vsixBuf.subarray(dataStart, dataStart + compSize);
      manifestXml = (method === 8 ? inflateRawSync(payload) : payload).toString('utf8');
      break;
    }
    pos = dataStart + compSize;
  }
  assert.ok(manifestXml.includes('Machine Learning,Visualization,Other'));
  assert.ok(manifestXml.includes('cost-tracker'));
});
