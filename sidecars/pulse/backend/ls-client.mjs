import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { basename, join } from 'node:path';
import { UUID_RE, getRuntimePaths, maskEmail } from './config.mjs';

const QUOTA_CACHE_TTL_MS = 10_000;
const HUB_DISCOVERY_COOLDOWN_MS = 4_000;
const EMPTY_EMAIL_REPROBE_COOLDOWN_MS = 15_000;

let runtimeEndpoint = {
  hubId: '',
  baseUrl: '',
  csrfToken: '',
  pid: 0,
  source: '',
  email: '',
  emailMasked: '',
  tierName: '',
  selectionKey: '',
  lastDiscoverMs: 0,
};

const ENDPOINT_MAX_AGE_MS = 30_000;
const FORCE_MIN_INTERVAL_MS = 800;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

let probedHubsCache = [];
/** selectionKey -> in-flight discovery promise (coalesces concurrent callers per selection). */
const inFlightDiscoveries = new Map();
let lastIdentityKey = null;
let lastEmptyEmailReprobeMs = 0;

function emptyQuotaCache() {
  return {
    ts: 0,
    lastAttemptTs: 0,
    selectionKey: '',
    hubId: '',
    data: null,
    userStatus: null,
    error: null,
  };
}

let quotaCache = emptyQuotaCache();

export function invalidateQuotaCache() {
  quotaCache = emptyQuotaCache();
}

function normalizeWsUri(rawUri) {
  let s = String(rawUri || '').trim();
  if (!s) return '';
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw if malformed percent encoding
  }
  return s.replace(/\\/g, '/').replace(/^file:\/\/\/?/i, 'file:///').toLowerCase().replace(/\/+$/, '');
}

function workspaceFolderLabel(rawUri) {
  const norm = normalizeWsUri(rawUri);
  if (!norm) return '';
  const tail = basename(norm);
  return tail || norm;
}

function buildSelectionKey(options = {}) {
  const hub = String(options.selectedHubId || '').trim();
  const email = String(options.selectedAccountEmail || '').trim().toLowerCase();
  const ws = Array.isArray(options.workspaceUris)
    ? options.workspaceUris.map(normalizeWsUri).filter(Boolean).sort().join(',')
    : '';
  const mode = String(options.mode || 'sidecar');
  return `${hub}|${email}|${ws}|${mode}`;
}

function extractPortFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.port || (u.protocol === 'https:' ? '443' : '80');
  } catch {
    return '0';
  }
}

function accountGroupKey(hub) {
  const email = String(hub?.email || '').trim().toLowerCase();
  if (email) return `email:${email}`;
  const masked = String(hub?.emailMasked || maskEmail(hub?.email) || '').trim().toLowerCase();
  if (masked) return `masked:${masked}|${String(hub?.tierName || '').trim().toLowerCase()}`;
  return `hub:${String(hub?.hubId || '')}`;
}

