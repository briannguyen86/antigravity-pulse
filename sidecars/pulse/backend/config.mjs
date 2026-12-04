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
export const DEFAULT_SUPPORT_URL = 'https://github.com/antigravity-pulse/antigravity-pulse#support';
export const DEFAULT_REPO_URL = 'https://github.com/antigravity-pulse/antigravity-pulse';

export function normalizeLanguage(lang, fallback = 'vi') {
  const code = String(lang || '').trim().toLowerCase();
  return SUPPORTED_LANGUAGES.includes(code) ? code : fallback;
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

export const DEFAULT_SETTINGS = Object.freeze({
  language: 'vi',
  currency: 'BOTH', // 'BOTH' | 'VND' | 'USD'
  usdToVnd: 25500,
  ctxCritMode: 'auto', // 'auto' | '200k' | 'model'
  pollIntervalMs: 3000,
  showTokenChartLine: true,
  selectedHubId: '',
  selectedAccountEmail: '',
  supportUrl: '',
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

export function normalizeSettings(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const language = normalizeLanguage(src.language, 'vi');
  const currency = ['BOTH', 'VND', 'USD'].includes(src.currency) ? src.currency : 'BOTH';
  const rawRate = Number(src.usdToVnd);
  const usdToVnd = Number.isFinite(rawRate) && rawRate >= 1000 && rawRate <= 200000
    ? Math.round(rawRate)
    : DEFAULT_SETTINGS.usdToVnd;
  const ctxCritMode = ['auto', '200k', 'model'].includes(src.ctxCritMode) ? src.ctxCritMode : 'auto';
  const rawPoll = Number(src.pollIntervalMs);
  const pollIntervalMs = Number.isFinite(rawPoll)
    ? Math.min(30000, Math.max(1500, Math.round(rawPoll)))
    : DEFAULT_SETTINGS.pollIntervalMs;
  const showTokenChartLine = src.showTokenChartLine !== false;
  const selectedHubId = typeof src.selectedHubId === 'string' ? src.selectedHubId.trim().slice(0, 120) : '';
  const selectedAccountEmail = typeof src.selectedAccountEmail === 'string' ? src.selectedAccountEmail.trim().slice(0, 160) : '';
  const supportUrl = sanitizeHttpsUrl(src.supportUrl, '');

  return {
    language,
    currency,
    usdToVnd,
    ctxCritMode,
    pollIntervalMs,
    showTokenChartLine,
    selectedHubId,
    selectedAccountEmail,
    supportUrl,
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
