import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { PRICING_CATALOG_FILE, normalizeCustomPricing } from './config.mjs';

function emptyCatalogCache() {
  return {
    catalogFile: '',
    mtimeMs: -1,
    size: -1,
    data: { pricing: {}, placeholders: {}, catalogVersion: 'builtin', fingerprint: 'builtin' },
  };
}

let catalogCache = emptyCatalogCache();

export function resolvePricingCatalogFile(overrideFile = '') {
  const explicit = String(overrideFile || '').trim();
  if (explicit) return explicit;
  const fromEnv = String(process.env.ANTIGRAVITY_PULSE_PRICING_FILE || '').trim();
  if (fromEnv) return fromEnv;
  return PRICING_CATALOG_FILE;
}

export function loadPricingCatalog(catalogFile = '') {
  const targetFile = resolvePricingCatalogFile(catalogFile);
  if (!targetFile || !existsSync(targetFile)) {
    return emptyCatalogCache().data;
  }
  try {
    const st = statSync(targetFile);
    if (
      targetFile === catalogCache.catalogFile &&
      st.mtimeMs === catalogCache.mtimeMs &&
      st.size === catalogCache.size
    ) {
      return catalogCache.data;
    }
    const raw = readFileSync(targetFile, 'utf8');
    const parsed = JSON.parse(raw);
    const catalogVersion = String(parsed?.catalogVersion || 'unknown');
    const fingerprint = createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 12);
    catalogCache = {
      catalogFile: targetFile,
      mtimeMs: st.mtimeMs,
      size: st.size,
      data: {
        pricing: parsed?.pricing && typeof parsed.pricing === 'object' ? parsed.pricing : {},
        placeholders: parsed?.placeholders && typeof parsed.placeholders === 'object' ? parsed.placeholders : {},
        catalogVersion,
        fingerprint,
      },
    };
  } catch {
    // keep previous valid catalog on transient read error
  }
  return catalogCache.data;
}

export function computeCustomPricingFingerprint(customPricing = null) {
  const norm = normalizeCustomPricing(customPricing);
  const keys = Object.keys(norm).sort();
  if (keys.length === 0) return '';
  const canonical = keys.map((k) => `${k}:${norm[k].input}:${norm[k].cache}:${norm[k].output}`).join('|');
  return createHash('sha1').update(canonical, 'utf8').digest('hex').slice(0, 10);
}

export function getPricingCatalogFingerprint(catalogFile = '', customPricing = null) {
  const baseFp = loadPricingCatalog(catalogFile).fingerprint || 'builtin';
  const customFp = computeCustomPricingFingerprint(customPricing);
  return customFp ? `${baseFp}:${customFp}` : baseFp;
}

export function getEffectivePricingCatalog(customPricing = null, catalogFile = '') {
  const catalog = loadPricingCatalog(catalogFile);
  const overrides = normalizeCustomPricing(customPricing);
  const models = [];
  const seen = new Set();

  for (const [key, val] of Object.entries(overrides)) {
    seen.add(key);
    const base = catalog.pricing[key] || null;
    models.push({
      model: key,
      input: val.input,
      cache: val.cache,
      output: val.output,
      family: base?.family || inferModelFamily(key),
      source: 'custom',
    });
  }

  for (const [key, val] of Object.entries(catalog.pricing || {})) {
    if (seen.has(key)) continue;
    const resolved = resolvePhasedRates(val, Date.now());
    models.push({
      model: key,
      input: finiteOr(resolved?.input, 1.0),
      cache: finiteOr(resolved?.cache ?? resolved?.cached, 0.1),
      output: finiteOr(resolved?.output, 5.0),
      family: val?.family || inferModelFamily(key),
      source: 'catalog',
    });
  }

  return {
    catalog_version: catalog.catalogVersion,
    fingerprint: getPricingCatalogFingerprint(catalogFile, overrides),
    custom_pricing: overrides,
    models,
  };
}

export function resetPricingCacheForTest() {
  catalogCache = emptyCatalogCache();
}