function formatAvailableAccounts(activeHubId) {
  const groups = new Map();
  for (const h of probedHubsCache) {
    const key = accountGroupKey(h);
    const isThisActive = Boolean(activeHubId && h.hubId === activeHubId);
    const masked = h.emailMasked || maskEmail(h.email);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        hub_id: h.hubId,
        email_masked: masked,
        tier_name: h.tierName || '',
        source: h.source || '',
        workspace_names: [...new Set(h.workspaceNames || [])].slice(0, 5),
        window_count: 1,
        active: isThisActive,
      });
      continue;
    }
    existing.window_count += 1;
    for (const ws of h.workspaceNames || []) {
      if (ws && !existing.workspace_names.includes(ws) && existing.workspace_names.length < 5) {
        existing.workspace_names.push(ws);
      }
    }
    if (!existing.tier_name && h.tierName) existing.tier_name = h.tierName;
    if (isThisActive) {
      existing.hub_id = h.hubId;
      existing.source = h.source || existing.source;
      existing.active = true;
    }
  }
  return [...groups.values()];
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function postLoopbackHttps(urlStr, csrfToken, bodyText, timeoutMs) {
  const parsed = new URL(urlStr);
  if (!isLoopbackUrl(urlStr) || parsed.protocol !== 'https:') {
    return Promise.reject(new Error('Refusing non-loopback HTTPS request'));
  }
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(bodyText, 'utf8');
    let settled = false;
    const req = httpsRequest(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(parsed.port || 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
          'Content-Length': buf.length,
        },
      },
      (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (c) => {
          received += c.length;
          if (received > MAX_RESPONSE_BYTES) {
            if (!settled) {
              settled = true;
              reject(new Error('LS response too large'));
            }
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const status = Number(res.statusCode || 0);
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => JSON.parse(text || '{}'),
            text: async () => text,
          });
        });
        res.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      if (!settled) {
        settled = true;
        const err = new Error(`LS HTTPS timeout (${timeoutMs}ms)`);
        req.destroy(err);
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.write(buf);
    req.end();
  });
}

