import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  UUID_RE,
  WEB_DIR,
  getRuntimePaths,
  loadSettings,
  normalizeCustomPricing,
  normalizeLanguage,
  readPluginMeta,
  readPluginVersion,
  saveSettings,
} from './config.mjs';
import { buildDigestFromReports, buildTopSteps } from './digest.mjs';
import { exportSessionCsv, exportSessionMarkdown, exportSessionModelsCsv } from './exporter.mjs';
import { buildSmartHandoff } from './handoff-builder.mjs';
import { buildHistoryReport, syncHistoryIndex } from './history-scanner.mjs';
import { getEffectivePricingCatalog } from './pricing.mjs';
import {
  buildDynamicModelMap,
  checkIdentity,
  ensureHubConnection,
  fetchLiveQuotaState,
  fetchLiveTrajectory,
  fetchLiveTrajectoryCandidates,
  findProbedHubAccount,
  getHubConnectionStatus,
  probeLiveHubs,
} from './ls-client.mjs';
import {
  auditStaticOverhead,
  openConfigShortcutOnOs,
  resolveConfigShortcutTarget,
  toggleMcpServerEnabled,
  togglePluginEnabled,
} from './overhead-auditor.mjs';
import {
  buildProactiveAlerts,
  computeBudgetStatus,
  enrichQuotaReportWithForecastAndBudget,
} from './quota-forecast.mjs';
import { buildQuotaReport } from './quota-pools.mjs';
import { buildSessionReport } from './session-analytics.mjs';
import { findTranscriptPath } from './transcript-parser.mjs';

const STATIC_MIME = {
  '/': 'text/html; charset=utf-8',
  '/index.html': 'text/html; charset=utf-8',
  '/styles.css': 'text/css; charset=utf-8',
  '/app.js': 'application/javascript; charset=utf-8',
  '/i18n.js': 'application/javascript; charset=utf-8',
};

const VALID_RANGES = new Set(['today', '7d', '30d', 'all']);
const LATEST_SESSION_TTL_MS = 5_000;
const MAX_LATEST_SESSION_MEMO = 16;
const assetCache = new Map(); // filePath -> { mtimeMs, body }
const latestSessionMemoMap = new Map(); // key -> { ts, id }

export function resetRouterCacheForTest() {
  latestSessionMemoMap.clear();
}

/** Static asset reader: cached by mtime, never throws (missing file -> null). */
export function readWebAsset(pathname) {
  const clean = pathname === '/' ? '/index.html' : pathname;
  if (!STATIC_MIME[clean]) return null;
  const filePath = join(WEB_DIR, clean.slice(1));
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    const cached = assetCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return { contentType: STATIC_MIME[clean], body: cached.body };
    }
    const body = readFileSync(filePath, 'utf8');
    assetCache.set(filePath, { mtimeMs, body });
    return { contentType: STATIC_MIME[clean], body };
  } catch {
    return null;
  }
}

export function isTruthy(v) {
  return v === true || v === '1' || v === 'true' || v === 1;
}

function buildHubOpts(settings, context = {}) {
  return {
    paths: context.paths || getRuntimePaths(),
    env: context.env || process.env,
    mode: context.mode || 'sidecar',
    selectedHubId: settings?.selectedHubId || '',
    selectedAccountEmail: settings?.selectedAccountEmail || '',
    workspaceUris: Array.isArray(context.workspaceUris) ? context.workspaceUris : [],
  };
}