export function inferModelFamily(modelId = '', label = '', apiProvider = '') {
  const prov = String(apiProvider || '').toUpperCase();
  if (prov.includes('ANTHROPIC') || prov.includes('CLAUDE')) return 'Claude';
  if (prov.includes('OPENAI') || prov.includes('GPT')) return 'GPT';
  if (prov.includes('GEMINI') || prov.includes('GOOGLE')) return 'Gemini';

  const combined = `${modelId} ${label}`.toLowerCase();
  if (/(claude|opus|sonnet|haiku|fable)/.test(combined)) return 'Claude';
  if (/(gpt|openai|\bo[134](?:-|_|\b))/.test(combined)) return 'GPT';
  if (/(gemini|neon|hydrogen|carbon|argon|helix|flash|orchestrator)/.test(combined)) return 'Gemini';
  if (/deepseek/.test(combined)) return 'DeepSeek';
  return 'Other';
}

export function resolveModelMeta(rawModelKey, dynamicModelMap = null, hint = {}) {
  const catalog = loadPricingCatalog();
  const raw = String(rawModelKey || '').trim();
  const placeholder = catalog.placeholders[raw] || null;
  const dyn = dynamicModelMap && typeof dynamicModelMap.get === 'function' ? dynamicModelMap.get(raw) : null;

  const responseModel = String(hint.responseModel || '').trim();
  const displayName = String(hint.modelDisplayName || '').trim();

  let modelId = '';
  if (dyn?.modelId && dyn.modelId !== raw && !/^MODEL_PLACEHOLDER_/i.test(dyn.modelId)) {
    modelId = dyn.modelId;
  } else if (placeholder?.modelId) {
    modelId = placeholder.modelId;
  } else if (responseModel && !/^MODEL_PLACEHOLDER_/i.test(responseModel) && responseModel !== 'unknown') {
    modelId = responseModel;
  } else if (raw && !/^MODEL_PLACEHOLDER_/i.test(raw) && raw !== 'unknown') {
    modelId = raw;
  } else {
    modelId = raw || 'unknown';
  }

  let label = '';
  if (displayName && !/^MODEL_PLACEHOLDER_/i.test(displayName)) {
    label = displayName;
  } else if (dyn?.label) {
    label = dyn.label;
  } else if (placeholder?.label) {
    label = placeholder.label;
  } else {
    label = modelId;
  }

  const family = inferModelFamily(modelId, label, hint.apiProvider);
  return {
    rawKey: raw || 'unknown',
    modelId: modelId.toLowerCase(),
    label: label || 'unknown',
    family,
  };
}

function resolvePhasedRates(entry, atMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const phases = Array.isArray(entry.phases) ? entry.phases : null;
  if (!phases || phases.length === 0) return entry;

  const ts = Number.isFinite(Number(atMs)) && Number(atMs) > 0 ? Number(atMs) : Date.now();
  for (const ph of phases) {
    const fromMs = ph.from ? Date.parse(ph.from) : -Infinity;
    const untilMs = ph.until ? Date.parse(ph.until) : Infinity;
    if (ts >= fromMs && ts < untilMs) {
      return {
        ...entry,
        input: Number(ph.input ?? entry.input),
        cache: Number(ph.cache ?? entry.cache),
        output: Number(ph.output ?? entry.output),
      };
    }
  }
  return entry;
}

function normalizeLookupKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/\s*\((xhigh|high|medium|low|thinking|max|preview)\)\s*/gi, '-$1')
    .replace(/\s+/g, '-')
    .replace(/-disabled$/i, '')
    .replace(/-thinking$/i, '');
}

function matchCustomPricing(low, normalized, customPricing) {
  if (!customPricing || typeof customPricing !== 'object') return null;
  const overrides = normalizeCustomPricing(customPricing);
  const keys = Object.keys(overrides);
  if (keys.length === 0) return null;

  if (low && low !== 'unknown') {
    if (overrides[low]) return { entry: overrides[low], source: 'custom' };
    if (normalized && overrides[normalized]) return { entry: overrides[normalized], source: 'custom' };
    const keysDesc = keys.filter((k) => k !== 'default').sort((a, b) => b.length - a.length);
    for (const key of keysDesc) {
      if (low.includes(key) || normalized.includes(key)) {
        return { entry: overrides[key], source: 'custom' };
      }
    }
  }
  return null;
}

