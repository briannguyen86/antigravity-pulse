import { createHash } from 'node:crypto';
import {
  DEFAULT_SETTINGS,
  getRuntimePaths,
  loadJson,
  normalizeLanguage,
  writeJsonAtomicSync,
} from './config.mjs';
import { formatCompactDuration, getForecastBudgetStrings } from './i18n-backend.mjs';
import { parseIsoMs } from './transcript-parser.mjs';

const SAMPLES_VERSION = 1;
const MAX_SAMPLES_PER_SERIES = 60;
const WINDOW_RETENTION_MS = {
  '5h': 6 * 3600 * 1000,
  weekly: 7 * 24 * 3600 * 1000,
};
const ANALYSIS_HORIZON_MS = {
  '5h': 2 * 3600 * 1000,
  weekly: 24 * 3600 * 1000,
};
const EMA_TAU_HOURS = {
  '5h': 0.5,
  weekly: 6,
};
const HEARTBEAT_SAMPLE_MS = 60_000;
const DISK_FLUSH_MIN_MS = 30_000;

let samplesCache = {
  file: '',
  loaded: false,
  lastDiskWriteMs: 0,
  store: { version: SAMPLES_VERSION, accounts: {} },
};

export function resetQuotaForecastCacheForTest() {
  samplesCache = {
    file: '',
    loaded: false,
    lastDiskWriteMs: 0,
    store: { version: SAMPLES_VERSION, accounts: {} },
  };
}

function deriveAccountKey(quotaReport) {
  const emailMasked = String(quotaReport?.account?.email_masked || '').trim();
  const tierName = String(quotaReport?.account?.tier_name || '').trim();
  const hubId = String(quotaReport?.active_hub_id || '').trim();
  const raw = emailMasked ? `acc:${emailMasked}|${tierName}` : `hub:${hubId}|${tierName}`;
  return createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 12);
}

function loadSamplesStore(samplesFile) {
  if (samplesCache.loaded && samplesCache.file === samplesFile) {
    return samplesCache.store;
  }
  const disk = loadJson(samplesFile, null);
  const valid =
    disk &&
    disk.version === SAMPLES_VERSION &&
    disk.accounts &&
    typeof disk.accounts === 'object' &&
    !Array.isArray(disk.accounts);
  samplesCache = {
    file: samplesFile,
    loaded: true,
    lastDiskWriteMs: 0,
    store: valid ? disk : { version: SAMPLES_VERSION, accounts: {} },
  };
  return samplesCache.store;
}

