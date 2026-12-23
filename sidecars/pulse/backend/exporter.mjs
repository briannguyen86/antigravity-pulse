import { CURRENCY_PRESETS, formatLocalMoney, normalizeLanguage } from './config.mjs';
import { getExporterStrings } from './i18n-backend.mjs';

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportSessionCsv(report, settings = {}) {
  const rate = Number(report?.usd_to_vnd || settings?.usdToVnd || 25500);
  const localCode = String(settings?.localCurrency || '').toUpperCase();
  const extraLocal = Boolean(localCode && localCode !== 'VND' && CURRENCY_PRESETS[localCode]);
  const preset = extraLocal ? CURRENCY_PRESETS[localCode] : null;
  const fxRate = extraLocal
    ? (Number(settings?.fxRate) > 0 ? Number(settings.fxRate) : preset.defaultRate)
    : rate;
  const headers = [
    'StepIndex',
    'TurnIndex',
    'Timestamp',
    'Type',
    'Status',
    'Model',
    'UncachedInputTokens',
    'CachedTokens',
    'TotalInputTokens',
    'OutputTokens',
    'ThinkingTokens',
    'TotalTokens',
    'DeltaContext',
    'CacheHitPct',
    'DurationSec',
    'TTFT_Sec',
    'TokensPerSec',
    'CostUSD',
    'CostVND',
    ...(extraLocal ? [`Cost${localCode}`] : []),
    'CacheSavedUSD',
    'CumulativeCostUSD',
    'Tools',
    'SessionId',
    'PriceSource',
    'InputRatePer1M',
    'CacheRatePer1M',
    'OutputRatePer1M',
    'InputCostUSD',
    'CacheCostUSD',
    'OutputCostUSD',
  ];

  const rows = [headers.join(',')];
  const sessionId = String(report?.session_id || '');
  for (const s of report?.steps || []) {
    const tsIso = s.timestamp ? new Date(s.timestamp * 1000).toISOString() : '';
    const tools = (s.tool_details || []).map((t) => t.name).join('; ');
    const costNum = Number(s.cost || 0);
    const localCol = extraLocal
      ? [preset.decimals === 0 ? Math.round(costNum * fxRate) : (costNum * fxRate).toFixed(4)]
      : [];
    const line = [
      s.step_index,
      s.turn_index,
      tsIso,
      s.type,
      s.status,
      s.model,
      s.uncached_input_tokens,
      s.cached_tokens,
      s.input_tokens,
      s.output_tokens,
      s.thinking_tokens || 0,
      s.total_tokens,
      s.delta_context,
      s.cache_hit_rate,
      s.duration_sec ?? '',
      s.ttft_sec ?? '',
      s.tok_per_sec ?? '',
      costNum.toFixed(6),
      Math.round(costNum * rate),
      ...localCol,
      Number(s.cache_saved || 0).toFixed(6),
      Number(s.cum_cost || 0).toFixed(6),
      tools,
      sessionId,
      s.cost_source || '',
      s.input_rate ?? '',
      s.cache_rate ?? '',
      s.output_rate ?? '',
      Number(s.input_cost || 0).toFixed(6),
      Number(s.cache_cost || 0).toFixed(6),
      Number(s.output_cost || 0).toFixed(6),
    ].map(csvEscape);
    rows.push(line.join(','));
  }
  // UTF-8 BOM for clean Vietnamese display in Excel
  return `\uFEFF${rows.join('\r\n')}`;
}

export function exportSessionModelsCsv(report, settings = {}) {
  const rate = Number(report?.usd_to_vnd || settings?.usdToVnd || 25500);
  const localCode = String(settings?.localCurrency || '').toUpperCase();
  const extraLocal = Boolean(localCode && localCode !== 'VND' && CURRENCY_PRESETS[localCode]);
  const preset = extraLocal ? CURRENCY_PRESETS[localCode] : null;
  const fxRate = extraLocal
    ? (Number(settings?.fxRate) > 0 ? Number(settings.fxRate) : preset.defaultRate)
    : rate;
  const headers = [
    'SessionId',
    'ModelId',
    'ModelLabel',
    'Family',
    'Steps',
    'UncachedInputTokens',
    'CachedTokens',
    'TotalInputTokens',
    'OutputTokens',
    'PriceSource',
    'InputRatePer1M',
    'CacheRatePer1M',
    'OutputRatePer1M',
    'InputCostUSD',
    'CacheCostUSD',
    'OutputCostUSD',
    'TotalCostUSD',
    'TotalCostVND',
    ...(extraLocal ? [`TotalCost${localCode}`] : []),
    'CacheSavedUSD',
    'AvgTokensPerSec',
  ];

  const rows = [headers.join(',')];
  const sessionId = String(report?.session_id || '');
  for (const m of report?.models || []) {
    const costNum = Number(m.cost || 0);
    const uncachedIn = m.uncached_input_tokens !== undefined
      ? Number(m.uncached_input_tokens || 0)
      : Math.max(0, Number(m.input_tokens || 0) - Number(m.cached_tokens || 0));
    const localCol = extraLocal
      ? [preset.decimals === 0 ? Math.round(costNum * fxRate) : (costNum * fxRate).toFixed(4)]
      : [];
    const line = [
      sessionId,
      m.model || '',
      m.label || m.model || '',
      m.family || '',
      m.steps || 0,
      uncachedIn,
      m.cached_tokens || 0,
      m.input_tokens || 0,
      m.output_tokens || 0,
      m.cost_source || '',
      m.input_rate ?? '',
      m.cache_rate ?? '',
      m.output_rate ?? '',
      Number(m.input_cost || 0).toFixed(6),
      Number(m.cache_cost || 0).toFixed(6),
      Number(m.output_cost || 0).toFixed(6),
      costNum.toFixed(6),
      Math.round(costNum * rate),
      ...localCol,
      Number(m.cache_saved || 0).toFixed(6),
      m.avg_tok_per_sec ?? '',
    ].map(csvEscape);
    rows.push(line.join(','));
  }
  return `\uFEFF${rows.join('\r\n')}`;
}

