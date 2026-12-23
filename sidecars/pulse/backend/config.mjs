import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const SIDECAR_ROOT = dirname(__dirname);
export const PLUGIN_ROOT = dirname(dirname(SIDECAR_ROOT));

function resolveMetaFile(fileName) {
  const pluginFile = join(PLUGIN_ROOT, fileName);
  if (existsSync(pluginFile)) return pluginFile;
  const localFile = join(SIDECAR_ROOT, fileName);
  if (existsSync(localFile)) return localFile;
  return pluginFile;
}

export const PLUGIN_MANIFEST_FILE = resolveMetaFile('plugin.json');
export const PRICING_CATALOG_FILE = resolveMetaFile('pricing-catalog.json');
export const WEB_DIR = join(SIDECAR_ROOT, 'web');

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SUPPORTED_LANGUAGES = Object.freeze(['vi', 'en', 'zh', 'ja', 'ko', 'es']);
export const CURRENCY_PRESETS = Object.freeze({
  VND: Object.freeze({ code: 'VND', symbol: '₫', pos: 'suffix', decimals: 0, defaultRate: 25500, minRate: 1000, maxRate: 200000, locale: 'vi-VN' }),
  EUR: Object.freeze({ code: 'EUR', symbol: '€', pos: 'prefix', decimals: 2, defaultRate: 0.92, minRate: 0.01, maxRate: 50, locale: 'de-DE' }),
  GBP: Object.freeze({ code: 'GBP', symbol: '£', pos: 'prefix', decimals: 2, defaultRate: 0.79, minRate: 0.01, maxRate: 50, locale: 'en-GB' }),
  JPY: Object.freeze({ code: 'JPY', symbol: '¥', pos: 'prefix', decimals: 0, defaultRate: 155, minRate: 1, maxRate: 5000, locale: 'ja-JP' }),
  KRW: Object.freeze({ code: 'KRW', symbol: '₩', pos: 'prefix', decimals: 0, defaultRate: 1400, minRate: 10, maxRate: 50000, locale: 'ko-KR' }),
  CNY: Object.freeze({ code: 'CNY', symbol: 'CN¥', pos: 'prefix', decimals: 2, defaultRate: 7.25, minRate: 0.1, maxRate: 500, locale: 'zh-CN' }),
});
export const SUPPORTED_LOCAL_CURRENCIES = Object.freeze(Object.keys(CURRENCY_PRESETS));

export function defaultLocalCurrencyForLanguage(lang) {
  const code = String(lang || '').toLowerCase();
  if (code === 'vi') return 'VND';
  if (code === 'ja') return 'JPY';
  if (code === 'ko') return 'KRW';
  if (code === 'zh') return 'CNY';
  return 'EUR';
}

export function formatLocalMoney(usd, localCurrency = 'VND', fxRate = undefined, options = {}) {
  const code = String(localCurrency || 'VND').toUpperCase();
  const preset = CURRENCY_PRESETS[code] || CURRENCY_PRESETS.VND;
  const rawRate = Number(fxRate);
  const rate =
    Number.isFinite(rawRate) && rawRate >= preset.minRate && rawRate <= preset.maxRate
      ? rawRate
      : preset.defaultRate;
  const val = Math.max(0, Number(usd) || 0) * rate;

  let numStr;
  if (preset.decimals === 0) {
    numStr = Math.round(val).toLocaleString(preset.locale);
  } else if (val > 0 && val < 0.01) {
    numStr = val.toFixed(4);
  } else if (val > 0 && val < 1) {
    numStr = val.toFixed(3);
  } else {
    numStr = val.toLocaleString(preset.locale, {
      minimumFractionDigits: preset.decimals,
      maximumFractionDigits: preset.decimals,
    });
  }

  if (preset.pos === 'suffix') {
    const sep = options?.nbsp ? '\u00A0' : options?.compact ? '' : ' ';
    return `${numStr}${sep}${preset.symbol}`;
  }
  return `${preset.symbol}${numStr}`;
}

export const DEFAULT_SUPPORT_URL = 'https://github.com/briannguyen86/antigravity-pulse#support';
export const DEFAULT_REPO_URL = 'https://github.com/briannguyen86/antigravity-pulse';