function formatBudgetUsd(usd) {
  const n = Number(usd || 0);
  if (n >= 100) return `$${n.toFixed(0)}`;
  if (n >= 10) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function recordQuotaSamples(quotaReport, options = {}) {
  const paths = options.paths || getRuntimePaths();
  const samplesFile = paths.quotaSamplesFile;
  const nowMs = Number(options.nowMs) || Date.now();
  const store = loadSamplesStore(samplesFile);
  const accountKey = deriveAccountKey(quotaReport);

  if (!store.accounts[accountKey] || typeof store.accounts[accountKey] !== 'object') {
    store.accounts[accountKey] = {};
  }
  const accSeries = store.accounts[accountKey];

  if (!quotaReport?.connected || !Array.isArray(quotaReport.pools) || quotaReport.pools.length === 0) {
    return { accountKey, seriesMap: accSeries };
  }

  let valueChanged = false;
  let heartbeatAdded = false;

  for (const pool of quotaReport.pools) {
    for (const [win, bucket] of [
      ['5h', pool?.bucket_5h],
      ['weekly', pool?.bucket_weekly],
    ]) {
      if (!bucket || !Number.isFinite(Number(bucket.remaining_pct))) continue;
      const seriesKey = `${pool.pool_key}:${win}`;
      const retentionMs = WINDOW_RETENTION_MS[win] || WINDOW_RETENTION_MS.weekly;
      const cutoff = nowMs - retentionMs;

      const prevList = Array.isArray(accSeries[seriesKey]) ? accSeries[seriesKey] : [];
      const list = prevList.filter(
        (s) => s && Number.isFinite(s.ts) && s.ts >= cutoff && s.ts <= nowMs + 60_000 && Number.isFinite(s.rem)
      );
      if (list.length !== prevList.length) heartbeatAdded = true;

      const rem = Number(bucket.remaining_pct);
      const resetMs = bucket.reset_time
        ? parseIsoMs(bucket.reset_time)
        : bucket.reset_in_sec > 0
          ? nowMs + Number(bucket.reset_in_sec) * 1000
          : 0;

      const last = list[list.length - 1];
      const deltaRem = last ? Math.abs(rem - last.rem) : Infinity;
      const deltaReset = last ? Math.abs(resetMs - (last.resetMs || 0)) : Infinity;
      const elapsed = last ? nowMs - last.ts : Infinity;

      if (!last || deltaRem >= 0.05 || deltaReset > 60_000 || elapsed >= HEARTBEAT_SAMPLE_MS) {
        if (last && nowMs - last.ts < 1000 && deltaRem < 0.05 && deltaReset <= 60_000) {
          // Skip sub-second duplicate sample
        } else {
          list.push({ ts: nowMs, rem, resetMs });
          if (deltaRem >= 0.05 || deltaReset > 60_000 || !last) valueChanged = true;
          else heartbeatAdded = true;
        }
      }

      if (list.length > MAX_SAMPLES_PER_SERIES) {
        list.splice(0, list.length - MAX_SAMPLES_PER_SERIES);
      }
      accSeries[seriesKey] = list;
    }
  }

  const shouldFlush =
    valueChanged || (heartbeatAdded && nowMs - samplesCache.lastDiskWriteMs >= DISK_FLUSH_MIN_MS);
  if (shouldFlush && samplesFile) {
    try {
      writeJsonAtomicSync(samplesFile, store);
      samplesCache.lastDiskWriteMs = nowMs;
    } catch {
      // ignore non-fatal sample persistence error
    }
  }

  return { accountKey, seriesMap: accSeries };
}

export function computeBucketForecast(samples, bucket, win = '5h', nowMs = Date.now()) {
  if (!bucket || !Number.isFinite(Number(bucket.remaining_pct))) return null;
  const remainingPct = Math.max(0, Math.min(100, Number(bucket.remaining_pct)));
  const resetInSec = Math.max(0, Number(bucket.reset_in_sec) || 0);
  const sorted = (Array.isArray(samples) ? samples : [])
    .filter((s) => s && Number.isFinite(s.ts) && Number.isFinite(s.rem) && s.ts <= nowMs + 60_000)
    .slice()
    .sort((a, b) => a.ts - b.ts);

  // Walk backward to stop at the most recent quota reset or refill boundary.
  let startIdx = sorted.length - 1;
  while (startIdx > 0) {
    const cur = sorted[startIdx];
    const prev = sorted[startIdx - 1];
    const resetChanged =
      cur.resetMs > 0 && prev.resetMs > 0 && Math.abs(cur.resetMs - prev.resetMs) > 60_000;
    const refilled = cur.rem > prev.rem + 2;
    if (resetChanged || refilled) break;
    startIdx -= 1;
  }

  const horizonMs = ANALYSIS_HORIZON_MS[win] || ANALYSIS_HORIZON_MS['5h'];
  const windowCutoff = nowMs - horizonMs;
  const activeSlice = sorted.slice(Math.max(0, startIdx)).filter((s) => s.ts >= windowCutoff);

  if (remainingPct <= 0) {
    return {
      window: win,
      status: 'exhausted',
      severity: 'critical',
      remaining_pct: 0,
      burn_rate_pct_per_hour: 0,
      eta_exhaust_sec: 0,
      reset_in_sec: resetInSec,
      will_exhaust_before_reset: true,
      margin_before_reset_sec: resetInSec,
      samples_count: activeSlice.length,
    };
  }

  let burnRate = 0;
  if (activeSlice.length >= 2) {
    const first = activeSlice[0];
    const last = activeSlice[activeSlice.length - 1];
    const spanSec = (last.ts - first.ts) / 1000;
    const totalDrop = first.rem - last.rem;
    if (spanSec >= 10 && totalDrop > 0) {
      let ema = totalDrop / (spanSec / 3600);
      const tauHours = EMA_TAU_HOURS[win] || 0.5;
      for (let i = 1; i < activeSlice.length; i += 1) {
        const prev = activeSlice[i - 1];
        const cur = activeSlice[i];
        const dtHours = (cur.ts - prev.ts) / 3_600_000;
        if (dtHours <= 0) continue;
        const segRate = Math.max(0, prev.rem - cur.rem) / dtHours;
        const alpha = 1 - Math.exp(-dtHours / tauHours);
        ema = alpha * segRate + (1 - alpha) * ema;
      }
      if (Number.isFinite(ema) && ema > 0.01) {
        burnRate = Number(ema.toFixed(2));
      }
    }
  }

  if (burnRate <= 0) {
    const sev = remainingPct <= 10 ? 'critical' : remainingPct <= 20 ? 'warn' : 'ok';
    return {
      window: win,
      status: 'idle',
      severity: sev,
      remaining_pct: remainingPct,
      burn_rate_pct_per_hour: 0,
      eta_exhaust_sec: null,
      reset_in_sec: resetInSec,
      will_exhaust_before_reset: false,
      margin_before_reset_sec: 0,
      samples_count: activeSlice.length,
    };
  }

  const etaExhaustSec = Math.max(1, Math.round((remainingPct / burnRate) * 3600));
  const willExhaustBeforeReset = resetInSec > 0 && etaExhaustSec < resetInSec;
  const marginBeforeResetSec = willExhaustBeforeReset ? Math.max(0, resetInSec - etaExhaustSec) : 0;

  let severity = 'ok';
  if (remainingPct <= 10 || (willExhaustBeforeReset && etaExhaustSec <= 3600)) {
    severity = 'critical';
  } else if (remainingPct <= 20 || willExhaustBeforeReset) {
    severity = 'warn';
  }

  return {
    window: win,
    status: willExhaustBeforeReset ? 'at_risk' : 'safe',
    severity,
    remaining_pct: remainingPct,
    burn_rate_pct_per_hour: burnRate,
    eta_exhaust_sec: etaExhaustSec,
    reset_in_sec: resetInSec,
    will_exhaust_before_reset: willExhaustBeforeReset,
    margin_before_reset_sec: marginBeforeResetSec,
    samples_count: activeSlice.length,
  };
}

export function buildModelSwitchHint(pool, allPools = [], language = 'vi') {
  const L = getForecastBudgetStrings(language);
  const key = String(pool?.pool_key || '');
  const currentRem = Number(pool?.tightest_remaining_pct ?? 100);
  const isExhausted = currentRem <= 0;
  const minAltPct = isExhausted ? 0.01 : 20;
  const alt = (allPools || [])
    .filter((p) => {
      if (!p || p.pool_key === key) return false;
      const rem = Number(p.tightest_remaining_pct ?? 0);
      return isExhausted ? rem > 0 : rem >= minAltPct && rem > currentRem;
    })
    .sort((a, b) => Number(b.tightest_remaining_pct ?? 0) - Number(a.tightest_remaining_pct ?? 0))[0];

  if (isExhausted && !alt) return '';

  let suggested = 'Gemini 4 Hydrogen';
  let savingsPct = 50;
  if (key === 'Claude & GPT') {
    const useExternalGemini = isExhausted || Boolean(alt && /gemini|carbon|argon/i.test(alt.pool_key));
    suggested = useExternalGemini
      ? alt?.pool_key === 'Carbon'
        ? 'Gemini 4 Carbon'
        : 'Gemini 4 Hydrogen'
      : 'Claude Sonnet 5.5';
    savingsPct = useExternalGemini ? 60 : 50;
  } else if (isExhausted && alt?.pool_key === 'Claude & GPT') {
    suggested = 'Claude Sonnet 5.5';
    savingsPct = 50;
  } else if (key === 'Carbon' || key === 'Argon') {
    suggested = 'Gemini 4 Hydrogen';
    savingsPct = 62;
  } else if (key === 'Gemini') {
    suggested = 'Gemini 4 Hydrogen';
    savingsPct = 50;
  }

  return L.switchModelHint({
    suggested,
    savingsPct,
    altPool: alt ? alt.pool_label || alt.pool_key : '',
    altPct: alt ? alt.tightest_remaining_pct : 0,
  });
}

function pickTighterForecast(f5h, fWeekly) {
  if (!f5h) return fWeekly || null;
  if (!fWeekly) return f5h;
  const sevRank = { critical: 3, warn: 2, ok: 1 };
  const r5 = sevRank[f5h.severity] || 0;
  const rw = sevRank[fWeekly.severity] || 0;
  if (r5 !== rw) return r5 > rw ? f5h : fWeekly;
  if (f5h.will_exhaust_before_reset !== fWeekly.will_exhaust_before_reset) {
    return f5h.will_exhaust_before_reset ? f5h : fWeekly;
  }
  const eta5 = f5h.eta_exhaust_sec ?? Infinity;
  const etaw = fWeekly.eta_exhaust_sec ?? Infinity;
  if (eta5 !== etaw) return eta5 < etaw ? f5h : fWeekly;
  return f5h;
}

export function computeBudgetStatus(historyEntries = {}, settings = {}, nowMs = Date.now()) {
  const dailyBudgetUsd = Math.max(0, Number(settings.dailyBudgetUsd) || 0);
  const monthlyBudgetUsd = Math.max(0, Number(settings.monthlyBudgetUsd) || 0);
  const warnPct = Math.min(99, Math.max(50, Math.round(Number(settings.budgetWarnPct) || DEFAULT_SETTINGS.budgetWarnPct)));
  const usdToVnd = Number(settings.usdToVnd) || DEFAULT_SETTINGS.usdToVnd;
  const proactiveAlerts = settings.proactiveAlerts !== false;

  const todayKey = toLocalDateKey(nowMs);
  const monthKey = todayKey.slice(0, 7);
  const monthPrefix = `${monthKey}-`;

  let dailySpent = 0;
  let monthlySpent = 0;

  for (const entry of Object.values(historyEntries || {})) {
    const daily = entry?.daily;
    if (!daily || typeof daily !== 'object') continue;
    for (const [dayKey, bucket] of Object.entries(daily)) {
      const cost = Math.max(0, Number(bucket?.cost_usd) || 0);
      if (cost <= 0) continue;
      if (dayKey === todayKey) dailySpent += cost;
      if (dayKey.startsWith(monthPrefix)) monthlySpent += cost;
    }
  }

  const nowDate = new Date(nowMs);
  const hoursElapsed = nowDate.getHours() + nowDate.getMinutes() / 60;
  const daysInMonth = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 0).getDate();
  const dayProgress = Math.max(0, nowDate.getDate() - 1 + hoursElapsed / 24);

  const buildPeriod = (budgetUsd, spentUsd, projectedUsd) => {
    if (budgetUsd <= 0) {
      return {
        enabled: false,
        budget_usd: 0,
        spent_usd: Number(spentUsd.toFixed(4)),
        remaining_usd: 0,
        used_pct: 0,
        projected_usd: null,
        status: 'disabled',
      };
    }
    const usedPct = Number(((spentUsd / budgetUsd) * 100).toFixed(1));
    const remainingUsd = Math.max(0, budgetUsd - spentUsd);
    let status = 'ok';
    if (usedPct >= 100) status = 'exceeded';
    else if (usedPct >= warnPct) status = 'warn';
    return {
      enabled: true,
      budget_usd: budgetUsd,
      spent_usd: Number(spentUsd.toFixed(4)),
      remaining_usd: Number(remainingUsd.toFixed(4)),
      used_pct: usedPct,
      projected_usd: projectedUsd !== null ? Number(projectedUsd.toFixed(4)) : null,
      status,
    };
  };

  const dailyProjected = hoursElapsed >= 2 && dailySpent > 0 ? dailySpent * (24 / hoursElapsed) : null;
  const monthlyProjected = dayProgress >= 2 && monthlySpent > 0 ? monthlySpent * (daysInMonth / dayProgress) : null;

  const daily = buildPeriod(dailyBudgetUsd, dailySpent, dailyProjected);
  const monthly = buildPeriod(monthlyBudgetUsd, monthlySpent, monthlyProjected);

  let overallStatus = 'disabled';
  const statuses = [daily.status, monthly.status].filter((s) => s !== 'disabled');
  if (statuses.includes('exceeded')) overallStatus = 'exceeded';
  else if (statuses.includes('warn')) overallStatus = 'warn';
  else if (statuses.length > 0) overallStatus = 'ok';

  return {
    usd_to_vnd: usdToVnd,
    warn_pct: warnPct,
    proactive_alerts: proactiveAlerts,
    today_key: todayKey,
    month_key: monthKey,
    daily,
    monthly,
    overall_status: overallStatus,
  };
}