/** Latest session id scoped by mode + active workspaces (memoised briefly). */
async function findLatestSessionId(settings, paths, hubOpts = {}, forceRefresh = false) {
  const mode = String(hubOpts.mode || 'sidecar');
  const wsList = Array.isArray(hubOpts.workspaceUris) ? hubOpts.workspaceUris : [];
  const memoKey = `${paths.dataDir}|${mode}|${hubOpts.selectedHubId || ''}|${wsList.slice().sort().join(',')}`;
  const now = Date.now();
  const cached = latestSessionMemoMap.get(memoKey);
  if (!forceRefresh && cached && now - cached.ts < LATEST_SESSION_TTL_MS) {
    return cached.id;
  }

  let resolvedId = '';

  // 1) When IDE or workspace-scoped, prefer the active workspace's live LS trajectory first.
  if (mode === 'ide-webview' || wsList.length > 0) {
    const live = await fetchLiveTrajectoryCandidates(hubOpts).catch(() => null);
    if (live && Array.isArray(live.candidates) && live.candidates.length > 0) {
      const wsCandidate = live.candidates.find(
        (c) => c.wsMatched && UUID_RE.test(c.id) && findTranscriptPath(c.id, paths)
      );
      if (wsCandidate) {
        resolvedId = wsCandidate.id;
      } else if (mode === 'ide-webview' && live.hubSource === 'ide_daemon') {
        const ideHubCandidate = live.candidates.find(
          (c) => UUID_RE.test(c.id) && findTranscriptPath(c.id, paths)
        );
        if (ideHubCandidate) resolvedId = ideHubCandidate.id;
      }
    }
  }

  // 2) Disk history fallback: in IDE mode, prefer antigravity-ide sessions before desktop/cli.
  if (!resolvedId) {
    const hist = await buildHistoryReport({ range: 'all', usdToVnd: settings.usdToVnd, paths, customPricing: settings.customPricing });
    const recent = hist.recent_sessions || [];
    const picked = mode === 'ide-webview'
      ? (recent.find((s) => s.source === 'IDE') || recent[0])
      : recent[0];
    const id = picked?.session_id || '';
    if (UUID_RE.test(id)) resolvedId = id;
  }

  if (latestSessionMemoMap.size >= MAX_LATEST_SESSION_MEMO && !latestSessionMemoMap.has(memoKey)) {
    const oldestKey = latestSessionMemoMap.keys().next().value;
    latestSessionMemoMap.delete(oldestKey);
  }
  latestSessionMemoMap.set(memoKey, { ts: now, id: resolvedId });
  return resolvedId;
}

async function resolveConversationId(data, settings, paths, mode, hubOpts = {}, allowFallback = true) {
  const requested = String(data.conversationId || '').trim();
  if (UUID_RE.test(requested)) return requested;
  const fallbackAllowed = mode === 'standalone' || mode === 'ide-webview' || data.fallbackLatest === '1';
  if (allowFallback && fallbackAllowed) return findLatestSessionId(settings, paths, hubOpts, isTruthy(data.refresh));
  return '';
}

async function loadSessionReport(conversationId, settings, hubOpts) {
  const [liveState, rpcTrajectory] = await Promise.all([
    fetchLiveQuotaState({ ...hubOpts, forceRefresh: false }).catch(() => null),
    fetchLiveTrajectory(conversationId, hubOpts).catch(() => null),
  ]);
  const dynamicModelMap = liveState?.userStatus ? buildDynamicModelMap(liveState.userStatus) : null;
  return buildSessionReport(conversationId, {
    paths: hubOpts.paths,
    settings,
    rpcTrajectory,
    dynamicModelMap,
  });
}

function badRequest(error) {
  return { status: 400, body: { error } };
}

async function buildLiveEnrichedQuota(liveState, settings, paths, language) {
  const baseQuota = buildQuotaReport(liveState);
  const dynamicModelMap = liveState?.userStatus ? buildDynamicModelMap(liveState.userStatus) : null;
  const idx = await syncHistoryIndex({
    paths,
    dynamicModelMap,
    customPricing: settings.customPricing,
  }).catch(() => ({ entries: {} }));
  return enrichQuotaReportWithForecastAndBudget(baseQuota, {
    paths,
    settings,
    language: language || settings.language,
    historyEntries: idx?.entries || {},
  });
}

