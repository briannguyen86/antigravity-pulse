import { maskEmail } from './config.mjs';
import { parseIsoMs } from './transcript-parser.mjs';

const THIRD_PARTY_RE = /\b(claude|anthropic|opus|sonnet|haiku|fable|gpt|openai|o1|o3|o4)\b/i;

export function normalizeQuotaFraction(rawObj, nowMs = Date.now()) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  let frac = null;
  if (rawObj.disabled === true) {
    frac = 0;
  } else if (
    rawObj.remainingFraction !== undefined &&
    rawObj.remainingFraction !== null &&
    Number.isFinite(Number(rawObj.remainingFraction))
  ) {
    frac = Math.max(0, Math.min(1, Number(rawObj.remainingFraction)));
  } else if (typeof rawObj.resetTime === 'string' && rawObj.resetTime.trim().length > 0) {
    // Proto3 omits 0.0 float values; only treat as exhausted (0%) when resetTime is in the future
    const resetMs = parseIsoMs(rawObj.resetTime);
    if (resetMs > nowMs) frac = 0;
  }
  if (frac === null) return null;
  const resetMs = rawObj.resetTime ? parseIsoMs(rawObj.resetTime) : 0;
  return {
    remaining_fraction: frac,
    remaining_pct: Number((frac * 100).toFixed(1)),
    used_pct: Number(((1 - frac) * 100).toFixed(1)),
    reset_time: rawObj.resetTime || null,
    reset_in_sec: resetMs > nowMs ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : 0,
    description: String(rawObj.description || ''),
  };
}

function classifyBucketWindow(bucket, nowMs = Date.now()) {
  const w = String(bucket?.window || '').trim().toLowerCase();
  const idAndName = `${bucket?.bucketId || ''} ${bucket?.displayName || ''}`.toLowerCase();
  if (w === '5h' || /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(`${w} ${idAndName}`)) {
    return '5h';
  }
  if (w === 'weekly' || w === '7d' || /week/.test(`${w} ${idAndName}`)) {
    return 'weekly';
  }
  const resetMs = parseIsoMs(bucket?.resetTime);
  if (resetMs > 0 && resetMs <= nowMs + 6 * 3600 * 1000) return '5h';
  return 'weekly';
}

function classifyPoolIdentity({ groupName = '', groupDesc = '', bucketId = '', bucketName = '' }) {
  const primary = `${bucketId} ${bucketName} ${groupName}`;
  if (/carbon/i.test(primary)) {
    return { pool_key: 'Carbon', pool_label: 'Gemini 4 Carbon' };
  }
  if (/argon/i.test(primary)) {
    return { pool_key: 'Argon', pool_label: 'Gemini 4 Argon' };
  }
  if (THIRD_PARTY_RE.test(primary) || (!/gemini/i.test(primary) && THIRD_PARTY_RE.test(groupDesc))) {
    return { pool_key: 'Claude & GPT', pool_label: 'Claude & GPT' };
  }
  if (/gemini/i.test(`${primary} ${groupDesc}`)) {
    return { pool_key: 'Gemini', pool_label: 'Gemini Models' };
  }
  const fallback = String(groupName || bucketId || 'Other').trim();
  return { pool_key: fallback, pool_label: fallback };
}

