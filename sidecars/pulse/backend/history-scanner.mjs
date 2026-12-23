import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { UUID_RE, getRuntimePaths, loadJson, loadSettings, writeJsonAtomicSync } from './config.mjs';
import { computeTokenCost, getPricingCatalogFingerprint, resolveModelMeta } from './pricing.mjs';
import {
  classifyBrainSource,
  parseTranscriptFile,
  readAnnotationTitle,
  resolveTranscriptInLogsDir,
} from './transcript-parser.mjs';

const INDEX_VERSION = 1;
const MAX_RETURN_RECENT = 40;
const MAX_RETURN_TOP = 15;

let memoryIndex = null; // { version, entries: Record<string, SessionIndexEntry> }
let lastAggregatedCache = {
  stamp: '',
  results: new Map(),
};

function toLocalDateKey(tsSec) {
  if (!tsSec || tsSec <= 0) return '';
  const d = new Date(tsSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function summarizeTranscriptEntry(sessionId, transcriptInfo, paths, dynamicModelMap, customPricing = null) {
  const stamp = `${transcriptInfo.mtimeMs}:${transcriptInfo.size}`;
  const parsed = parseTranscriptFile(transcriptInfo.path, sessionId, stamp);
  if (!parsed) return null;

  const annTitle = readAnnotationTitle(sessionId, paths);
  const models = {};
  const daily = {};

  let uncachedIn = 0;
  let cachedIn = 0;
  let outTok = 0;
  let costUsd = 0;
  let savedUsd = 0;
  let peakCtx = 0;
  let modelCalls = 0;

  for (const st of parsed.steps) {
    if (!st.has_usage && !st.is_model_step) continue;
    const meta = resolveModelMeta(st.raw_model || st.model_hint, dynamicModelMap);
    const modelId = meta.modelId !== 'unknown' ? meta.modelId : meta.label;
    const modelLabel = meta.label;

    if (!models[modelId]) {
      models[modelId] = {
        model: modelId,
        label: modelLabel,
        family: meta.family,
        calls: 0,
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        cost_usd: 0,
      };
    }
    models[modelId].calls += 1;

    if (!st.has_usage) continue;
    modelCalls += 1;
    const cb = computeTokenCost(
      modelId,
      st.uncached_input_tokens,
      st.cached_tokens,
      st.output_tokens,
      st.created_at_ms,
      customPricing
    );

    uncachedIn += st.uncached_input_tokens;
    cachedIn += st.cached_tokens;
    outTok += st.output_tokens;
    costUsd += cb.totalCost;
    savedUsd += cb.cacheSaved;
    if (st.input_tokens > peakCtx) peakCtx = st.input_tokens;

    models[modelId].input_tokens += st.input_tokens;
    models[modelId].cached_tokens += st.cached_tokens;
    models[modelId].output_tokens += st.output_tokens;
    models[modelId].cost_usd += cb.totalCost;

    const dayKey = toLocalDateKey(st.timestamp || parsed.last_timestamp || Math.floor(transcriptInfo.mtimeMs / 1000));
    if (dayKey) {
      if (!daily[dayKey]) {
        daily[dayKey] = {
          date: dayKey,
          calls: 0,
          uncached_input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          cost_usd: 0,
          saved_usd: 0,
        };
      }
      daily[dayKey].calls += 1;
      daily[dayKey].uncached_input_tokens += st.uncached_input_tokens;
      daily[dayKey].cached_tokens += st.cached_tokens;
      daily[dayKey].output_tokens += st.output_tokens;
      daily[dayKey].cost_usd += cb.totalCost;
      daily[dayKey].saved_usd += cb.cacheSaved;
    }
  }

  const rankedModels = Object.values(models).sort((a, b) => b.cost_usd - a.cost_usd || b.calls - a.calls);
  const primary = rankedModels[0] || null;
  const fallbackTs = Math.floor(transcriptInfo.mtimeMs / 1000);

  return {
    session_id: sessionId,
    stamp,
    source: transcriptInfo.source,
    title: annTitle || parsed.prompt_title || `Session ${sessionId.slice(0, 8)}`,
    first_timestamp: parsed.first_timestamp || fallbackTs,
    last_timestamp: parsed.last_timestamp || fallbackTs,
    user_turn_count: parsed.user_turn_count,
    model_calls: modelCalls,
    error_count: parsed.error_count,
    primary_model: primary?.model || parsed.last_model || 'unknown',
    primary_model_label: primary?.label || primary?.model || parsed.last_model || 'unknown',
    uncached_input_tokens: uncachedIn,
    cached_tokens: cachedIn,
    input_tokens: uncachedIn + cachedIn,
    output_tokens: outTok,
    total_tokens: uncachedIn + cachedIn + outTok,
    peak_context: peakCtx,
    cost_usd: costUsd,
    cache_saved_usd: savedUsd,
    models,
    daily,
  };
}

function discoverAllTranscripts(paths) {
  const byId = new Map();
  for (const brainDir of paths.brainDirs) {
    if (!brainDir || !existsSync(brainDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(brainDir);
    } catch {
      continue;
    }
    const source = classifyBrainSource(brainDir);
    for (const dirName of entries) {
      if (!UUID_RE.test(dirName)) continue;
      const id = dirName.toLowerCase();
      const logsDir = join(brainDir, dirName, '.system_generated', 'logs');
      const found = resolveTranscriptInLogsDir(logsDir, source);
      if (!found) continue;
      const prev = byId.get(id);
      if (!prev || found.mtimeMs > prev.mtimeMs) {
        byId.set(id, found);
      }
    }
  }
  return byId;
}

export async function syncHistoryIndex(options = {}) {
  const paths = options.paths || getRuntimePaths();
  const dynamicModelMap = options.dynamicModelMap || null;
  const customPricing = options.customPricing !== undefined
    ? options.customPricing
    : loadSettings(paths).customPricing;
  const pricingFp = getPricingCatalogFingerprint('', customPricing);

  if (!memoryIndex || memoryIndex.dataDir !== paths.dataDir) {
    const disk = loadJson(paths.historyIndexFile, null);
    if (disk && disk.version === INDEX_VERSION && disk.entries && typeof disk.entries === 'object') {
      memoryIndex = {
        version: INDEX_VERSION,
        dataDir: paths.dataDir,
        pricing_fingerprint: String(disk.pricing_fingerprint || ''),
        entries: disk.entries,
      };
    } else {
      memoryIndex = {
        version: INDEX_VERSION,
        dataDir: paths.dataDir,
        pricing_fingerprint: '',
        entries: {},
      };
    }
  }

  const discovered = discoverAllTranscripts(paths);
  let dirty = memoryIndex.pricing_fingerprint !== pricingFp;
  let scannedCount = 0;

  // Prune deleted sessions
  for (const existingId of Object.keys(memoryIndex.entries)) {
    if (!discovered.has(existingId)) {
      delete memoryIndex.entries[existingId];
      dirty = true;
    }
  }

  const entriesArr = Array.from(discovered.entries());
  for (let i = 0; i < entriesArr.length; i += 1) {
    const [sessionId, info] = entriesArr[i];
    const stamp = `${info.mtimeMs}:${info.size}`;
    const prev = memoryIndex.entries[sessionId];
    const pricingStale = !prev || prev.pricing_fingerprint !== pricingFp;
    if (!prev || prev.stamp !== stamp || pricingStale) {
      const summary = summarizeTranscriptEntry(sessionId, info, paths, dynamicModelMap, customPricing);
      if (summary) {
        summary.pricing_fingerprint = pricingFp;
        memoryIndex.entries[sessionId] = summary;
        dirty = true;
        scannedCount += 1;
      }
      if (scannedCount > 0 && scannedCount % 25 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
  }

  memoryIndex.pricing_fingerprint = pricingFp;

  if (dirty) {
    try {
      writeJsonAtomicSync(paths.historyIndexFile, {
        version: INDEX_VERSION,
        pricing_fingerprint: pricingFp,
        updated_at: new Date().toISOString(),
        entries: memoryIndex.entries,
      });
    } catch {
      // ignore non-fatal cache write error
    }
    lastAggregatedCache.stamp = '';
    lastAggregatedCache.results.clear();
  }

  return {
    totalIndexed: Object.keys(memoryIndex.entries).length,
    newlyScanned: scannedCount,
    entries: memoryIndex.entries,
  };
}

function resolveRangeCutoffSec(rangeKey, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  if (rangeKey === 'today') {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return { startSec: Math.floor(d.getTime() / 1000), startDayKey: toLocalDateKey(nowSec) };
  }
  if (rangeKey === '7d') {
    const d = new Date(nowMs);
    d.setDate(d.getDate() - 6);
    d.setHours(0, 0, 0, 0);
    const startSec = Math.floor(d.getTime() / 1000);
    return { startSec, startDayKey: toLocalDateKey(startSec) };
  }
  if (rangeKey === '30d') {
    const d = new Date(nowMs);
    d.setDate(d.getDate() - 29);
    d.setHours(0, 0, 0, 0);
    const startSec = Math.floor(d.getTime() / 1000);
    return { startSec, startDayKey: toLocalDateKey(startSec) };
  }
  return { startSec: 0, startDayKey: '' };
}

export async function buildHistoryReport(options = {}) {
  const range = ['today', '7d', '30d', 'all'].includes(options.range) ? options.range : '7d';
  const usdToVnd = Number(options.usdToVnd) || 25500;
  const nowMs = Number(options.nowMs) || Date.now();
  const { entries, totalIndexed, newlyScanned } = await syncHistoryIndex(options);
  const { startSec, startDayKey } = resolveRangeCutoffSec(range, nowMs);

  const sessions = [];
  const dailyMap = new Map();
  const modelMap = new Map();

  let totalCalls = 0;
  let totalTurns = 0;
  let totalUncachedIn = 0;
  let totalCachedIn = 0;
  let totalOut = 0;
  let totalCostUsd = 0;
  let totalSavedUsd = 0;

  for (const s of Object.values(entries)) {
    if (!s) continue;
    const inRange = range === 'all' || (s.last_timestamp >= startSec);
    if (!inRange) continue;

    // For multi-day sessions when filtering today/7d/30d, filter daily buckets accurately when available
    let sessUncached = 0;
    let sessCached = 0;
    let sessOut = 0;
    let sessCost = 0;
    let sessSaved = 0;
    let sessCalls = 0;

    const dailyEntries = Object.values(s.daily || {});
    if (dailyEntries.length > 0 && range !== 'all') {
      for (const db of dailyEntries) {
        if (db.date < startDayKey) continue;
        sessCalls += db.calls;
        sessUncached += db.uncached_input_tokens;
        sessCached += db.cached_tokens;
        sessOut += db.output_tokens;
        sessCost += db.cost_usd;
        sessSaved += db.saved_usd;

        if (!dailyMap.has(db.date)) {
          dailyMap.set(db.date, {
            date: db.date,
            sessions: 0,
            calls: 0,
            uncached_input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            cost_usd: 0,
            saved_usd: 0,
          });
        }
        const agg = dailyMap.get(db.date);
        agg.sessions += 1;
        agg.calls += db.calls;
        agg.uncached_input_tokens += db.uncached_input_tokens;
        agg.cached_tokens += db.cached_tokens;
        agg.output_tokens += db.output_tokens;
        agg.total_tokens += db.uncached_input_tokens + db.cached_tokens + db.output_tokens;
        agg.cost_usd += db.cost_usd;
        agg.saved_usd += db.saved_usd;
      }
      if (sessCalls === 0 && s.last_timestamp < startSec) continue;
    } else {
      sessCalls = s.model_calls;
      sessUncached = s.uncached_input_tokens;
      sessCached = s.cached_tokens;
      sessOut = s.output_tokens;
      sessCost = s.cost_usd;
      sessSaved = s.cache_saved_usd;

      for (const db of dailyEntries) {
        if (!dailyMap.has(db.date)) {
          dailyMap.set(db.date, {
            date: db.date,
            sessions: 0,
            calls: 0,
            uncached_input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            cost_usd: 0,
            saved_usd: 0,
          });
        }
        const agg = dailyMap.get(db.date);
        agg.sessions += 1;
        agg.calls += db.calls;
        agg.uncached_input_tokens += db.uncached_input_tokens;
        agg.cached_tokens += db.cached_tokens;
        agg.output_tokens += db.output_tokens;
        agg.total_tokens += db.uncached_input_tokens + db.cached_tokens + db.output_tokens;
        agg.cost_usd += db.cost_usd;
        agg.saved_usd += db.saved_usd;
      }
    }

    if (range !== 'all' && sessCalls === 0 && s.model_calls > 0) {
      continue;
    }

    totalCalls += sessCalls;
    totalTurns += s.user_turn_count;
    totalUncachedIn += sessUncached;
    totalCachedIn += sessCached;
    totalOut += sessOut;
    totalCostUsd += sessCost;
    totalSavedUsd += sessSaved;

    // Model rankings accumulate proportionally when range === 'all' or session falls completely in range
    const ratio = range === 'all' || s.cost_usd <= 0 || sessCost >= s.cost_usd * 0.999
      ? 1
      : sessCost / s.cost_usd;

    for (const m of Object.values(s.models || {})) {
      if (!modelMap.has(m.model)) {
        modelMap.set(m.model, {
          model: m.model,
          label: m.label,
          family: m.family,
          sessions: 0,
          calls: 0,
          input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          cost_usd: 0,
        });
      }
      const aggM = modelMap.get(m.model);
      aggM.sessions += 1;
      aggM.calls += Math.round(m.calls * ratio);
      aggM.input_tokens += Math.round(m.input_tokens * ratio);
      aggM.cached_tokens += Math.round(m.cached_tokens * ratio);
      aggM.output_tokens += Math.round(m.output_tokens * ratio);
      aggM.cost_usd += m.cost_usd * ratio;
    }

    sessions.push({
      session_id: s.session_id,
      title: s.title,
      source: s.source,
      primary_model: s.primary_model,
      primary_model_label: s.primary_model_label,
      first_timestamp: s.first_timestamp,
      last_timestamp: s.last_timestamp,
      user_turn_count: s.user_turn_count,
      model_calls: sessCalls,
      input_tokens: sessUncached + sessCached,
      cached_tokens: sessCached,
      output_tokens: sessOut,
      total_tokens: sessUncached + sessCached + sessOut,
      cost_usd: sessCost,
      cache_saved_usd: sessSaved,
    });
  }

  const totalIn = totalUncachedIn + totalCachedIn;
  const cacheHitPct = totalIn > 0 ? Number(((totalCachedIn / totalIn) * 100).toFixed(1)) : 0;

  const dailySeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  const modelRankings = Array.from(modelMap.values())
    .map((m) => ({
      ...m,
      avg_cost_per_call: m.calls > 0 ? m.cost_usd / m.calls : 0,
      cache_hit_pct: m.input_tokens > 0 ? Number(((m.cached_tokens / m.input_tokens) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || b.calls - a.calls);
  const topSessions = [...sessions].sort((a, b) => b.cost_usd - a.cost_usd).slice(0, MAX_RETURN_TOP);
  const recentSessions = [...sessions].sort((a, b) => b.last_timestamp - a.last_timestamp).slice(0, MAX_RETURN_RECENT);

  return {
    range,
    usd_to_vnd: usdToVnd,
    scan_stats: {
      total_indexed: totalIndexed,
      newly_scanned: newlyScanned,
      matched_sessions: sessions.length,
    },
    totals: {
      sessions: sessions.length,
      turns: totalTurns,
      calls: totalCalls,
      uncached_input_tokens: totalUncachedIn,
      cached_tokens: totalCachedIn,
      input_tokens: totalIn,
      output_tokens: totalOut,
      total_tokens: totalIn + totalOut,
      cache_hit_pct: cacheHitPct,
      cost_usd: totalCostUsd,
      cache_saved_usd: totalSavedUsd,
    },
    daily_series: dailySeries,
    model_rankings: modelRankings,
    top_sessions: topSessions,
    recent_sessions: recentSessions,
    updated_at: new Date().toISOString(),
  };
}

export function resetHistoryCacheForTest() {
  memoryIndex = null;
  lastAggregatedCache = { stamp: '', results: new Map() };
}