async function postLsRpcRaw(baseUrl, csrfToken, method, body, timeoutMs = 4000) {
  const urlStr = `${baseUrl}/exa.language_server_pb.LanguageServerService/${method}`;
  const bodyText = JSON.stringify(body || {});
  if (urlStr.startsWith('https://')) {
    return postLoopbackHttps(urlStr, csrfToken, bodyText, timeoutMs);
  }
  return fetch(urlStr, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
    },
    body: bodyText,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export function scanLiveHubCandidates(daemonDirs) {
  const candidates = [];
  for (const dir of daemonDirs || []) {
    if (!dir || !existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_.*\.json$/i.test(name)) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        const parsed = JSON.parse(readFileSync(full, 'utf8'));
        const csrfToken = String(parsed?.csrfToken || parsed?.csrf_token || '').trim();
        const pid = Number(parsed?.pid) || 0;
        if (!csrfToken || !isPidAlive(pid)) continue;
        const httpPort = Number(parsed?.httpPort || parsed?.port) || 0;
        const httpsPort = Number(parsed?.httpsPort) || 0;
        const urls = [];
        if (httpPort > 0 && httpPort <= 65535) urls.push(`http://127.0.0.1:${httpPort}`);
        if (httpsPort > 0 && httpsPort <= 65535) urls.push(`https://127.0.0.1:${httpsPort}`);
        if (urls.length === 0) continue;
        candidates.push({
          pid,
          mtimeMs: Number(st.mtimeMs || 0),
          csrfToken,
          urls,
          source: /[\\/]antigravity-cli[\\/]daemon[\\/]?$/i.test(dir)
            ? 'cli_daemon'
            : /[\\/]antigravity-ide[\\/]daemon[\\/]?$/i.test(dir)
              ? 'ide_daemon'
              : 'desktop_daemon',
        });
      } catch {
        // ignore malformed or transient hub file
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.pid - a.pid);
  return candidates;
}

async function probeSingleCandidate(cand, includeWorkspaces = true) {
  for (const baseUrl of cand.urls || []) {
    if (!isLoopbackUrl(baseUrl)) continue;
    try {
      const res = await postLsRpcRaw(baseUrl, cand.csrfToken, 'GetUserStatus', {}, 1500);
      if (!res.ok) continue;
      const usJson = await res.json().catch(() => null);
      const userStatus = usJson?.userStatus || null;
      const email = String(userStatus?.email || '').trim();
      const tierName = String(
        userStatus?.userTier?.name || userStatus?.planStatus?.planInfo?.planName || ''
      ).trim();

      let workspaces = [];
      let workspaceNames = [];
      if (includeWorkspaces) {
        const traj = await postLsRpcRaw(baseUrl, cand.csrfToken, 'GetAllCascadeTrajectories', {}, 1200)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        const summs = Object.values(traj?.trajectorySummaries || {});
        const uriSet = new Set();
        const nameSet = new Set();
        for (const s of summs) {
          for (const w of s?.workspaces || []) {
            const norm = normalizeWsUri(w?.workspaceFolderAbsoluteUri);
            if (!norm) continue;
            uriSet.add(norm);
            const lbl = workspaceFolderLabel(norm);
            if (lbl) nameSet.add(lbl);
          }
        }
        workspaces = [...uriSet];
        workspaceNames = [...nameSet].slice(0, 3);
      }

      const normBase = baseUrl.replace(/\/+$/, '');
      const hubId = cand.isEnv
        ? 'env'
        : `pid:${cand.pid || 0}:${extractPortFromUrl(normBase)}`;

      return {
        hubId,
        baseUrl: normBase,
        csrfToken: cand.csrfToken,
        pid: cand.pid || 0,
        source: cand.source || 'daemon',
        mtimeMs: cand.mtimeMs || 0,
        isEnv: Boolean(cand.isEnv),
        email,
        emailMasked: maskEmail(email),
        tierName,
        workspaces,
        workspaceNames,
      };
    } catch {
      // try next candidate URL
    }
  }
  return null;
}

export async function probeLiveHubs(options = {}) {
  const paths = options.paths || getRuntimePaths();
  const env = options.env || process.env;
  const includeWorkspaces = options.includeWorkspaces !== false;

  const rawCandidates = [];
  const envAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envCsrf) {
    const baseUrl = /^https?:\/\//i.test(envAddr) ? envAddr.replace(/\/+$/, '') : `http://${envAddr}`;
    if (isLoopbackUrl(baseUrl)) {
      rawCandidates.push({
        pid: 0,
        mtimeMs: Number.MAX_SAFE_INTEGER,
        csrfToken: envCsrf,
        urls: [baseUrl],
        source: 'env',
        isEnv: true,
      });
    }
  }

  for (const cand of scanLiveHubCandidates(paths.daemonDirs)) {
    rawCandidates.push({ ...cand, isEnv: false });
  }

  const settled = await Promise.all(
    rawCandidates.map((cand) => probeSingleCandidate(cand, includeWorkspaces))
  );

  // Merge duplicates pointing to the same baseUrl (canonicalizing localhost -> 127.0.0.1)
  const byUrl = new Map();
  for (const item of settled) {
    if (!item) continue;
    const dedupKey = item.baseUrl.replace(/^http(s?):\/\/localhost(?=:|$)/i, 'http$1://127.0.0.1');
    const prev = byUrl.get(dedupKey);
    if (!prev) {
      byUrl.set(dedupKey, item);
    } else {
      // Keep `prev` as the base (it owns csrfToken/pid/source); only fill missing fields.
      const daemonMtime = [prev, item].filter((x) => !x.isEnv).map((x) => x.mtimeMs).filter(Boolean);
      byUrl.set(dedupKey, {
        ...prev,
        isEnv: prev.isEnv || item.isEnv,
        pid: prev.pid || item.pid,
        mtimeMs: daemonMtime.length ? Math.max(...daemonMtime) : prev.mtimeMs,
        email: prev.email || item.email,
        emailMasked: prev.emailMasked || item.emailMasked,
        tierName: prev.tierName || item.tierName,
        workspaces: prev.workspaces.length ? prev.workspaces : item.workspaces,
        workspaceNames: prev.workspaceNames.length ? prev.workspaceNames : item.workspaceNames,
      });
    }
  }

  const list = [...byUrl.values()].sort(
    (a, b) => Number(b.isEnv) - Number(a.isEnv) || (b.mtimeMs || 0) - (a.mtimeMs || 0)
  );
  probedHubsCache = list;
  return list;
}