export function buildQuotaReport(liveState, nowMs = Date.now()) {
  const {
    quotaSummary,
    userStatus,
    fetchedAtMs,
    isStale,
    error,
    connected,
    activeHubId,
    availableAccounts,
  } = liveState || {};
  const poolBuilders = new Map();

  function ensurePool(ident) {
    if (!poolBuilders.has(ident.pool_key)) {
      poolBuilders.set(ident.pool_key, {
        pool_key: ident.pool_key,
        pool_label: ident.pool_label,
        bucket_5h: null,
        bucket_weekly: null,
        models: [],
        description: '',
      });
    }
    return poolBuilders.get(ident.pool_key);
  }

  const rawGroups = Array.isArray(quotaSummary?.groups) ? [...quotaSummary.groups] : [];
  if (Array.isArray(quotaSummary?.buckets) && quotaSummary.buckets.length > 0 && rawGroups.length === 0) {
    rawGroups.push({ displayName: '', description: '', buckets: quotaSummary.buckets });
  }

  for (const grp of rawGroups) {
    const buckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
    for (const b of buckets) {
      const norm = normalizeQuotaFraction(b, nowMs);
      if (!norm) continue;
      const ident = classifyPoolIdentity({
        groupName: grp?.displayName,
        groupDesc: grp?.description,
        bucketId: b?.bucketId,
        bucketName: b?.displayName,
      });
      const win = classifyBucketWindow(b, nowMs);
      const builder = ensurePool(ident);
      if (!builder.description && grp?.description) {
        builder.description = String(grp.description);
      }
      const entry = {
        ...norm,
        bucket_id: String(b?.bucketId || ''),
        display_name: String(b?.displayName || ''),
        window: win,
      };
      if (win === '5h' && !builder.bucket_5h) {
        builder.bucket_5h = entry;
      } else if (win === 'weekly' && !builder.bucket_weekly) {
        builder.bucket_weekly = entry;
      }
    }
  }

  for (const builder of poolBuilders.values()) {
    if (
      builder.bucket_5h &&
      builder.bucket_weekly &&
      builder.bucket_5h.remaining_pct <= 0 &&
      !builder.bucket_5h.reset_time &&
      builder.bucket_weekly.remaining_pct <= 0 &&
      builder.bucket_weekly.reset_time
    ) {
      builder.bucket_5h = {
        ...builder.bucket_5h,
        reset_time: builder.bucket_weekly.reset_time,
        reset_in_sec: builder.bucket_weekly.reset_in_sec,
      };
    }
  }

  function resolveEffectiveModelQuota(normQuota, matchedPool) {
    if (!normQuota) return null;
    if (!matchedPool) return normQuota;

    const candidates = [];
    const b5 = matchedPool.bucket_5h;
    const bw = matchedPool.bucket_weekly;

    if (b5) {
      const normResetMs = normQuota.reset_time ? parseIsoMs(normQuota.reset_time) : 0;
      const sameWindowAs5h =
        (normQuota.reset_time && b5.reset_time && normQuota.reset_time === b5.reset_time) ||
        (normResetMs > 0 && normResetMs <= nowMs);
      if (!sameWindowAs5h) candidates.push(normQuota);
      candidates.push(b5);
    } else {
      candidates.push(normQuota);
    }
    if (bw) candidates.push(bw);

    let tightest = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      const c = candidates[i];
      if (c.remaining_pct < tightest.remaining_pct) {
        tightest = c;
      } else if (
        c.remaining_pct === tightest.remaining_pct &&
        (c.reset_in_sec || 0) > (tightest.reset_in_sec || 0)
      ) {
        tightest = c;
      }
    }
    return tightest;
  }

  const clientConfigs =
    userStatus?.cascadeModelConfigData?.clientModelConfigs ||
    userStatus?.clientModelConfigs ||
    [];
  const modelQuotas = [];

  for (const cfg of Array.isArray(clientConfigs) ? clientConfigs : []) {
    const modelId = String(cfg?.modelId || '').trim();
    const label = String(cfg?.label || modelId).trim();
    const rawKey = String(cfg?.modelOrAlias?.model || '').trim();
    const normQuota = normalizeQuotaFraction(cfg?.quotaInfo, nowMs);
    const isDisabledModel = /-disabled$/i.test(modelId) || (!normQuota && Object.keys(cfg?.quotaInfo || {}).length === 0);

    const modelText = `${modelId} ${label}`;
    const ident =
      /carbon/i.test(modelText) && (poolBuilders.has('Carbon') || !poolBuilders.has('Gemini'))
        ? { pool_key: 'Carbon', pool_label: 'Gemini 4 Carbon' }
        : /argon/i.test(modelText) && (poolBuilders.has('Argon') || !poolBuilders.has('Gemini'))
          ? { pool_key: 'Argon', pool_label: 'Gemini 4 Argon' }
          : THIRD_PARTY_RE.test(modelText)
            ? { pool_key: 'Claude & GPT', pool_label: 'Claude & GPT' }
            : { pool_key: 'Gemini', pool_label: 'Gemini Models' };

    const matchedPool = poolBuilders.get(ident.pool_key) || null;
    if (!isDisabledModel && matchedPool) {
      if (label && !matchedPool.models.includes(label)) matchedPool.models.push(label);
    }

    const effectiveQuota = isDisabledModel ? null : resolveEffectiveModelQuota(normQuota, matchedPool);
    const exhausted = !isDisabledModel && Boolean(effectiveQuota) && effectiveQuota.remaining_pct <= 0;

    modelQuotas.push({
      label,
      model_id: modelId,
      raw_key: rawKey,
      pool_key: ident.pool_key,
      available: !isDisabledModel && Boolean(effectiveQuota) && effectiveQuota.remaining_pct > 0,
      exhausted,
      tag_title: String(cfg?.tagTitle || ''),
      remaining_pct: effectiveQuota?.remaining_pct ?? null,
      used_pct: effectiveQuota?.used_pct ?? null,
      reset_time: effectiveQuota?.reset_time || null,
      reset_in_sec: effectiveQuota?.reset_in_sec || 0,
    });
  }

  const pools = Array.from(poolBuilders.values()).map((p) => ({
    pool_key: p.pool_key,
    pool_label: p.pool_label,
    description: p.description,
    models: p.models,
    has_5h: Boolean(p.bucket_5h),
    has_weekly: Boolean(p.bucket_weekly),
    bucket_5h: p.bucket_5h,
    bucket_weekly: p.bucket_weekly,
    tightest_remaining_pct: Math.min(
      p.bucket_5h?.remaining_pct ?? 100,
      p.bucket_weekly?.remaining_pct ?? 100
    ),
  }));

  const tier = userStatus?.userTier || null;
  const planName = String(tier?.name || userStatus?.planStatus?.planInfo?.planName || '').trim();

  return {
    connected: Boolean(connected),
    is_stale: Boolean(isStale),
    error: error || null,
    fetched_at: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null,
    account: {
      email_masked: maskEmail(userStatus?.email || ''),
      name: String(userStatus?.name || ''),
      tier_id: String(tier?.id || ''),
      tier_name: planName,
      tier_description: String(tier?.description || ''),
    },
    summary_note: String(quotaSummary?.description || ''),
    active_hub_id: String(activeHubId || ''),
    available_accounts: Array.isArray(availableAccounts) ? availableAccounts : [],
    pools,
    model_quotas: modelQuotas,
  };
}