export function buildProactiveAlerts({ pools = [], budget = null, language = 'vi' } = {}) {
  const lang = normalizeLanguage(language, 'vi');
  const L = getForecastBudgetStrings(lang);
  const alerts = [];

  if (budget) {
    for (const [period, periodKey, periodLabel] of [
      ['daily', budget.today_key, L.periodDaily],
      ['monthly', budget.month_key, L.periodMonthly],
    ]) {
      const b = budget[period];
      if (!b || !b.enabled) continue;
      if (b.status === 'exceeded' || b.status === 'warn') {
        const isCrit = b.status === 'exceeded';
        const args = {
          periodLabel,
          spent: formatBudgetUsd(b.spent_usd),
          budget: formatBudgetUsd(b.budget_usd),
          pct: Math.round(b.used_pct),
        };
        alerts.push({
          alert_key: `budget:${period}:${b.status}:${periodKey}`,
          kind: 'budget',
          period,
          severity: isCrit ? 'critical' : 'warn',
          code: isCrit ? `budget_${period}_exceeded` : `budget_${period}_warn`,
          message: isCrit ? L.budgetExceeded(args) : L.budgetWarn(args),
          switch_hint: '',
          eta_sec: null,
        });
      }
    }
  }

  for (const pool of pools) {
    const fc = pool?.forecast;
    if (!fc) continue;
    const poolName = String(pool.pool_label || pool.pool_key || '');
    const winLabel = fc.window === 'weekly' ? L.windowWeekly : L.window5h;

    if (fc.status === 'exhausted') {
      alerts.push({
        alert_key: `quota:${pool.pool_key}:${fc.window}:exhausted`,
        kind: 'quota',
        pool_key: pool.pool_key,
        pool_label: poolName,
        window: fc.window,
        severity: 'critical',
        code: 'quota_exhausted',
        message: L.quotaExhausted({
          pool: poolName,
          win: winLabel,
          reset: fc.reset_in_sec > 0 ? formatCompactDuration(lang, fc.reset_in_sec) : '',
        }),
        switch_hint: fc.switch_hint || '',
        eta_sec: 0,
      });
    } else if (fc.will_exhaust_before_reset && fc.eta_exhaust_sec !== null) {
      const sev = fc.severity === 'critical' ? 'critical' : 'warn';
      alerts.push({
        alert_key: `quota:${pool.pool_key}:${fc.window}:${sev}`,
        kind: 'quota',
        pool_key: pool.pool_key,
        pool_label: poolName,
        window: fc.window,
        severity: sev,
        code: sev === 'critical' ? 'quota_burn_critical' : 'quota_burn_warn',
        message: L.quotaBurnAlert({
          pool: poolName,
          win: winLabel,
          eta: formatCompactDuration(lang, fc.eta_exhaust_sec),
          ahead: formatCompactDuration(lang, fc.margin_before_reset_sec),
          rate: fc.burn_rate_pct_per_hour,
        }),
        switch_hint: fc.switch_hint || '',
        eta_sec: fc.eta_exhaust_sec,
      });
    }
  }

  const sevOrder = { critical: 2, warn: 1 };
  alerts.sort((a, b) => {
    const ds = (sevOrder[b.severity] || 0) - (sevOrder[a.severity] || 0);
    if (ds !== 0) return ds;
    if (a.kind !== b.kind) return a.kind === 'budget' ? -1 : 1;
    return (a.eta_sec ?? Infinity) - (b.eta_sec ?? Infinity);
  });

  return alerts;
}