export async function handleApiRoute(pathname, method, data = {}, context = {}) {
  const paths = context.paths || getRuntimePaths();
  const mode = context.mode || 'sidecar';
  const safeData = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  data = safeData;

  if (pathname === '/api/health' && method === 'GET') {
    const settings = loadSettings(paths);
    const meta = readPluginMeta();
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    await ensureHubConnection({ ...hubOpts, force: isTruthy(data.refresh) }).catch(() => null);
    const hub = getHubConnectionStatus();
    return {
      status: 200,
      body: {
        ok: true,
        version: meta.version || readPluginVersion(),
        mode,
        support_url: settings.supportUrl || meta.supportUrl,
        repo_url: meta.repository,
        ls_connected: hub.connected,
        ls_source: hub.source,
        ls_hub_id: hub.hub_id,
        ls_email_masked: hub.email_masked,
        active_conversation_id: context.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      },
    };
  }

  // Cheap account-identity probe: the UI polls this to auto-reload when the account/hub changes.
  if (pathname === '/api/identity' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const identity = await checkIdentity(hubOpts).catch((err) => ({
      identity_key: 'error',
      changed: false,
      connected: false,
      error: err.message,
    }));
    return { status: 200, body: identity };
  }

  if (pathname === '/api/settings' && method === 'GET') {
    return { status: 200, body: loadSettings(paths) };
  }

  if (pathname === '/api/settings' && method === 'POST') {
    return { status: 200, body: saveSettings(data, paths) };
  }

  if (pathname === '/api/pricing' && method === 'GET') {
    const settings = loadSettings(paths);
    return { status: 200, body: getEffectivePricingCatalog(settings.customPricing) };
  }

  if (pathname === '/api/pricing' && method === 'POST') {
    const current = loadSettings(paths);
    const op = String(data.mode || 'replace').toLowerCase();
    let nextCustom;
    if (op === 'reset') {
      nextCustom = {};
    } else if (op === 'merge') {
      const incoming = normalizeCustomPricing(data.customPricing ?? data.pricing ?? data);
      nextCustom = { ...(current.customPricing || {}), ...incoming };
    } else if (op === 'delete') {
      const targetKey = String(data.model || '').trim().toLowerCase();
      nextCustom = { ...(current.customPricing || {}) };
      if (targetKey) delete nextCustom[targetKey];
    } else {
      nextCustom = normalizeCustomPricing(data.customPricing ?? data.pricing ?? {});
    }
    const saved = saveSettings({ customPricing: nextCustom }, paths);
    return { status: 200, body: getEffectivePricingCatalog(saved.customPricing) };
  }

  if (pathname === '/api/quota' && method === 'GET') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const liveState = await fetchLiveQuotaState({ ...hubOpts, forceRefresh: isTruthy(data.refresh) });
    return { status: 200, body: await buildLiveEnrichedQuota(liveState, settings, paths, language) };
  }

  if (pathname === '/api/budget' && method === 'GET') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const idx = await syncHistoryIndex({ paths, customPricing: settings.customPricing }).catch(() => ({ entries: {} }));
    const budget = computeBudgetStatus(idx?.entries || {}, settings);
    const alerts = buildProactiveAlerts({ pools: [], budget, language });
    return { status: 200, body: { budget, alerts } };
  }

  if (pathname === '/api/quota/select' && method === 'POST') {
    const reqHubId = String(data.hubId || 'auto').trim().slice(0, 120);
    const isAuto = !reqHubId || reqHubId === 'auto';
    let targetEmail = '';
    if (!isAuto) {
      let matched = findProbedHubAccount(reqHubId);
      if (!matched) {
        await probeLiveHubs({ paths, env: context.env || process.env }).catch(() => []);
        matched = findProbedHubAccount(reqHubId);
      }
      if (!matched) return { status: 404, body: { error: 'unknown-hub' } };
      targetEmail = matched.email || '';
    }
    const saved = saveSettings({
      selectedHubId: isAuto ? '' : reqHubId,
      selectedAccountEmail: isAuto ? '' : targetEmail,
    }, paths);
    const hubOpts = buildHubOpts(saved, { ...context, paths, mode });
    const liveState = await fetchLiveQuotaState({ ...hubOpts, forceRefresh: true });
    return { status: 200, body: await buildLiveEnrichedQuota(liveState, saved, paths, saved.language) };
  }

  if (pathname === '/api/history' && method === 'GET') {
    const range = VALID_RANGES.has(String(data.range)) ? String(data.range) : '7d';
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const liveState = await fetchLiveQuotaState({ ...hubOpts, forceRefresh: false }).catch(() => null);
    const dynamicModelMap = liveState?.userStatus ? buildDynamicModelMap(liveState.userStatus) : null;
    const report = await buildHistoryReport({
      range,
      usdToVnd: settings.usdToVnd,
      paths,
      dynamicModelMap,
      customPricing: settings.customPricing,
    });
    return { status: 200, body: report };
  }

  if (pathname === '/api/session' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const conversationId = await resolveConversationId(data, settings, paths, mode, hubOpts);
    if (!conversationId) return { status: 200, body: { error: 'no-conversation' } };
    return { status: 200, body: await loadSessionReport(conversationId, settings, hubOpts) };
  }

  if (pathname === '/api/export' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const conversationId = String(data.conversationId || '').trim();
    const format = String(data.format || 'csv').toLowerCase();
    if (!UUID_RE.test(conversationId)) return badRequest('invalid-conversation-id');
    const report = await loadSessionReport(conversationId, settings, hubOpts);
    if (report.error) return { status: 404, body: report };

    const shortId = conversationId.slice(0, 8);
    if (format === 'models-csv' || format === 'models') {
      return {
        status: 200,
        contentType: 'text/csv; charset=utf-8',
        headers: {
          'Content-Disposition': `attachment; filename="pulse-${shortId}-models.csv"`,
          'Cache-Control': 'no-store',
        },
        rawBody: exportSessionModelsCsv(report, settings),
      };
    }
    if (format === 'json') {
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        headers: {
          'Content-Disposition': `attachment; filename="pulse-${shortId}.json"`,
          'Cache-Control': 'no-store',
        },
        rawBody: JSON.stringify(report, null, 2),
      };
    }
    if (format === 'md' || format === 'markdown') {
      const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
      return {
        status: 200,
        contentType: 'text/markdown; charset=utf-8',
        headers: {
          'Content-Disposition': `attachment; filename="pulse-${shortId}.md"`,
          'Cache-Control': 'no-store',
        },
        rawBody: exportSessionMarkdown(report, language, settings.currency, settings.localCurrency, settings.fxRate),
      };
    }
    return {
      status: 200,
      contentType: 'text/csv; charset=utf-8',
      headers: {
        'Content-Disposition': `attachment; filename="pulse-${shortId}.csv"`,
        'Cache-Control': 'no-store',
      },
      rawBody: exportSessionCsv(report, settings),
    };
  }

  if (pathname === '/api/handoff' && method === 'GET') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const conversationId = await resolveConversationId(data, settings, paths, mode, hubOpts);
    if (!conversationId) return badRequest('no-conversation');
    const result = buildSmartHandoff(conversationId, { paths, language });
    return { status: result.error ? 404 : 200, body: result };
  }

  if (pathname === '/api/audit' && method === 'GET') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    let conversationId = String(data.conversationId || '').trim();
    if (!UUID_RE.test(conversationId)) {
      conversationId = String(context.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    }
    const rpcTrajectory = UUID_RE.test(conversationId)
      ? await fetchLiveTrajectory(conversationId, hubOpts).catch(() => null)
      : null;
    return {
      status: 200,
      body: auditStaticOverhead({ paths, language, rpcTrajectory }),
    };
  }

  if (pathname === '/api/audit/toggle-plugin' && method === 'POST') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const res = togglePluginEnabled(data.plugin, isTruthy(data.enabled), paths);
    if (!res.ok) return { status: res.status || 400, body: { error: res.error } };
    return {
      status: 200,
      body: { ok: true, plugin: res.plugin, enabled: res.enabled, audit: auditStaticOverhead({ paths, language }) },
    };
  }

  if (pathname === '/api/audit/toggle-mcp' && method === 'POST') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const res = toggleMcpServerEnabled(data.server, isTruthy(data.enabled), paths);
    if (!res.ok) return { status: res.status || 400, body: { error: res.error } };
    return {
      status: 200,
      body: { ok: true, server: res.server, enabled: res.enabled, audit: auditStaticOverhead({ paths, language }) },
    };
  }

  if (pathname === '/api/audit/open-shortcut' && method === 'POST') {
    const target = String(data.target || '').trim().toLowerCase();
    const info = resolveConfigShortcutTarget(target, paths);
    if (!info) return badRequest('invalid-target');
    if (mode === 'ide-webview') {
      return { status: 200, body: { ok: true, target: info.target, kind: info.kind, exists: info.exists } };
    }
    const res = openConfigShortcutOnOs(target, paths);
    if (!res.ok) return { status: res.status || 400, body: { error: res.error } };
    return { status: 200, body: { ok: true, target: res.target, opened: true } };
  }

  // Token-lean digest for agents: ONE short block instead of the full session/quota/audit payloads.
  if (pathname === '/api/digest' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    // Always re-check the live account first so a login switch is reflected immediately.
    await checkIdentity(hubOpts).catch(() => null);
    const conversationId = await resolveConversationId(data, settings, paths, mode, hubOpts);
    const [liveState, rpcTrajectory] = await Promise.all([
      fetchLiveQuotaState({ ...hubOpts, forceRefresh: isTruthy(data.refresh) }),
      conversationId ? fetchLiveTrajectory(conversationId, hubOpts).catch(() => null) : Promise.resolve(null),
    ]);
    const dynamicModelMap = liveState?.userStatus ? buildDynamicModelMap(liveState.userStatus) : null;
    const session = conversationId
      ? buildSessionReport(conversationId, { paths, settings, rpcTrajectory, dynamicModelMap })
      : null;
    const quota = await buildLiveEnrichedQuota(liveState, settings, paths, language);
    const audit = auditStaticOverhead({ paths, language, rpcTrajectory });
    const digest = buildDigestFromReports({
      session,
      quota,
      audit,
      language,
      currency: settings.currency,
      localCurrency: settings.localCurrency,
      fxRate: settings.fxRate,
    });
    if (data.format === 'text') {
      return { status: 200, contentType: 'text/plain; charset=utf-8', headers: { 'Cache-Control': 'no-store' }, rawBody: digest.text };
    }
    const { text, ...rest } = digest;
    return {
      status: 200,
      body: { ...rest, text, top_steps: data.top ? buildTopSteps(session, Number(data.top)) : undefined },
    };
  }

  return null;
}
