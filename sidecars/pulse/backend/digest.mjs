/**
 * Compact "digest" of Pulse reports (target: < ~250 tokens of text).
 * Goal: let an agent (or a human) read ONE short block instead of the full
 * session / quota / audit JSON payloads (which can be hundreds of KB).
 */
import { normalizeLanguage } from './config.mjs';
import { getDigestStrings } from './i18n-backend.mjs';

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

function money(usd, rate) {
  const v = num(usd);
  return `$${v.toFixed(v >= 1 ? 2 : 3)} (~${Math.round(v * num(rate, 25500)).toLocaleString('vi-VN')}₫)`;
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
        pool: String(p?.pool_label || p?.pool_key || ''),
        pct,
        reset_min: b?.reset_in_sec ? Math.round(num(b.reset_in_sec) / 60) : 0,
      };
    }
  }
  return best;
}

export function buildDigestFromReports({ session, quota, audit, language = 'vi', maxActions = 3 } = {}) {
  const lang = normalizeLanguage(language, 'vi');
  const L = getDigestStrings(lang);
  const hasSession = session && !session.error && session.totals;
  const tot = hasSession ? session.totals : {};
  const rate = session?.usd_to_vnd || 25500;
  const ctx = num(tot.current_context);
  const ctxLimit = num(tot.ctx_crit) || num(tot.model_max_context);
  const ctxPct = ctxLimit > 0 ? Math.min(999, Math.round((ctx / ctxLimit) * 100)) : null;
  const optimum = hasSession ? session.optimum || {} : {};
  const tight = pickTightestPool(quota);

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
  const staticTok = audit?.live_static_tokens ?? audit?.disk_estimated_tokens ?? null;
  if (staticTok !== null && num(staticTok) >= 25_000 && actions.length < maxActions) {
    actions.push({
      code: 'static_overhead',
      text: L.staticAction(compact(staticTok)),
    });
  }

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
    quota: tight,
    static_tokens: staticTok,
    actions: actions.slice(0, maxActions),
  };

  const lines = [];
  lines.push(`Pulse · ${digest.account || L.offline}${digest.tier ? ` · ${digest.tier}` : ''}`);
  if (digest.session) {
    const s = digest.session;
    lines.push(`${L.sessionWord} ${s.id} "${s.title}": ${money(s.cost_usd, rate)} · ctx ${compact(s.context)}${s.ctx_pct !== null ? `/${compact(s.ctx_limit)} (${s.ctx_pct}%)` : ''} · cache ${s.cache_hit_pct}% · ${L.scoreWord} ${s.score ?? '-'}`);
  } else {
    lines.push(L.noSession);
  }
  if (digest.quota) {
    lines.push(`Quota ${digest.quota.pool}: ${digest.quota.pct}%${L.resetSuffix(digest.quota.reset_min)}`);
  }
  if (digest.static_tokens !== null) {
    lines.push(`${L.staticLabel}: ~${compact(digest.static_tokens)} tok/${L.stepWord}`);
  }
  for (const a of digest.actions) lines.push(`→ ${a.text}`);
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