function chooseBestHub(probed, options = {}) {
  if (!probed || probed.length === 0) return null;
  const selectedHubId = String(options.selectedHubId || '').trim();
  const selectedEmail = String(options.selectedAccountEmail || '').trim().toLowerCase();
  const mode = String(options.mode || 'sidecar');
  const normTargetWs = Array.isArray(options.workspaceUris)
    ? options.workspaceUris.map(normalizeWsUri).filter(Boolean)
    : [];

  const matchesTargetWs = (h) =>
    normTargetWs.length > 0 &&
    h.workspaces.some((hw) => normTargetWs.some((tw) => hw === tw || hw.startsWith(`${tw}/`) || tw.startsWith(`${hw}/`)));

  if (selectedHubId && selectedHubId !== 'auto') {
    if (selectedEmail) {
      const accountHubs = probed.filter((h) => h.email && h.email.toLowerCase() === selectedEmail);
      const wsAccountMatch = accountHubs.find(matchesTargetWs);
      if (wsAccountMatch) return wsAccountMatch;
    }
    const byId = probed.find((h) => h.hubId === selectedHubId);
    if (byId) return byId;
    if (selectedEmail) {
      const byEmail = probed.find((h) => h.email && h.email.toLowerCase() === selectedEmail);
      if (byEmail) return byEmail;
    }
  }

  // Auto selection: match active workspace URI first (vital when Antigravity IDE & 2.0 run side by side)
  if (normTargetWs.length > 0) {
    const wsMatch = probed.find(matchesTargetWs);
    if (wsMatch) return wsMatch;
  }

  if (mode === 'ide-webview') {
    const ideDaemon = probed.find((h) => !h.isEnv && h.workspaces.length > 0);
    if (ideDaemon) return ideDaemon;
  }

  if (mode === 'sidecar') {
    const envHub = probed.find((h) => h.isEnv);
    if (envHub) return envHub;
  }

  return probed[0];
}

function emptyEndpoint(selectionKey, attemptMs) {
  return {
    hubId: '',
    baseUrl: '',
    csrfToken: '',
    pid: 0,
    source: '',
    email: '',
    emailMasked: '',
    tierName: '',
    selectionKey,
    lastDiscoverMs: attemptMs,
  };
}

function isEndpointFresh(ep, selectionKey, now) {
  if (ep.selectionKey !== selectionKey || !(ep.lastDiscoverMs > 0)) return false;
  const age = now - ep.lastDiscoverMs;
  if (!ep.baseUrl) return age < HUB_DISCOVERY_COOLDOWN_MS;
  if (age >= ENDPOINT_MAX_AGE_MS) return false;
  return ep.pid === 0 || isPidAlive(ep.pid);
}

export async function ensureHubConnection(options = {}) {
  const force = Boolean(options.force);
  const paths = options.paths || getRuntimePaths();
  const env = options.env || process.env;
  const selectionKey = buildSelectionKey(options);
  const now = Date.now();

  if (!force && isEndpointFresh(runtimeEndpoint, selectionKey, now)) {
    return runtimeEndpoint;
  }
  // Join an in-flight discovery for the SAME selection (forced or not).
  const pending = inFlightDiscoveries.get(selectionKey);
  if (pending) return pending;
  // Probe-storm guard: a forced discovery for this selection just finished.
  if (
    force &&
    runtimeEndpoint.selectionKey === selectionKey &&
    runtimeEndpoint.baseUrl &&
    now - runtimeEndpoint.lastDiscoverMs < FORCE_MIN_INTERVAL_MS
  ) {
    return runtimeEndpoint;
  }

  const promise = (async () => {
    const attemptMs = Date.now();
    const probed = await probeLiveHubs({ paths, env, includeWorkspaces: true });
    const chosen = chooseBestHub(probed, options);
    runtimeEndpoint = chosen
      ? {
          hubId: chosen.hubId,
          baseUrl: chosen.baseUrl,
          csrfToken: chosen.csrfToken,
          pid: chosen.pid,
          source: chosen.source,
          email: chosen.email,
          emailMasked: chosen.emailMasked,
          tierName: chosen.tierName,
          selectionKey,
          lastDiscoverMs: attemptMs,
        }
      : emptyEndpoint(selectionKey, attemptMs);
    return runtimeEndpoint;
  })().finally(() => {
    // Only clear our own entry (a newer call for the same key must not be dropped).
    if (inFlightDiscoveries.get(selectionKey) === promise) inFlightDiscoveries.delete(selectionKey);
  });

  inFlightDiscoveries.set(selectionKey, promise);
  return promise;
}