export function lookupPricingEntry(modelIdOrLabel, atMs = Date.now(), customPricing = null) {
  const catalog = loadPricingCatalog();
  const pricing = catalog.pricing;
  const low = String(modelIdOrLabel || '').toLowerCase().trim();
  const normalized = normalizeLookupKey(low);
  const overrides = customPricing ? normalizeCustomPricing(customPricing) : null;

  if (!low || low === 'unknown') {
    if (overrides?.default) {
      return { entry: overrides.default, source: 'custom' };
    }
    return { entry: pricing.default || { input: 1.0, cache: 0.1, output: 5.0 }, source: 'default_fallback' };
  }

  const customHit = matchCustomPricing(low, normalized, overrides);
  if (customHit) return customHit;

  if (pricing[low]) {
    return { entry: resolvePhasedRates(pricing[low], atMs), source: 'exact' };
  }

  if (pricing[normalized]) {
    return { entry: resolvePhasedRates(pricing[normalized], atMs), source: 'exact' };
  }

  const keysDesc = Object.keys(pricing)
    .filter((k) => k !== 'default')
    .sort((a, b) => b.length - a.length);

  for (const key of keysDesc) {
    if (low.includes(key) || normalized.includes(key)) {
      return { entry: resolvePhasedRates(pricing[key], atMs), source: 'exact' };
    }
  }

  const FAMILY_RULES = [
    ['opus', 'claude-opus'],
    ['sonnet', 'claude-sonnet'],
    ['haiku', 'claude-haiku'],
    ['neon', 'gemini-4-neon'],
    ['hydrogen', 'gemini-4-hydrogen'],
    ['carbon', 'gemini-4-carbon'],
    ['argon', 'gemini-4-argon'],
    ['flash', 'gemini-flash'],
  ];
  for (const [needle, key] of FAMILY_RULES) {
    if (low.includes(needle) && pricing[key]) {
      return { entry: resolvePhasedRates(pricing[key], atMs), source: 'family_fallback' };
    }
  }
  if (low.includes('pro') && low.includes('gemini') && pricing['gemini-pro']) {
    return { entry: resolvePhasedRates(pricing['gemini-pro'], atMs), source: 'family_fallback' };
  }

  if (overrides?.default) {
    return { entry: overrides.default, source: 'custom' };
  }

  return { entry: pricing.default || { input: 1.0, cache: 0.1, output: 5.0 }, source: 'default_fallback' };
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return value !== null && value !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function computeTokenCost(modelIdOrLabel, uncachedIn, cachedIn, outTok, atMs = Date.now(), customPricing = null) {
  const safeUncached = Math.max(0, Number(uncachedIn) || 0);
  const safeCached = Math.max(0, Number(cachedIn) || 0);
  const safeOut = Math.max(0, Number(outTok) || 0);

  if (safeUncached + safeCached + safeOut === 0) {
    return {
      inputCost: 0,
      cacheCost: 0,
      outputCost: 0,
      totalCost: 0,
      cacheSaved: 0,
      costSource: 'none',
      rates: { input: 0, cache: 0, output: 0 },
    };
  }

  const { entry, source } = lookupPricingEntry(modelIdOrLabel, atMs, customPricing);
  const inputRate = finiteOr(entry?.input, 1.0);
  const cacheRate = finiteOr(entry?.cache ?? entry?.cached, 0.1);
  const outputRate = finiteOr(entry?.output, 5.0);

  const inputCost = (safeUncached / 1_000_000) * inputRate;
  const cacheCost = (safeCached / 1_000_000) * cacheRate;
  const outputCost = (safeOut / 1_000_000) * outputRate;
  const totalCost = inputCost + cacheCost + outputCost;
  const cacheSaved = (safeCached / 1_000_000) * Math.max(0, inputRate - cacheRate);

  return {
    inputCost,
    cacheCost,
    outputCost,
    totalCost,
    cacheSaved,
    costSource: source,
    rates: { input: inputRate, cache: cacheRate, output: outputRate },
  };
}