const VN_TIMEZONES = new Set(['asia/saigon', 'asia/ho_chi_minh']);

export function parseLocaleToLanguage(rawLocale) {
  const raw = String(rawLocale || '').trim();
  if (!raw) return '';
  for (const part of raw.split(',')) {
    const clean = part
      .split(';')[0]
      .split('.')[0]
      .split('@')[0]
      .trim()
      .toLowerCase();
    if (!clean || clean === 'c' || clean === 'posix') continue;
    if (SUPPORTED_LANGUAGES.includes(clean)) return clean;
    const primary = clean.split(/[-_]/)[0];
    if (SUPPORTED_LANGUAGES.includes(primary)) return primary;
    if (/^[a-z]{2,3}$/.test(primary)) return 'en';
  }
  return '';
}

export function detectSystemDefaults(options = {}) {
  const env = options && options.env ? options.env : process.env;
  const explicitRaw = String(
    options?.locale ??
      env?.ANTIGRAVITY_PULSE_LANG ??
      env?.LC_ALL ??
      env?.LC_MESSAGES ??
      env?.LANG ??
      env?.LANGUAGE ??
      ''
  ).trim();

  const fromExplicit = parseLocaleToLanguage(explicitRaw);
  if (fromExplicit) {
    return {
      language: fromExplicit,
      currency: fromExplicit === 'vi' ? 'BOTH' : 'USD',
    };
  }

  let resolved = {};
  try {
    resolved = Intl.DateTimeFormat().resolvedOptions() || {};
  } catch {
    resolved = {};
  }

  const intlLocale =
    options?.intlLocale !== undefined ? String(options.intlLocale || '') : String(resolved.locale || '');
  const timeZone = String(
    options?.timeZone !== undefined ? options.timeZone || '' : resolved.timeZone || env?.TZ || ''
  )
    .trim()
    .toLowerCase();

  let lang = parseLocaleToLanguage(intlLocale) || 'en';
  // Many Vietnamese Windows installations use an en-US OS image with Asia/Saigon timezone.
  if (lang === 'en' && VN_TIMEZONES.has(timeZone)) {
    lang = 'vi';
  }

  return {
    language: lang,
    currency: lang === 'vi' ? 'BOTH' : 'USD',
  };
}

export function detectSystemLanguage(options = {}) {
  return detectSystemDefaults(options).language;
}

export function normalizeLanguage(lang, fallback = detectSystemLanguage()) {
  const raw = String(lang || '').trim().toLowerCase();
  if (!raw) return fallback;
  if (SUPPORTED_LANGUAGES.includes(raw)) return raw;
  if (raw.includes('-') || raw.includes('_')) {
    const primary = raw.split(/[-_]/)[0];
    if (SUPPORTED_LANGUAGES.includes(primary)) return primary;
  }
  return fallback;
}

export function sanitizeHttpsUrl(raw, fallback = '') {
  const s = String(raw || '').trim().slice(0, 300);
  if (!s) return fallback;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:') return fallback;
    return parsed.toString();
  } catch {
    return fallback;
  }
}

const MAX_CUSTOM_PRICING_MODELS = 200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeRateValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10000) return null;
  return Math.round(n * 1_000_000) / 1_000_000;
}

export function normalizeCustomPricing(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const source =
    input.pricing && typeof input.pricing === 'object' && !Array.isArray(input.pricing)
      ? input.pricing
      : input;
  const out = {};
  let count = 0;
  for (const [rawKey, val] of Object.entries(source)) {
    if (count >= MAX_CUSTOM_PRICING_MODELS) break;
    const key = String(rawKey || '').trim().toLowerCase().slice(0, 120);
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const inputRate = normalizeRateValue(val.input ?? val.input_per_1m ?? val.inputRate);
    const cacheRate = normalizeRateValue(val.cache ?? val.cacheRead ?? val.cached ?? val.cache_per_1m ?? val.cacheRate);
    const outputRate = normalizeRateValue(val.output ?? val.output_per_1m ?? val.outputRate);
    if (inputRate === null && cacheRate === null && outputRate === null) continue;
    const effInput = inputRate ?? 0;
    const effCache = cacheRate ?? (inputRate !== null ? Math.round(effInput * 0.1 * 1_000_000) / 1_000_000 : 0);
    const effOutput = outputRate ?? 0;
    out[key] = {
      input: effInput,
      cache: effCache,
      output: effOutput,
    };
    count += 1;
  }
  return out;
}