export function exportSessionMarkdown(report, lang, currency, localCurrency, fxRate) {
  const normLang = normalizeLanguage(lang);
  const showLocal = currency
    ? (currency === 'BOTH' || currency === 'LOCAL' || currency === 'VND')
    : normLang === 'vi';
  const effLocalCode = currency === 'VND' ? 'VND' : (localCurrency || (normLang === 'vi' ? 'VND' : 'EUR'));
  const L = getExporterStrings(normLang);
  const t = report?.totals || {};
  const opt = report?.optimum || {};
  const rate = fxRate || (effLocalCode === 'VND' ? Number(report?.usd_to_vnd || 25500) : undefined);
  const costUsd = Number(t.total_cost || 0);
  const savedUsd = Number(t.cache_saved || 0);
  const costSuffix = showLocal ? ` (~${formatLocalMoney(costUsd, effLocalCode, rate)})` : '';
  const savedSuffix = showLocal ? ` (~${formatLocalMoney(savedUsd, effLocalCode, rate)})` : '';

  const lines = [
    `# ${report?.title || 'Session Report'}`,
    '',
    `- **Session ID**: \`${report?.session_id || ''}\``,
    `- **${L.primaryModel}**: \`${report?.primary_model_label || report?.primary_model || '-'}\``,
    `- **${L.optimumScore}**: **${opt.score ?? '-'} / 100** (${opt.label || '-'}) — ${opt.reason || ''}`,
    `- **${L.totalCost}**: **$${costUsd.toFixed(4)}**${costSuffix}`,
    `- **${L.cacheSaved}**: **$${savedUsd.toFixed(4)}**${savedSuffix} · Hit Rate: **${t.cache_hit_pct ?? 0}%**`,
    `- **Tokens**: Input \`${t.input_tokens ?? 0}\` (New \`${t.uncached_input_tokens ?? 0}\` / Cache \`${t.cached_tokens ?? 0}\`) · Output \`${t.output_tokens ?? 0}\` · Peak Context \`${t.peak_context ?? 0}\``,
  ];

  if (report?.speed_stats?.has_live_timing) {
    const sp = report.speed_stats;
    lines.push(
      `- **${L.speedLatency}**: Avg \`${sp.avg_tok_per_sec ?? '-'} tok/s\` · Avg TTFT \`${sp.avg_ttft_sec ?? '-'}s\``
    );
  }

  lines.push('', `## ${L.modelsHeading}`, '');
  lines.push(`| Model ID | Steps | New In | Cache | Output | Cost (USD) | Source | Avg tok/s |`);
  lines.push(`| :--- | ---: | ---: | ---: | ---: | ---: | :--- | ---: |`);
  for (const m of report?.models || []) {
    const uncachedIn = m.uncached_input_tokens !== undefined
      ? Number(m.uncached_input_tokens || 0)
      : Math.max(0, Number(m.input_tokens || 0) - Number(m.cached_tokens || 0));
    lines.push(
      `| \`${m.model || m.label}\` | ${m.steps} | ${uncachedIn} | ${m.cached_tokens} | ${m.output_tokens} | $${Number(m.cost || 0).toFixed(4)} | ${m.cost_source || '-'} | ${m.avg_tok_per_sec ?? '-'} |`
    );
  }

  lines.push('', `## ${L.stepsHeading}`, '');
  lines.push(`| # | Turn | Model | New In | Cache | Out | tok/s | Cost (USD) |`);
  lines.push(`| ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: |`);
  for (const s of report?.steps || []) {
    lines.push(
      `| #${s.step_index} | #${s.turn_index || 0} | ${s.model} | ${s.uncached_input_tokens} | ${s.cached_tokens} | ${s.output_tokens} | ${s.tok_per_sec ?? '-'} | $${Number(s.cost || 0).toFixed(5)} |`
    );
  }

  return lines.join('\n');
}
