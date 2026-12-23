import { computeTokenCost, resolveModelMeta } from './pricing.mjs';
import {
  findTranscriptPath,
  parseTimestampNs,
  parseTranscriptFile,
  readAnnotationTitle,
} from './transcript-parser.mjs';
import { getRuntimePaths, normalizeLanguage } from './config.mjs';
import {
  formatEfficiencyHint,
  getCostTrendStrings,
  getOptimumStrings,
} from './i18n-backend.mjs';

export const DEFAULT_CTX_WARN = 150_000;
export const DEFAULT_CTX_CRIT = 200_000;
const MIN_SPEED_DURATION_SEC = 0.5;
const MIN_MEAN_OUTPUT_TOKENS = 50;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function fmtCompactNum(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function fmtCompactUsd(v) {
  const num = Number(v || 0);
  if (num >= 1) return `$${num.toFixed(2)}`;
  if (num >= 0.01) return `$${num.toFixed(3)}`;
  return `$${num.toFixed(4)}`;
}

function parseProtoDurationSec(val) {
  if (typeof val !== 'string') return null;
  const m = val.trim().match(/^(\d+(?:\.\d+)?)s$/);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function computeRpcDurationSec(createdAtIso, finishedAtIso) {
  const startNs = parseTimestampNs(createdAtIso);
  const endNs = parseTimestampNs(finishedAtIso);
  if (startNs === null || endNs === null || startNs <= 0n || endNs < startNs) return null;
  return Number(endNs - startNs) / 1e9;
}

/**
 * Extract live RPC telemetry per stepIndex (tok/s, TTFT, thinking/response split, context limit/breakdown).
 */
export function indexRpcTrajectory(rpcTrajectory) {
  const byStep = new Map();
  if (!rpcTrajectory || typeof rpcTrajectory !== 'object') {
    return { byStep, latestContext: null, status: '' };
  }
  const traj = rpcTrajectory.trajectory || rpcTrajectory;
  const rawSteps = Array.isArray(traj?.steps) ? traj.steps : [];
  const genMetaList = Array.isArray(traj?.generatorMetadata) ? traj.generatorMetadata : [];

  const gmByStep = new Map();
  let latestContext = null;

  for (const gm of genMetaList) {
    if (!gm || typeof gm !== 'object') continue;
    for (const idx of gm.stepIndices || []) {
      const n = Number(idx);
      if (Number.isFinite(n)) gmByStep.set(n, gm);
    }
    const cwm = gm?.chatModel?.chatStartMetadata?.contextWindowMetadata;
    if (cwm && (cwm.maxContextTokens || cwm.estimatedTokensUsed)) {
      latestContext = {
        estimatedTokensUsed: Number(cwm.estimatedTokensUsed || 0),
        maxContextTokens: Number(cwm.maxContextTokens || 0),
        groups: Array.isArray(cwm?.tokenBreakdown?.groups) ? cwm.tokenBreakdown.groups : [],
      };
    }
  }

  rawSteps.forEach((s, arrIdx) => {
    const meta = s?.metadata || {};
    const stepIndex = meta?.sourceTrajectoryStepInfo?.stepIndex ?? arrIdx;
    const inlineChat = Array.isArray(meta.generatorMetadata)
      ? meta.generatorMetadata.find((g) => g?.chatModel)
      : null;
    const gm = inlineChat || gmByStep.get(Number(stepIndex));
    const chat = gm?.chatModel || null;
    const usage = meta.modelUsage || meta.retryInfos?.[0]?.usage || chat?.usage || null;
    const planner = s?.plannerResponse || {};

    const cwm = chat?.chatStartMetadata?.contextWindowMetadata;
    if (cwm && (cwm.maxContextTokens || cwm.estimatedTokensUsed)) {
      latestContext = {
        estimatedTokensUsed: Number(cwm.estimatedTokensUsed || 0),
        maxContextTokens: Number(cwm.maxContextTokens || 0),
        groups: Array.isArray(cwm?.tokenBreakdown?.groups) ? cwm.tokenBreakdown.groups : [],
      };
    }

    const totalDurationSec = computeRpcDurationSec(
      meta.createdAt,
      meta.finishedGeneratingAt || meta.completedAt
    );
    const ttftSec = parseProtoDurationSec(chat?.timeToFirstToken);
    const streamDurationSec = parseProtoDurationSec(chat?.streamingDuration);
    const outTok = Number(usage?.outputTokens ?? 0);
    const thinkingTok = Number(planner.thinkingTokens ?? usage?.thinkingOutputTokens ?? 0) || 0;
    const responseTok = usage?.responseOutputTokens !== undefined
      ? Number(usage.responseOutputTokens) || 0
      : Math.max(0, outTok - thinkingTok);

    const statusUpper = String(s?.status || '').toUpperCase();
    const isDone = !statusUpper || statusUpper === 'CORTEX_STEP_STATUS_DONE' || statusUpper === 'DONE';
    const tokPerSec = isDone && totalDurationSec !== null && totalDurationSec >= MIN_SPEED_DURATION_SEC && outTok > 0
      ? outTok / totalDurationSec
      : null;

    byStep.set(Number(stepIndex), {
      rawModelKey: String(usage?.model || chat?.model || meta.generatorModel || '').trim(),
      responseModel: String(chat?.responseModel || usage?.responseModel || '').trim(),
      modelDisplayName: String(chat?.modelDisplayName || '').trim(),
      apiProvider: String(usage?.apiProvider || '').trim(),
      thinkingTokens: thinkingTok,
      responseTokens: responseTok,
      totalDurationSec,
      ttftSec,
      streamDurationSec,
      tokPerSec,
      maxContextTokens: Number(cwm?.maxContextTokens || 0),
      estimatedTokensUsed: Number(cwm?.estimatedTokensUsed || 0),
    });
  });

  return {
    byStep,
    latestContext,
    status: String(rpcTrajectory.status || ''),
  };
}

function classifyContextGroupCategory(group) {
  const key = String(group?.type || group?.name || '').toUpperCase();
  if (key.includes('CHAT_MESSAGES') || key === 'CHAT MESSAGES') return 'dynamic';
  return 'static';
}

export function buildContextBreakdown(latestContext) {
  const groups = Array.isArray(latestContext?.groups) ? latestContext.groups : [];
  if (groups.length === 0) return null;

  let totalTokens = 0;
  let staticTokens = 0;
  let dynamicTokens = 0;

  const normalized = groups
    .map((g) => {
      const tokens = Math.max(0, Number(g?.numTokens ?? g?.totalTokens ?? 0) || 0);
      const category = classifyContextGroupCategory(g);
      totalTokens += tokens;
      if (category === 'static') staticTokens += tokens;
      else dynamicTokens += tokens;
      const topChildren = Array.isArray(g?.children)
        ? g.children
            .map((ch) => ({
              name: String(ch?.name || ch?.type || '').trim(),
              tokens: Math.max(0, Number(ch?.numTokens ?? ch?.totalTokens ?? 0) || 0),
            }))
            .filter((ch) => ch.name && ch.tokens > 0)
            .sort((a, b) => b.tokens - a.tokens)
            .slice(0, 4)
        : [];
      return {
        type: String(g?.type || ''),
        name: String(g?.name || g?.type || 'Other'),
        tokens,
        category,
        top_children: topChildren,
      };
    })
    .filter((g) => g.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const denom = totalTokens || Number(latestContext?.estimatedTokensUsed || 0) || 1;
  return {
    estimated_total_tokens: Number(latestContext?.estimatedTokensUsed || totalTokens),
    max_context_tokens: Number(latestContext?.maxContextTokens || 0),
    static_overhead_tokens: staticTokens,
    dynamic_chat_tokens: dynamicTokens,
    static_pct: Number(((staticTokens / denom) * 100).toFixed(1)),
    dynamic_pct: Number(((dynamicTokens / denom) * 100).toFixed(1)),
    groups: normalized.map((g) => ({
      ...g,
      pct: Number(((g.tokens / denom) * 100).toFixed(1)),
    })),
  };
}

export function buildBloatCulprits(tokenSteps) {
  if (!Array.isArray(tokenSteps) || tokenSteps.length === 0) return [];
  const candidates = tokenSteps
    .map((s) => {
      const isCacheReset = s.input_tokens > 30_000 && s.cache_hit_rate < 40;
      const score = Math.max(s.delta_context || 0, 0) + (isCacheReset ? s.uncached_input_tokens * 0.5 : 0);
      return {
        step_index: s.step_index,
        turn_index: s.turn_index,
        delta_context: s.delta_context,
        uncached_input_tokens: s.uncached_input_tokens,
        input_tokens: s.input_tokens,
        cache_hit_rate: s.cache_hit_rate,
        cost: s.cost,
        input_cost: s.input_cost,
        is_cache_reset: isCacheReset,
        tools: (s.tool_details || []).map((t) => (t.summary ? `${t.name}(${t.summary})` : t.name)).slice(0, 4),
        _rank: score + s.uncached_input_tokens * 0.25,
      };
    })
    .filter((c) => c.delta_context >= 3000 || c.is_cache_reset || c.uncached_input_tokens >= 8000)
    .sort((a, b) => b._rank - a._rank)
    .slice(0, 5)
    .map(({ _rank, ...rest }) => rest);

  return candidates;
}

export function buildEfficiencyStats({ tokenSteps, totals, contextBreakdown, optimum, language = 'vi' }) {
  const lang = normalizeLanguage(language, 'vi');
  let thinkingCostUsd = 0;
  let cacheMissSteps = 0;
  let cacheMissInputCostUsd = 0;

  for (const s of tokenSteps || []) {
    if (s.output_tokens > 0 && s.thinking_tokens > 0) {
      thinkingCostUsd += s.output_cost * (s.thinking_tokens / s.output_tokens);
    }
    if (s.input_tokens > 30_000 && s.cache_hit_rate < 40) {
      cacheMissSteps += 1;
      cacheMissInputCostUsd += s.input_cost || 0;
    }
  }

  const totalOut = Number(totals?.output_tokens || 0);
  const totalThink = Number(totals?.thinking_tokens || 0);
  const totalCost = Number(totals?.total_cost || 0);
  const outCost = Number(totals?.output_cost || 0);
  const thinkingSharePct = totalOut > 0 ? Number(((totalThink / totalOut) * 100).toFixed(1)) : 0;
  const outputCostSharePct = totalCost > 0 ? Number(((outCost / totalCost) * 100).toFixed(1)) : 0;
  const staticTokens = Number(contextBreakdown?.static_overhead_tokens || 0);
  const currCtx = Number(totals?.current_context || 0);

  const hints = [];
  if (currCtx >= 150_000 || optimum?.state === 'near' || optimum?.state === 'new') {
    hints.push({
      severity: optimum?.state === 'new' ? 'warn' : 'info',
      code: 'handoff',
      text: formatEfficiencyHint(lang, 'handoff', { currCtx: fmtCompactNum(currCtx) }),
    });
  }
  if (cacheMissSteps > 0) {
    hints.push({
      severity: 'warn',
      code: 'cache_reset',
      text: formatEfficiencyHint(lang, 'cache_reset', {
        cacheMissSteps,
        cost: fmtCompactUsd(cacheMissInputCostUsd),
      }),
    });
  }
  if (thinkingSharePct >= 50 && thinkingCostUsd >= 0.03) {
    hints.push({
      severity: 'info',
      code: 'thinking',
      text: formatEfficiencyHint(lang, 'thinking', {
        thinkingSharePct,
        cost: fmtCompactUsd(thinkingCostUsd),
      }),
    });
  }
  if (outputCostSharePct >= 45 && totalCost >= 0.05) {
    hints.push({
      severity: 'info',
      code: 'token_saver',
      text: formatEfficiencyHint(lang, 'token_saver', { outputCostSharePct }),
    });
  }
  if (staticTokens >= 25_000) {
    hints.push({
      severity: 'info',
      code: 'static_overhead',
      text: formatEfficiencyHint(lang, 'static_overhead', { staticTokens: fmtCompactNum(staticTokens) }),
    });
  }

  return {
    thinking_tokens: totalThink,
    response_tokens: Number(totals?.response_tokens || 0),
    thinking_share_pct: thinkingSharePct,
    thinking_cost_usd: thinkingCostUsd,
    output_cost_share_pct: outputCostSharePct,
    cache_miss_steps: cacheMissSteps,
    cache_miss_input_cost_usd: cacheMissInputCostUsd,
    advisor_hints: hints,
  };
}

export function analyzeOptimum(tokenSteps, peakCtx, overallCachePct, userTurns, opts = {}) {
  const lang = normalizeLanguage(opts.language, 'vi');
  const L = getOptimumStrings(lang);
  const ctxCrit = Number(opts.ctxCrit) > 0 ? Number(opts.ctxCrit) : DEFAULT_CTX_CRIT;
  const ctxWarn = Math.round(ctxCrit * 0.75);
  const n = tokenSteps.length;
  const costs = tokenSteps.length ? tokenSteps.map((s) => s.cost) : [0];

  let currentCtx = peakCtx;
  if (n >= 2) {
    currentCtx = Math.max(tokenSteps[n - 1].input_tokens, tokenSteps[n - 2].input_tokens);
  } else if (n === 1) {
    currentCtx = tokenSteps[0].input_tokens;
  }

  const w = n ? Math.max(3, Math.round(n / 4)) : 1;
  const totalCost = costs.reduce((acc, c) => acc + c, 0);
  const meanCost = n > 0 ? totalCost / n : 0;
  const recentCosts = costs.slice(-w);
  const marginal = recentCosts.reduce((acc, c) => acc + c, 0) / Math.max(1, recentCosts.length);
  const ctxPct = ctxCrit > 0 ? (currentCtx || peakCtx || 0) / ctxCrit : 0;

  if (n < 4 || (n < 6 && currentCtx < 50_000)) {
    const reason = L.earlyReason({
      n,
      turnsText: L.turnsSuffix(userTurns),
      ctx: fmtCompactNum(currentCtx),
    });
    return {
      state: 'wait',
      label: L.earlyLabel,
      score: 100,
      current_context: currentCtx,
      ctx_pct: Number((ctxPct * 100).toFixed(1)),
      ctx_crit: ctxCrit,
      marginal_cost: marginal,
      mean_cost: meanCost,
      recent_cache_pct: Number(overallCachePct.toFixed(1)),
      delta_uncached: 0,
      reason,
    };
  }

  const wSer = Math.min(n, Math.max(3, Math.round(n / 4)));
  const startIdx = Math.max(n > 1 ? 1 : 0, n - wSer);
  const recent = tokenSteps.slice(startIdx);
  const sumIn = recent.reduce((acc, s) => acc + s.input_tokens, 0);
  const sumCached = recent.reduce((acc, s) => acc + s.cached_tokens, 0);
  const sumUncached = recent.reduce((acc, s) => acc + s.uncached_input_tokens, 0);

  const rCache = sumIn > 0 ? clamp(sumCached / sumIn, 0, 1) : clamp(overallCachePct / 100, 0, 1);
  const deltaU = sumUncached / Math.max(1, recent.length);
  const recentCachePct = rCache * 100;

  const u = clamp((currentCtx - 20_000) / Math.max(1, ctxCrit - 20_000), 0, 1.2);
  const pCtx = clamp(u ** 1.7, 0, 1);
  const pMiss = clamp((0.92 - rCache) / 0.52, 0, 1);
  const pCreep = clamp((deltaU - 4_000) / 36_000, 0, 1);
  const sCtx = currentCtx <= 25_000 ? 0 : clamp(currentCtx / 50_000, 0.2, 1);
  const pEcon = sCtx * (0.55 * pMiss + 0.45 * pCreep);
  const pDepth = clamp((n - 30) / 120, 0, 1);

  const ratio = meanCost > 0 ? marginal / meanCost : 1;
  const pCost = sCtx * clamp((ratio - 1.3) / 1.2, 0, 1);

  let resetStep = 0;
  let pReset = 0;
  const tail3 = tokenSteps.slice(-3).reverse();
  for (let age = 0; age < tail3.length; age += 1) {
    const s = tail3[age];
    if (s.input_tokens > 30_000 && s.cached_tokens < 0.2 * s.input_tokens) {
      pReset = [1.0, 0.7, 0.4][age];
      resetStep = s.step_index || 0;
      break;
    }
  }
  pReset *= sCtx;

  const wTotal = 0.38 * pCtx + 0.22 * pEcon + 0.15 * pCost + 0.12 * pReset + 0.13 * pDepth;
  const pTotal = Math.max(wTotal, pCtx ** 1.15);
  const score = Math.max(0, Math.round(100 * (1 - clamp(pTotal, 0, 1))));

  let state = 'new';
  let label = L.stateNew;
  if (score >= 55) {
    state = 'ok';
    label = L.stateOk;
  } else if (score >= 25) {
    state = 'near';
    label = L.stateNear;
  }

  const reasons = [];
  const ctxPctRound = Math.round(ctxPct * 100);
  if (currentCtx >= ctxCrit) {
    reasons.push(L.ctxExceeded({ ctx: fmtCompactNum(currentCtx), ceil: fmtCompactNum(ctxCrit) }));
  } else if (currentCtx >= ctxWarn) {
    reasons.push(L.ctxApproaching({ ctx: fmtCompactNum(currentCtx), pct: ctxPctRound, ceil: fmtCompactNum(ctxCrit) }));
  } else {
    reasons.push(L.ctxNormal({ ctx: fmtCompactNum(currentCtx), pct: ctxPctRound, ceil: fmtCompactNum(ctxCrit) }));
  }

  const cacheRounded = recentCachePct.toFixed(0);
  if (deltaU >= 25_000 || (currentCtx > 40_000 && recentCachePct < 65)) {
    reasons.push(L.cacheLow({ pct: cacheRounded, delta: fmtCompactNum(deltaU) }));
  } else if (recentCachePct >= 90 && deltaU <= 6_000) {
    reasons.push(L.cacheStrong({ pct: cacheRounded, delta: fmtCompactNum(deltaU) }));
  } else {
    reasons.push(L.cacheNormal({ pct: cacheRounded, delta: fmtCompactNum(deltaU) }));
  }

  if (pReset > 0) {
    reasons.push(L.cacheDropped({ step: resetStep }));
  }
  reasons.push(L.marginal({
    marginal: fmtCompactUsd(marginal),
    mean: fmtCompactUsd(meanCost),
    ratio: ratio.toFixed(1),
  }));

  return {
    state,
    label,
    score,
    current_context: currentCtx,
    ctx_pct: Number((ctxPct * 100).toFixed(1)),
    ctx_crit: ctxCrit,
    marginal_cost: marginal,
    mean_cost: meanCost,
    recent_cache_pct: Number(recentCachePct.toFixed(1)),
    delta_uncached: Math.round(deltaU),
    reason: `${reasons.join('; ')}.`,
  };
}

export function analyzeCostTrend(tokenSteps, language = 'vi') {
  const lang = normalizeLanguage(language, 'vi');
  const L = getCostTrendStrings(lang);
  const costs = tokenSteps.map((s) => Number(s.cost || 0));
  const n = costs.length;
  if (n === 0) {
    return {
      min_cost: 0,
      max_cost: 0,
      range_cost: 0,
      mean_cost: 0,
      std_cost: 0,
      cv_pct: 0,
      volatility_label: L.noData,
      slope_per_step: 0,
      slope_per_10: 0,
      first_half_avg: 0,
      second_half_avg: 0,
      half_change_pct: 0,
      trend_state: 'flat',
      trend_label: L.notEnoughSteps,
      summary: L.noMeteredSteps,
    };
  }

  const minC = Math.min(...costs);
  const maxC = Math.max(...costs);
  const meanC = costs.reduce((a, b) => a + b, 0) / n;
  const variance = costs.reduce((a, c) => a + (c - meanC) ** 2, 0) / n;
  const stdC = Math.sqrt(variance);
  const cvPct = meanC > 1e-12 ? Number(((stdC / meanC) * 100).toFixed(1)) : 0;

  let volLabel = L.volHigh;
  if (n < 3) volLabel = L.volFew;
  else if (cvPct < 35) volLabel = L.volStable;
  else if (cvPct < 75) volLabel = L.volModerate;

  let slope = 0;
  if (n >= 2) {
    const xMean = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i += 1) {
      num += (i - xMean) * (costs[i] - meanC);
      den += (i - xMean) ** 2;
    }
    slope = den > 0 ? num / den : 0;
  }

  const mid = Math.max(1, Math.floor(n / 2));
  const firstSlice = costs.slice(0, mid);
  const secondSlice = costs.slice(mid).length ? costs.slice(mid) : costs;
  const firstAvg = firstSlice.reduce((a, b) => a + b, 0) / firstSlice.length;
  const secondAvg = secondSlice.reduce((a, b) => a + b, 0) / secondSlice.length;
  const halfChangePct = firstAvg > 1e-12
    ? Number((((secondAvg - firstAvg) / firstAvg) * 100).toFixed(1))
    : 0;

  let trendState = 'flat';
  let trendLabel = L.trendFlat;
  if (n < 4) {
    trendLabel = L.trendFew;
  } else if (halfChangePct >= 25 && slope > 0) {
    trendState = 'up_fast';
    trendLabel = L.trendUpFast;
  } else if (halfChangePct >= 10 && slope > 0) {
    trendState = 'up';
    trendLabel = L.trendUp;
  } else if (halfChangePct <= -15 && slope < 0) {
    trendState = 'down';
    trendLabel = L.trendDown;
  }

  const sign = slope >= 0 ? '+' : '-';
  const pctSign = halfChangePct >= 0 ? '+' : '';
  const summary = L.summary({
    pctSign,
    halfChangePct: halfChangePct.toFixed(0),
    sign,
    slope: fmtCompactUsd(Math.abs(slope)),
    volLabel: L.formatVol(volLabel),
    min: fmtCompactUsd(minC),
    max: fmtCompactUsd(maxC),
  });

  return {
    min_cost: minC,
    max_cost: maxC,
    range_cost: maxC - minC,
    mean_cost: meanC,
    std_cost: stdC,
    cv_pct: cvPct,
    volatility_label: volLabel,
    slope_per_step: slope,
    slope_per_10: slope * 10,
    first_half_avg: firstAvg,
    second_half_avg: secondAvg,
    half_change_pct: halfChangePct,
    trend_state: trendState,
    trend_label: trendLabel,
    summary,
  };
}

export function buildSessionReport(conversationId, options = {}) {
  const paths = options.paths || getRuntimePaths();
  const settings = options.settings || {};
  const lang = normalizeLanguage(settings.language, 'vi');
  const usdToVnd = Number(settings.usdToVnd) || 25500;
  const ctxCritMode = ['auto', '200k', 'model'].includes(settings.ctxCritMode) ? settings.ctxCritMode : 'auto';

  const found = findTranscriptPath(conversationId, paths);
  if (!found) {
    return { error: 'no-transcript', session_id: conversationId };
  }

  const parsed = parseTranscriptFile(found.path, conversationId, `${found.mtimeMs}:${found.size}`);
  if (!parsed) {
    return { error: 'no-transcript', session_id: conversationId };
  }

  const annotationTitle = readAnnotationTitle(conversationId, paths);
  const rpcIndex = indexRpcTrajectory(options.rpcTrajectory || null);
  const dynamicModelMap = options.dynamicModelMap || null;

  let totalUncachedIn = 0;
  let totalCachedIn = 0;
  let totalOut = 0;
  let totalThinking = 0;
  let totalResponse = 0;
  let peakCtx = 0;
  let totalInputCost = 0;
  let totalCacheCost = 0;
  let totalOutputCost = 0;
  let totalCost = 0;
  let totalSaved = 0;
  let cumCost = 0;
  let maxModelContextLimit = 0;

  const modelsMap = new Map();
  const turnsMap = new Map(parsed.turns.map((t) => [t.turn_index, { ...t }]));
  const modelSteps = [];
  const tokenSteps = [];

  const speedSamples = [];
  const ttftSamples = [];
  let latestStepSpeed = null;
  let latestStepTtft = null;

  for (const st of parsed.steps) {
    const rpc = rpcIndex.byStep.get(st.step_index) || null;
    const rawKey = st.raw_model || rpc?.rawModelKey || st.model_hint;
    const modelMeta = resolveModelMeta(rawKey, dynamicModelMap, {
      responseModel: rpc?.responseModel,
      modelDisplayName: rpc?.modelDisplayName,
      apiProvider: rpc?.apiProvider,
    });
    const modelName = modelMeta.modelId !== 'unknown' ? modelMeta.modelId : modelMeta.label;
    const modelDisplay = modelMeta.label;

    const thinkingTok = rpc?.thinkingTokens || st.thinking_tokens || 0;
    const responseTok = rpc ? rpc.responseTokens : st.response_tokens;
    const ttftSec = rpc?.ttftSec ?? null;
    const totalDurationSec = rpc?.totalDurationSec ?? (st.duration_ms > 0 ? st.duration_ms / 1000 : null);
    const tokPerSec = rpc?.tokPerSec ?? null;

    if (rpc?.maxContextTokens > 0) {
      maxModelContextLimit = Math.max(maxModelContextLimit, rpc.maxContextTokens);
    }

    const cb = st.has_usage
      ? computeTokenCost(
          modelName,
          st.uncached_input_tokens,
          st.cached_tokens,
          st.output_tokens,
          st.created_at_ms,
          settings?.customPricing
        )
      : { inputCost: 0, cacheCost: 0, outputCost: 0, totalCost: 0, cacheSaved: 0, costSource: 'none', rates: { input: 0, cache: 0, output: 0 } };

    cumCost += cb.totalCost;

    if (st.has_usage) {
      totalUncachedIn += st.uncached_input_tokens;
      totalCachedIn += st.cached_tokens;
      totalOut += st.output_tokens;
      totalThinking += thinkingTok;
      totalResponse += responseTok;
      if (st.input_tokens > peakCtx) peakCtx = st.input_tokens;

      totalInputCost += cb.inputCost;
      totalCacheCost += cb.cacheCost;
      totalOutputCost += cb.outputCost;
      totalCost += cb.totalCost;
      totalSaved += cb.cacheSaved;

      if (tokPerSec !== null) {
        latestStepSpeed = tokPerSec;
        if (!st.is_compaction && st.output_tokens >= MIN_MEAN_OUTPUT_TOKENS) {
          speedSamples.push(tokPerSec);
        }
      }
      if (ttftSec !== null) {
        latestStepTtft = ttftSec;
        if (!st.is_compaction) {
          ttftSamples.push(ttftSec);
        }
      }
    }

    if (st.is_model_step) {
      if (!modelsMap.has(modelName)) {
        modelsMap.set(modelName, {
          model: modelName,
          label: modelDisplay,
          family: modelMeta.family,
          steps: 0,
          input_tokens: 0,
          uncached_input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          cost: 0,
          input_cost: 0,
          cache_cost: 0,
          output_cost: 0,
          cache_saved: 0,
          cost_source: cb.costSource || 'none',
          input_rate: cb.rates?.input ?? null,
          cache_rate: cb.rates?.cache ?? null,
          output_rate: cb.rates?.output ?? null,
          unmetered_steps: 0,
          speed_sum: 0,
          speed_count: 0,
          ttft_sum: 0,
          ttft_count: 0,
        });
      }
      const m = modelsMap.get(modelName);
      m.steps += 1;
      if (st.has_usage) {
        m.input_tokens += st.input_tokens;
        m.uncached_input_tokens += st.uncached_input_tokens;
        m.cached_tokens += st.cached_tokens;
        m.output_tokens += st.output_tokens;
        m.cost += cb.totalCost;
        m.input_cost += cb.inputCost;
        m.cache_cost += cb.cacheCost;
        m.output_cost += cb.outputCost;
        m.cache_saved += cb.cacheSaved;
        if (cb.costSource && cb.costSource !== 'none') {
          m.cost_source = cb.costSource;
          m.input_rate = cb.rates?.input ?? m.input_rate;
          m.cache_rate = cb.rates?.cache ?? m.cache_rate;
          m.output_rate = cb.rates?.output ?? m.output_rate;
        }
        if (tokPerSec !== null && !st.is_compaction && st.output_tokens >= MIN_MEAN_OUTPUT_TOKENS) {
          m.speed_sum += tokPerSec;
          m.speed_count += 1;
        }
        if (ttftSec !== null && !st.is_compaction) {
          m.ttft_sum += ttftSec;
          m.ttft_count += 1;
        }
      } else {
        m.unmetered_steps += 1;
      }

      if (turnsMap.has(st.turn_index)) {
        const t = turnsMap.get(st.turn_index);
        t.step_count += 1;
        t.tool_calls += st.tool_details.length;
        if (st.has_usage) {
          t.input_tokens += st.input_tokens;
          t.cached_tokens += st.cached_tokens;
          t.output_tokens += st.output_tokens;
          t.cost += cb.totalCost;
        }
      }
    }

    const enrichedStep = {
      step_index: st.step_index,
      turn_index: st.turn_index,
      timestamp: st.timestamp,
      type: st.type,
      status: st.status,
      is_compaction: st.is_compaction,
      model: modelName,
      model_label: modelDisplay,
      has_usage: st.has_usage,
      input_tokens: st.input_tokens,
      uncached_input_tokens: st.uncached_input_tokens,
      cached_tokens: st.cached_tokens,
      output_tokens: st.output_tokens,
      thinking_tokens: thinkingTok,
      response_tokens: responseTok,
      total_tokens: st.total_tokens,
      delta_context: st.delta_context,
      cache_hit_rate: st.cache_hit_rate,
      duration_ms: st.duration_ms,
      duration_sec: totalDurationSec !== null ? Number(totalDurationSec.toFixed(2)) : null,
      ttft_sec: ttftSec !== null ? Number(ttftSec.toFixed(2)) : null,
      tok_per_sec: tokPerSec !== null ? Number(tokPerSec.toFixed(1)) : null,
      cost: cb.totalCost,
      input_cost: cb.inputCost,
      cache_cost: cb.cacheCost,
      output_cost: cb.outputCost,
      cache_saved: cb.cacheSaved,
      cost_source: cb.costSource,
      input_rate: cb.rates?.input ?? null,
      cache_rate: cb.rates?.cache ?? null,
      output_rate: cb.rates?.output ?? null,
      cum_cost: cumCost,
      tool_details: st.tool_details,
      preview: st.preview,
      error: st.error,
    };

    if (st.has_usage) tokenSteps.push(enrichedStep);
    if (st.is_model_step) modelSteps.push(enrichedStep);
  }

  const totalInAll = totalUncachedIn + totalCachedIn;
  const totalAll = totalInAll + totalOut;
  const cacheHitPct = totalInAll > 0 ? Number(((totalCachedIn / totalInAll) * 100).toFixed(1)) : 0;

  const modelsList = Array.from(modelsMap.values())
    .map((m) => ({
      model: m.model,
      label: m.label,
      family: m.family,
      steps: m.steps,
      input_tokens: m.input_tokens,
      uncached_input_tokens: m.uncached_input_tokens,
      cached_tokens: m.cached_tokens,
      output_tokens: m.output_tokens,
      cost: m.cost,
      input_cost: m.input_cost,
      cache_cost: m.cache_cost,
      output_cost: m.output_cost,
      cache_saved: m.cache_saved,
      cost_source: m.cost_source,
      input_rate: m.input_rate,
      cache_rate: m.cache_rate,
      output_rate: m.output_rate,
      unmetered_steps: m.unmetered_steps,
      avg_tok_per_sec: m.speed_count > 0 ? Number((m.speed_sum / m.speed_count).toFixed(1)) : null,
      avg_ttft_sec: m.ttft_count > 0 ? Number((m.ttft_sum / m.ttft_count).toFixed(2)) : null,
    }))
    .sort((a, b) => b.cost - a.cost || b.steps - a.steps);

  const primaryModel = modelsList[0]?.model || parsed.last_model || 'unknown';
  const primaryModelLabel = modelsList[0]?.label || primaryModel;
  const effectiveMaxCtx = maxModelContextLimit || rpcIndex.latestContext?.maxContextTokens || 0;
  let effectiveCtxCrit = DEFAULT_CTX_CRIT;
  if (ctxCritMode === 'model' && effectiveMaxCtx > 0) {
    effectiveCtxCrit = Math.round(effectiveMaxCtx * 0.8);
  } else if (ctxCritMode === 'auto' && effectiveMaxCtx > 256_000) {
    effectiveCtxCrit = Math.min(500_000, Math.round(effectiveMaxCtx * 0.75));
  }

  const optimum = analyzeOptimum(
    tokenSteps,
    peakCtx,
    cacheHitPct,
    parsed.user_turn_count,
    { language: lang, ctxCrit: effectiveCtxCrit }
  );
  const costTrend = analyzeCostTrend(tokenSteps, lang);

  const avgTokPerSec = speedSamples.length > 0
    ? Number((speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length).toFixed(1))
    : null;
  const maxTokPerSec = speedSamples.length > 0
    ? Number(Math.max(...speedSamples).toFixed(1))
    : null;
  const avgTtftSec = ttftSamples.length > 0
    ? Number((ttftSamples.reduce((a, b) => a + b, 0) / ttftSamples.length).toFixed(2))
    : null;

  const contextBreakdown = buildContextBreakdown(rpcIndex.latestContext);
  const bloatCulprits = buildBloatCulprits(tokenSteps);
  const totalsObj = {
    input_tokens: totalInAll,
    uncached_input_tokens: totalUncachedIn,
    cached_tokens: totalCachedIn,
    output_tokens: totalOut,
    thinking_tokens: totalThinking,
    response_tokens: totalResponse,
    total_tokens: totalAll,
    cache_hit_pct: cacheHitPct,
    peak_context: peakCtx,
    current_context: optimum.current_context,
    ctx_crit: effectiveCtxCrit,
    model_max_context: effectiveMaxCtx || null,
    estimated_context_tokens: rpcIndex.latestContext?.estimatedTokensUsed || optimum.current_context,
    total_cost: totalCost,
    input_cost: totalInputCost,
    cache_cost: totalCacheCost,
    output_cost: totalOutputCost,
    cache_saved: totalSaved,
    cost_per_turn: parsed.user_turn_count > 0 ? totalCost / parsed.user_turn_count : totalCost,
  };
  const efficiencyStats = buildEfficiencyStats({
    tokenSteps,
    totals: totalsObj,
    contextBreakdown,
    optimum,
    language: lang,
  });

  return {
    session_id: conversationId,
    title: annotationTitle || parsed.prompt_title || `Session ${conversationId.slice(0, 8)}`,
    last_prompt: parsed.last_prompt,
    source_client: found.source,
    primary_model: primaryModel,
    primary_model_label: primaryModelLabel,
    last_model: modelsList[modelsList.length - 1]?.model || primaryModel,
    first_timestamp: parsed.first_timestamp,
    last_timestamp: parsed.last_timestamp,
    last_step_timestamp: parsed.last_token_timestamp,
    duration_seconds: parsed.first_timestamp && parsed.last_timestamp
      ? Math.max(0, parsed.last_timestamp - parsed.first_timestamp)
      : 0,
    user_turn_count: parsed.user_turn_count,
    token_step_count: tokenSteps.length,
    model_step_count: modelSteps.length,
    total_step_count: parsed.steps.length,
    tool_call_count: parsed.tool_call_count,
    error_count: parsed.error_count,
    usd_to_vnd: usdToVnd,
    totals: totalsObj,
    context_breakdown: contextBreakdown,
    bloat_culprits: bloatCulprits,
    efficiency_stats: efficiencyStats,
    speed_stats: {
      has_live_timing: speedSamples.length > 0 || ttftSamples.length > 0 || latestStepSpeed !== null,
      latest_tok_per_sec: latestStepSpeed !== null ? Number(latestStepSpeed.toFixed(1)) : null,
      avg_tok_per_sec: avgTokPerSec,
      max_tok_per_sec: maxTokPerSec,
      latest_ttft_sec: latestStepTtft !== null ? Number(latestStepTtft.toFixed(2)) : null,
      avg_ttft_sec: avgTtftSec,
      speed_sample_count: speedSamples.length,
      ttft_sample_count: ttftSamples.length,
    },
    optimum,
    cost_trend: costTrend,
    models: modelsList,
    tools: parsed.tools,
    turns: Array.from(turnsMap.values()),
    steps: modelSteps,
    updated_at: new Date().toISOString(),
  };
}