export const DEFAULT_SETTINGS = Object.freeze({
  language: 'en',
  currency: 'USD', // 'USD' | 'BOTH' | 'LOCAL' | 'VND'
  localCurrency: 'EUR', // 'VND' | 'EUR' | 'GBP' | 'JPY' | 'KRW' | 'CNY'
  fxRate: 0.92,
  usdToVnd: 25500,
  ctxCritMode: 'auto', // 'auto' | '200k' | 'model'
  pollIntervalMs: 3000,
  showTokenChartLine: true,
  selectedHubId: '',
  selectedAccountEmail: '',
  supportUrl: '',
  dailyBudgetUsd: 0,
  monthlyBudgetUsd: 0,
  budgetWarnPct: 80,
  proactiveAlerts: true,
  customPricing: Object.freeze({}),
});

export function maskEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s;
  const user = s.slice(0, at);
  const domain = s.slice(at);
  return `${user.slice(0, 2)}${'*'.repeat(Math.min(4, Math.max(1, user.length - 2)))}${domain}`;
}

export function getGeminiDir(env = process.env, homeDir = homedir()) {
  const custom = String(env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return custom || join(homeDir, '.gemini');
}

export function getRuntimePaths(env = process.env, homeDir = homedir()) {
  const geminiDir = getGeminiDir(env, homeDir);
  const antigravityDir = join(geminiDir, 'antigravity');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const ideDir = join(geminiDir, 'antigravity-ide');
  const customDataDir = String(env.ANTIGRAVITY_PULSE_DATA_DIR || '').trim();
  const dataDir = customDataDir || join(antigravityDir, 'sidecar_data', 'antigravity-pulse');

  return {
    geminiDir,
    configDir: join(geminiDir, 'config'),
    antigravityDir,
    cliDir,
    ideDir,
    dataDir,
    settingsFile: join(dataDir, 'settings.json'),
    historyIndexFile: join(dataDir, 'history-index.json'),
    quotaSamplesFile: join(dataDir, 'quota-samples.json'),
    brainDirs: [join(antigravityDir, 'brain'), join(cliDir, 'brain'), join(ideDir, 'brain')],
    annotationDirs: [join(antigravityDir, 'annotations'), join(cliDir, 'annotations'), join(ideDir, 'annotations')],
    daemonDirs: [join(antigravityDir, 'daemon'), join(cliDir, 'daemon'), join(ideDir, 'daemon')],
  };
}

export function readPluginMeta() {
  try {
    const raw = readFileSync(PLUGIN_MANIFEST_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: String(parsed?.version || '1.0.0'),
      supportUrl: sanitizeHttpsUrl(parsed?.supportUrl, DEFAULT_SUPPORT_URL),
      repository: sanitizeHttpsUrl(parsed?.repository, DEFAULT_REPO_URL),
    };
  } catch {
    return {
      version: '1.0.0',
      supportUrl: DEFAULT_SUPPORT_URL,
      repository: DEFAULT_REPO_URL,
    };
  }
}

export function readPluginVersion() {
  return readPluginMeta().version;
}

export function loadJson(filePath, fallback = null) {
  if (!filePath || !existsSync(filePath)) return fallback;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomicSync(filePath, value) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID().slice(0, 8)}.json`);
  try {
    writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function normalizeSettings(input = {}, systemOptions = undefined) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const sys = detectSystemDefaults(systemOptions);
  const language = normalizeLanguage(src.language, sys.language);
  const currency = ['USD', 'BOTH', 'LOCAL', 'VND'].includes(src.currency) ? src.currency : sys.currency;

  const rawLocalCode = String(src.localCurrency || '').trim().toUpperCase();
  const localCurrency =
    currency === 'VND'
      ? 'VND'
      : SUPPORTED_LOCAL_CURRENCIES.includes(rawLocalCode)
        ? rawLocalCode
        : defaultLocalCurrencyForLanguage(language);
  const preset = CURRENCY_PRESETS[localCurrency] || CURRENCY_PRESETS.VND;

  const rawVndRate = Number(src.usdToVnd);
  const rawFxRate = Number(src.fxRate);
  let usdToVnd =
    Number.isFinite(rawVndRate) && rawVndRate >= 1000 && rawVndRate <= 200000
      ? Math.round(rawVndRate)
      : DEFAULT_SETTINGS.usdToVnd;

  let fxRate;
  if (localCurrency === 'VND') {
    if (Number.isFinite(rawFxRate) && rawFxRate >= preset.minRate && rawFxRate <= preset.maxRate && src.usdToVnd === undefined) {
      fxRate = Math.round(rawFxRate);
      usdToVnd = fxRate;
    } else if (Number.isFinite(rawVndRate) && rawVndRate >= 1000 && rawVndRate <= 200000) {
      fxRate = usdToVnd;
    } else if (Number.isFinite(rawFxRate) && rawFxRate >= preset.minRate && rawFxRate <= preset.maxRate) {
      fxRate = Math.round(rawFxRate);
      usdToVnd = fxRate;
    } else {
      fxRate = usdToVnd;
    }
  } else {
    fxRate =
      Number.isFinite(rawFxRate) && rawFxRate >= preset.minRate && rawFxRate <= preset.maxRate
        ? (preset.decimals === 0 ? Math.round(rawFxRate) : Math.round(rawFxRate * 10000) / 10000)
        : preset.defaultRate;
  }
  const ctxCritMode = ['auto', '200k', 'model'].includes(src.ctxCritMode) ? src.ctxCritMode : 'auto';
  const rawPoll = Number(src.pollIntervalMs);
  const pollIntervalMs = Number.isFinite(rawPoll)
    ? Math.min(30000, Math.max(1500, Math.round(rawPoll)))
    : DEFAULT_SETTINGS.pollIntervalMs;
  const showTokenChartLine = src.showTokenChartLine !== false;
  const selectedHubId = typeof src.selectedHubId === 'string' ? src.selectedHubId.trim().slice(0, 120) : '';
  const selectedAccountEmail = typeof src.selectedAccountEmail === 'string' ? src.selectedAccountEmail.trim().slice(0, 160) : '';
  const supportUrl = sanitizeHttpsUrl(src.supportUrl, '');
  const rawDaily = Number(src.dailyBudgetUsd);
  const dailyBudgetUsd = Number.isFinite(rawDaily) && rawDaily > 0
    ? Math.min(100_000, Math.round(rawDaily * 100) / 100)
    : 0;
  const rawMonthly = Number(src.monthlyBudgetUsd);
  const monthlyBudgetUsd = Number.isFinite(rawMonthly) && rawMonthly > 0
    ? Math.min(1_000_000, Math.round(rawMonthly * 100) / 100)
    : 0;
  const rawWarnPct = Number(src.budgetWarnPct);
  const budgetWarnPct = Number.isFinite(rawWarnPct) && rawWarnPct >= 50 && rawWarnPct <= 99
    ? Math.round(rawWarnPct)
    : DEFAULT_SETTINGS.budgetWarnPct;
  const proactiveAlerts = src.proactiveAlerts !== false;
  const customPricing = normalizeCustomPricing(src.customPricing);

  return {
    language,
    currency,
    localCurrency,
    fxRate,
    usdToVnd,
    ctxCritMode,
    pollIntervalMs,
    showTokenChartLine,
    selectedHubId,
    selectedAccountEmail,
    supportUrl,
    dailyBudgetUsd,
    monthlyBudgetUsd,
    budgetWarnPct,
    proactiveAlerts,
    customPricing,
  };
}

export function loadSettings(paths = getRuntimePaths()) {
  const saved = loadJson(paths.settingsFile, {});
  return normalizeSettings(saved);
}

export function saveSettings(nextSettings, paths = getRuntimePaths()) {
  const current = loadSettings(paths);
  const merged = normalizeSettings({ ...current, ...(nextSettings || {}) });
  writeJsonAtomicSync(paths.settingsFile, merged);
  return merged;
}
