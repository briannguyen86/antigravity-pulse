import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  UUID_RE,
  WEB_DIR,
  getRuntimePaths,
  loadSettings,
  normalizeLanguage,
  readPluginMeta,
  readPluginVersion,
  saveSettings,
} from './config.mjs';
import { buildDigestFromReports, buildTopSteps } from './digest.mjs';
import { exportSessionCsv, exportSessionMarkdown } from './exporter.mjs';
import { buildSmartHandoff } from './handoff-builder.mjs';
import { buildHistoryReport } from './history-scanner.mjs';
import {
  buildDynamicModelMap,
  checkIdentity,
  ensureHubConnection,
  fetchLiveQuotaState,
  fetchLiveTrajectory,
  findProbedHubAccount,
  getHubConnectionStatus,
  probeLiveHubs,
} from './ls-client.mjs';
import { auditStaticOverhead } from './overhead-auditor.mjs';
import { buildQuotaReport } from './quota-pools.mjs';
import { buildSessionReport } from './session-analytics.mjs';

const STATIC_MIME = {
  '/': 'text/html; charset=utf-8',
  '/index.html': 'text/html; charset=utf-8',
  '/styles.css': 'text/css; charset=utf-8',
  '/app.js': 'application/javascript; charset=utf-8',
  '/i18n.js': 'application/javascript; charset=utf-8',
};

const VALID_RANGES = new Set(['today', '7d', '30d', 'all']);
const LATEST_SESSION_TTL_MS = 5_000;
const assetCache = new Map(); // filePath -> { mtimeMs, body }
let latestSessionMemo = { ts: 0, key: '', id: '' };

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

/** Latest session id (memoised a few seconds to avoid a full history scan per request). */
async function findLatestSessionId(settings, paths) {
  const now = Date.now();
  if (latestSessionMemo.key === paths.dataDir && now - latestSessionMemo.ts < LATEST_SESSION_TTL_MS) {
    return latestSessionMemo.id;
  }
  const hist = await buildHistoryReport({ range: 'all', usdToVnd: settings.usdToVnd, paths });
  const id = hist.recent_sessions?.[0]?.session_id || '';
  latestSessionMemo = { ts: now, key: paths.dataDir, id: UUID_RE.test(id) ? id : '' };
  return latestSessionMemo.id;
}

async function resolveConversationId(data, settings, paths, mode, allowFallback = true) {
  const requested = String(data.conversationId || '').trim();
  if (UUID_RE.test(requested)) return requested;
  const fallbackAllowed = mode === 'standalone' || mode === 'ide-webview' || data.fallbackLatest === '1';
  if (allowFallback && fallbackAllowed) return findLatestSessionId(settings, paths);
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

  if (pathname === '/api/quota' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const liveState = await fetchLiveQuotaState({ ...hubOpts, forceRefresh: isTruthy(data.refresh) });
    return { status: 200, body: buildQuotaReport(liveState) };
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
    return { status: 200, body: buildQuotaReport(liveState) };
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
    });
    return { status: 200, body: report };
  }

  if (pathname === '/api/session' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const conversationId = await resolveConversationId(data, settings, paths, mode);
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
        rawBody: exportSessionMarkdown(report, language),
      };
    }
    return {
      status: 200,
      contentType: 'text/csv; charset=utf-8',
      headers: {
        'Content-Disposition': `attachment; filename="pulse-${shortId}.csv"`,
        'Cache-Control': 'no-store',
      },
      rawBody: exportSessionCsv(report),
    };
  }

  if (pathname === '/api/handoff' && method === 'GET') {
    const settings = loadSettings(paths);
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    const conversationId = await resolveConversationId(data, settings, paths, mode);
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

  // Token-lean digest for agents: ONE short block instead of the full session/quota/audit payloads.
  if (pathname === '/api/digest' && method === 'GET') {
    const settings = loadSettings(paths);
    const hubOpts = buildHubOpts(settings, { ...context, paths, mode });
    const language = data.lang ? normalizeLanguage(data.lang, settings.language) : settings.language;
    // Always re-check the live account first so a login switch is reflected immediately.
    await checkIdentity(hubOpts).catch(() => null);
    const conversationId = await resolveConversationId(data, settings, paths, mode);
    const [liveState, rpcTrajectory] = await Promise.all([
      fetchLiveQuotaState({ ...hubOpts, forceRefresh: isTruthy(data.refresh) }),
      conversationId ? fetchLiveTrajectory(conversationId, hubOpts).catch(() => null) : Promise.resolve(null),
    ]);
    const dynamicModelMap = liveState?.userStatus ? buildDynamicModelMap(liveState.userStatus) : null;
    const session = conversationId
      ? buildSessionReport(conversationId, { paths, settings, rpcTrajectory, dynamicModelMap })
      : null;
    const quota = buildQuotaReport(liveState);
    const audit = auditStaticOverhead({ paths, language, rpcTrajectory });
    const digest = buildDigestFromReports({ session, quota, audit, language });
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