export function enrichQuotaReportWithForecastAndBudget(quotaReport, options = {}) {
  const paths = options.paths || getRuntimePaths();
  const settings = options.settings || {};
  const language = normalizeLanguage(options.language || settings.language, 'vi');
  const nowMs = Number(options.nowMs) || Date.now();
  const historyEntries = options.historyEntries || {};

  const { seriesMap } = recordQuotaSamples(quotaReport, { paths, nowMs });
  const pools = Array.isArray(quotaReport?.pools) ? quotaReport.pools : [];

  const enrichedPools = pools.map((p) => {
    const f5h = computeBucketForecast(seriesMap[`${p.pool_key}:5h`], p.bucket_5h, '5h', nowMs);
    const fWeekly = computeBucketForecast(seriesMap[`${p.pool_key}:weekly`], p.bucket_weekly, 'weekly', nowMs);
    const primary = pickTighterForecast(f5h, fWeekly);
    const switchHint =
      primary && (primary.severity === 'warn' || primary.severity === 'critical')
        ? buildModelSwitchHint(p, pools, language)
        : '';
    return {
      ...p,
      forecast_5h: f5h,
      forecast_weekly: fWeekly,
      forecast: primary ? { ...primary, switch_hint: switchHint } : null,
    };
  });

  let tightestForecast = null;
  for (const p of enrichedPools) {
    if (!p.forecast) continue;
    tightestForecast = pickTighterForecast(tightestForecast, p.forecast);
  }

  const budget = computeBudgetStatus(historyEntries, settings, nowMs);
  const alerts = buildProactiveAlerts({ pools: enrichedPools, budget, language });

  return {
    ...quotaReport,
    pools: enrichedPools,
    forecast: {
      tightest: tightestForecast,
      at_risk_pools: enrichedPools.filter((p) => p.forecast?.will_exhaust_before_reset).length,
    },
    budget,
    alerts,
  };
}