export function getHubConnectionStatus() {
  return {
    connected: Boolean(runtimeEndpoint.baseUrl),
    hub_id: runtimeEndpoint.hubId || null,
    endpoint: runtimeEndpoint.baseUrl || null,
    source: runtimeEndpoint.source || null,
    email_masked: runtimeEndpoint.emailMasked || null,
    available_accounts: formatAvailableAccounts(runtimeEndpoint.hubId),
  };
}

export function findProbedHubAccount(hubId) {
  const id = String(hubId || '').trim();
  if (!id || id === 'auto') return null;
  return probedHubsCache.find((h) => h.hubId === id) || null;
}

export async function callLsRpc(method, body = {}, timeoutMs = 4000, options = {}) {
  const ep = await ensureHubConnection({ force: false, ...options });
  if (!ep.baseUrl) {
    throw new Error('Language Server Hub unavailable');
  }
  let res;
  try {
    res = await postLsRpcRaw(ep.baseUrl, ep.csrfToken, method, body, timeoutMs);
  } catch (err) {
    // Network error -> hub may have restarted: one coalesced forced re-discovery, then retry once.
    const refreshed = await ensureHubConnection({ ...options, force: true });
    if (!refreshed.baseUrl) throw err;
    res = await postLsRpcRaw(refreshed.baseUrl, refreshed.csrfToken, method, body, timeoutMs);
  }

  if (!res.ok && (res.status === 401 || res.status === 403)) {
    const refreshed = await ensureHubConnection({ ...options, force: true });
    if (refreshed.baseUrl) {
      res = await postLsRpcRaw(refreshed.baseUrl, refreshed.csrfToken, method, body, timeoutMs);
    }
  }

  if (!res.ok) {
    throw new Error(`RPC ${method} HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Cheap account-identity probe (called on every UI poll).
 * Detects account/hub changes (login switch, new window, hub restart) and
 * invalidates account-scoped caches so the next read is fresh.
 */
export async function checkIdentity(options = {}) {
  let ep = await ensureHubConnection({ ...options, force: false });
  let email = '';
  let tierName = ep.tierName || '';
  let rpcReachable = false;

  if (ep.baseUrl) {
    try {
      const res = await postLsRpcRaw(ep.baseUrl, ep.csrfToken, 'GetUserStatus', {}, 1500);
      if (res.ok) {
        rpcReachable = true;
        const j = await res.json().catch(() => null);
        const us = j?.userStatus || null;
        email = String(us?.email || '').trim();
        tierName = String(us?.userTier?.name || us?.planStatus?.planInfo?.planName || '').trim();
      }
    } catch {
      // endpoint unreachable -> fall through to forced re-discovery
    }

    if (!rpcReachable) {
      ep = await ensureHubConnection({ ...options, force: true });
      email = ep.email || '';
      tierName = ep.tierName || '';
    } else if (!email) {
      // Hub responded HTTP 200 without an email (signed out or still initializing).
      // Throttle cross-hub re-probing to avoid a probe storm on every 3s UI poll.
      const now = Date.now();
      if (now - lastEmptyEmailReprobeMs >= EMPTY_EMAIL_REPROBE_COOLDOWN_MS) {
        lastEmptyEmailReprobeMs = now;
        ep = await ensureHubConnection({ ...options, force: true });
        email = ep.email || '';
        tierName = ep.tierName || '';
      }
    } else {
      lastEmptyEmailReprobeMs = 0;
    }
  }

  if (ep.baseUrl && runtimeEndpoint === ep) {
    if (email !== ep.email) {
      ep.email = email;
      ep.emailMasked = maskEmail(email);
    }
    if (tierName !== ep.tierName) {
      ep.tierName = tierName;
    }
  }
  const rawKey = `${ep.hubId}|${email.toLowerCase()}`;
  const identityKey = createHash('sha1').update(rawKey).digest('hex').slice(0, 12);
  const changed = lastIdentityKey !== null && lastIdentityKey !== identityKey;
  lastIdentityKey = identityKey;
  if (changed) invalidateQuotaCache();
  return {
    identity_key: identityKey,
    changed,
    connected: Boolean(ep.baseUrl),
    hub_id: ep.hubId || null,
    email_masked: ep.emailMasked || null,
    tier_name: ep.tierName || null,
  };
}

export function buildDynamicModelMap(userStatus) {
  const map = new Map();
  const cfgs = userStatus?.cascadeModelConfigData?.clientModelConfigs || userStatus?.clientModelConfigs || [];
  if (!Array.isArray(cfgs)) return map;
  for (const cfg of cfgs) {
    const rawKey = cfg?.modelOrAlias?.model;
    if (!rawKey) continue;
    map.set(rawKey, {
      modelId: String(cfg.modelId || ''),
      label: String(cfg.label || cfg.modelId || rawKey),
      quotaInfo: cfg.quotaInfo || null,
    });
  }
  return map;
}

export async function fetchLiveQuotaState(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const selectionKey = buildSelectionKey(options);
  const selectionChanged = selectionKey !== quotaCache.selectionKey;
  const now = Date.now();
  const hubMatches = !runtimeEndpoint.hubId || runtimeEndpoint.hubId === quotaCache.hubId;

  if (!forceRefresh && !selectionChanged && hubMatches && quotaCache.data && now - quotaCache.ts < QUOTA_CACHE_TTL_MS) {
    return {
      quotaSummary: quotaCache.data,
      userStatus: quotaCache.userStatus,
      fetchedAtMs: quotaCache.ts,
      isStale: false,
      error: null,
      connected: true,
      activeHubId: quotaCache.hubId,
      availableAccounts: formatAvailableAccounts(quotaCache.hubId),
    };
  }

  if (!forceRefresh && !selectionChanged && quotaCache.lastAttemptTs > 0 && now - quotaCache.lastAttemptTs < 4000 && quotaCache.error) {
    return {
      quotaSummary: quotaCache.data,
      userStatus: quotaCache.userStatus,
      fetchedAtMs: quotaCache.ts || 0,
      isStale: Boolean(quotaCache.data),
      error: quotaCache.error,
      connected: false,
      activeHubId: '',
      availableAccounts: formatAvailableAccounts(''),
    };
  }

  if (selectionChanged) {
    // Never serve data that belongs to a previous account/hub selection.
    quotaCache = { ...emptyQuotaCache(), selectionKey };
  }
  quotaCache.lastAttemptTs = now;

  try {
    // Explicit refresh or selection switch: re-probe live hubs first so new logins apply immediately.
    const ep = await ensureHubConnection({ ...options, force: forceRefresh || selectionChanged });
    if (!ep.baseUrl) {
      throw new Error('Language Server Hub unavailable');
    }

    const [usRes, qsRes] = await Promise.all([
      callLsRpc('GetUserStatus', {}, 3000, options),
      callLsRpc('RetrieveUserQuotaSummary', { forceRefresh }, 4500, options).catch(() => null),
    ]);
    const userStatus = usRes?.userStatus || null;
    const quotaSummary = qsRes?.response !== undefined ? qsRes.response : qsRes;

    const liveEmail = String(userStatus?.email || '').trim();
    // Mutate only if this endpoint is still the active one (a concurrent discovery may have replaced it).
    if (liveEmail && runtimeEndpoint === ep && liveEmail !== ep.email) {
      ep.email = liveEmail;
      ep.emailMasked = maskEmail(liveEmail);
    }

    const doneAt = Date.now();
    quotaCache = {
      ts: doneAt,
      lastAttemptTs: doneAt,
      selectionKey,
      hubId: ep.hubId,
      data: quotaSummary,
      userStatus,
      error: null,
    };
    return {
      quotaSummary,
      userStatus,
      fetchedAtMs: doneAt,
      isStale: false,
      error: null,
      connected: true,
      activeHubId: ep.hubId,
      availableAccounts: formatAvailableAccounts(ep.hubId),
    };
  } catch (err) {
    quotaCache.error = err.message;
    quotaCache.selectionKey = selectionKey;
    return {
      quotaSummary: quotaCache.data,
      userStatus: quotaCache.userStatus,
      fetchedAtMs: quotaCache.ts || 0,
      isStale: Boolean(quotaCache.data),
      error: err.message,
      connected: false,
      activeHubId: '',
      availableAccounts: formatAvailableAccounts(''),
    };
  }
}

export async function fetchLiveTrajectory(cascadeId, options = {}) {
  if (!cascadeId) return null;
  try {
    const res = await callLsRpc('GetCascadeTrajectory', { cascadeId }, 3500, options);
    return res && typeof res === 'object' ? res : null;
  } catch {
    return null;
  }
}

export async function fetchLiveTrajectoryCandidates(options = {}) {
  try {
    const ep = await ensureHubConnection({ ...options, force: false });
    if (!ep.baseUrl) return { hubId: '', hubSource: '', candidates: [] };
    const res = await callLsRpc('GetAllCascadeTrajectories', {}, 1800, options);
    const summaries = res?.trajectorySummaries;
    if (!summaries || typeof summaries !== 'object') {
      return { hubId: ep.hubId || '', hubSource: ep.source || '', candidates: [] };
    }
    const normTargetWs = Array.isArray(options.workspaceUris)
      ? options.workspaceUris.map(normalizeWsUri).filter(Boolean)
      : [];

    const candidates = [];
    for (const [key, summary] of Object.entries(summaries)) {
      const rawId = UUID_RE.test(key)
        ? key
        : UUID_RE.test(String(summary?.trajectoryId || ''))
          ? String(summary.trajectoryId)
          : '';
      if (!rawId) continue;
      const wsList = Array.isArray(summary?.workspaces)
        ? summary.workspaces.map((w) => normalizeWsUri(w?.workspaceFolderAbsoluteUri)).filter(Boolean)
        : [];
      const wsMatched =
        normTargetWs.length > 0 &&
        wsList.some((hw) =>
          normTargetWs.some((tw) => hw === tw || hw.startsWith(`${tw}/`) || tw.startsWith(`${hw}/`))
        );
      const tsMs =
        Date.parse(summary?.lastModifiedTime || summary?.lastUserInputTime || summary?.createdTime || '') || 0;
      candidates.push({
        id: rawId.toLowerCase(),
        wsMatched,
        tsMs,
      });
    }
    candidates.sort((a, b) => Number(b.wsMatched) - Number(a.wsMatched) || b.tsMs - a.tsMs);
    return {
      hubId: ep.hubId || '',
      hubSource: ep.source || '',
      candidates,
    };
  } catch {
    return { hubId: '', hubSource: '', candidates: [] };
  }
}

export function resetLsClientCacheForTest() {
  inFlightDiscoveries.clear();
  probedHubsCache = [];
  lastIdentityKey = null;
  lastEmptyEmailReprobeMs = 0;
  runtimeEndpoint = emptyEndpoint('', 0);
  quotaCache = emptyQuotaCache();
}
