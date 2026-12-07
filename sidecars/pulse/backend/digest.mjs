/**
 * Compact "digest" of Pulse reports (target: < ~250 tokens of text).
 * Goal: let an agent (or a human) read ONE short block instead of the full
 * session / quota / audit JSON payloads (which can be hundreds of KB).
 */
import { formatLocalMoney, normalizeLanguage } from './config.mjs';
import { formatCompactDuration, getDigestStrings, getForecastBudgetStrings } from './i18n-backend.mjs';

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function compact(n) {
  const v = num(n);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`;
  return String(Math.round(v));
}

function money(usd, { includeLocal = false, localCurrency = 'VND', fxRate = 25500 } = {}) {
  const v = num(usd);
  const usdTxt = `$${v.toFixed(v >= 1 ? 2 : 3)}`;
  if (!includeLocal) return usdTxt;
  const localTxt = formatLocalMoney(v, localCurrency, fxRate, { compact: localCurrency === 'VND' });
  return `${usdTxt} (~${localTxt})`;
}

function pickTightestPool(quota) {
  const pools = Array.isArray(quota?.pools) ? quota.pools : [];
  let best = null;
  for (const p of pools) {
    const pct = num(p?.tightest_remaining_pct, 100);
    if (!best || pct < best.pct) {
      const b = p?.bucket_5h && num(p.bucket_5h.remaining_pct, 100) <= num(p?.bucket_weekly?.remaining_pct, 100)
        ? p.bucket_5h
        : p?.bucket_weekly || p?.bucket_5h;
      best = {
        pool_key: String(p?.pool_key || ''),
        pool: String(p?.pool_label || p?.pool_key || ''),
        pct,
        reset_min: b?.reset_in_sec ? Math.round(num(b.reset_in_sec) / 60) : 0,
        forecast: p?.forecast || null,
      };
    }
  }
  return best;
}

function pickPrimaryBudget(budget) {
  if (!budget) return null;
  const candidates = [];
  if (budget.daily?.enabled) candidates.push({ period: 'daily', ...budget.daily });
  if (budget.monthly?.enabled) candidates.push({ period: 'monthly', ...budget.monthly });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.used_pct - a.used_pct);
  return candidates[0];
}

export function buildDigestFromReports({
  session,
  quota,
  audit,
  language,
  currency,
  localCurrency,
  fxRate,
  maxActions = 3,
} = {}) {
  const lang = normalizeLanguage(language);
  const showLocal = currency
    ? (currency === 'BOTH' || currency === 'LOCAL' || currency === 'VND')
    : lang === 'vi';
  const effLocalCode = currency === 'VND' ? 'VND' : (localCurrency || (lang === 'vi' ? 'VND' : 'EUR'));
  const L = getDigestStrings(lang);
  const F = getForecastBudgetStrings(lang);
  const hasSession = session && !session.error && session.totals;
  const tot = hasSession ? session.totals : {};
  const rate = fxRate || (effLocalCode === 'VND' ? (session?.usd_to_vnd || quota?.budget?.usd_to_vnd || 25500) : undefined);
  const ctx = num(tot.current_context);
  const ctxLimit = num(tot.ctx_crit) || num(tot.model_max_context);
  const ctxPct = ctxLimit > 0 ? Math.min(999, Math.round((ctx / ctxLimit) * 100)) : null;
  const optimum = hasSession ? session.optimum || {} : {};
  const tight = pickTightestPool(quota);
  const primaryBudget = pickPrimaryBudget(quota?.budget);
  const alerts = Array.isArray(quota?.alerts) ? quota.alerts : [];

  const actions = [];
  if (hasSession && (optimum.state === 'new' || (ctxPct !== null && ctxPct >= 85))) {
    actions.push({
      code: 'handoff',
      text: L.handoffAction,
    });
  }
  if (tight && tight.pct <= 15) {
    actions.push({
      code: 'quota_low',
      text: L.quotaLowAction(tight.pool, tight.pct, tight.reset_min),
    });
  }
  for (const h of hasSession ? session.efficiency_stats?.advisor_hints || [] : []) {
    if (h.severity === 'warn' && !actions.some((a) => a.code === h.code)) {
      actions.push({ code: h.code, text: String(h.text || '') });
    }
  }

  for (const al of alerts) {
    if (!al?.code) continue;
    if (al.kind === 'quota' && tight && tight.pct <= 15 && al.pool_key === tight.pool_key) {
      continue;
    }
    if (!actions.some((a) => a.code === al.code)) {
      const tip = al.switch_hint ? ` ${al.switch_hint}` : '';
      actions.push({
        code: al.code,
        severity: al.severity || 'warn',
        text: `${al.message}${tip}`,
      });
    }
  }

  const staticTok = audit?.live_static_tokens ?? audit?.disk_estimated_tokens ?? null;
  if (staticTok !== null && num(staticTok) >= 25_000 && actions.length < maxActions) {
    actions.push({
      code: 'static_overhead',
      text: L.staticAction(compact(staticTok)),
    });
  }

  const quotaOut = tight
    ? {
        pool: tight.pool,
        pct: tight.pct,
        reset_min: tight.reset_min,
        ...(tight.forecast?.burn_rate_pct_per_hour > 0
          ? {
              burn_pct_h: tight.forecast.burn_rate_pct_per_hour,
              eta_sec: tight.forecast.eta_exhaust_sec,
              at_risk: Boolean(tight.forecast.will_exhaust_before_reset),
            }
          : {}),
      }
    : null;

  const budgetOut = primaryBudget
    ? {
        period: primaryBudget.period,
        spent_usd: primaryBudget.spent_usd,
        budget_usd: primaryBudget.budget_usd,
        used_pct: primaryBudget.used_pct,
        status: primaryBudget.status,
      }
    : null;

  const digest = {
    account: quota?.account?.email_masked || null,
    tier: quota?.account?.tier_name || null,
    hub: quota?.active_hub_id || null,
    session: hasSession
      ? {
          id: String(session.session_id || '').slice(0, 8),
          title: String(session.title || '').slice(0, 60),
          cost_usd: Number(num(tot.total_cost).toFixed(4)),
          context: ctx,
          ctx_limit: ctxLimit || null,
          ctx_pct: ctxPct,
          cache_hit_pct: num(tot.cache_hit_pct),
          score: optimum.score ?? null,
          state: optimum.state || null,
        }
      : null,
    quota: quotaOut,
    budget: budgetOut,
    alerts: alerts.slice(0, 3).map((a) => ({ code: a.code, severity: a.severity, message: a.message })),
    static_tokens: staticTok,
    actions: actions.slice(0, maxActions),
  };

  const lines = [];
  lines.push(`Pulse · ${digest.account || L.offline}${digest.tier ? ` · ${digest.tier}` : ''}`);
  if (digest.session) {
    const s = digest.session;
    lines.push(`${L.sessionWord} ${s.id} "${s.title}": ${money(s.cost_usd, { includeLocal: showLocal, localCurrency: effLocalCode, fxRate: rate })} · ctx ${compact(s.context)}${s.ctx_pct !== null ? `/${compact(s.ctx_limit)} (${s.ctx_pct}%)` : ''} · cache ${s.cache_hit_pct}% · ${L.scoreWord} ${s.score ?? '-'}`);
  } else {
    lines.push(L.noSession);
  }
  if (digest.quota) {
    const burnPart =
      digest.quota.burn_pct_h > 0 && digest.quota.eta_sec
        ? ` · ~${digest.quota.burn_pct_h}%/h (ETA ${formatCompactDuration(lang, digest.quota.eta_sec)})`
        : '';
    lines.push(`Quota ${digest.quota.pool}: ${digest.quota.pct}%${L.resetSuffix(digest.quota.reset_min)}${burnPart}`);
  }
  if (digest.budget) {
    const b = digest.budget;
    const pLabel = b.period === 'monthly' ? F.periodMonthly : F.periodDaily;
    const warnMark = b.status === 'exceeded' || b.status === 'warn' ? '⚠ ' : '';
    lines.push(`${warnMark}${F.budgetDigestLine({
      periodLabel: pLabel,
      spent: `$${b.spent_usd.toFixed(2)}`,
      budget: `$${b.budget_usd.toFixed(2)}`,
      pct: Math.round(b.used_pct),
    })}`);
  }
  if (digest.static_tokens !== null) {
    lines.push(`${L.staticLabel}: ~${compact(digest.static_tokens)} tok/${L.stepWord}`);
  }
  for (const a of digest.actions) {
    const prefix = a.severity === 'critical' || a.severity === 'warn' ? '⚠' : '→';
    lines.push(`${prefix} ${a.text}`);
  }
  if (digest.actions.length === 0) lines.push(L.noAction);

  return { ...digest, text: lines.join('\n') };
}

/** Top-N most expensive steps, trimmed to the minimum fields an agent needs. */
export function buildTopSteps(session, limit = 5) {
  const steps = Array.isArray(session?.steps) ? session.steps : [];
  return steps
    .filter((s) => s?.has_usage)
    .slice()
    .sort((a, b) => num(b.cost) - num(a.cost))
    .slice(0, Math.max(1, Math.min(20, Math.floor(num(limit, 5)))))
    .map((s) => ({
      step: s.step_index,
      cost_usd: Number(num(s.cost).toFixed(4)),
      uncached_in: num(s.uncached_input_tokens),
      out: num(s.output_tokens),
      cache_pct: num(s.cache_hit_rate),
      tools: (s.tool_details || []).slice(0, 2).map((t) => t.name),
    }));
}
