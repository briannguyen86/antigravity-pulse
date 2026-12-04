import { normalizeLanguage } from './config.mjs';
import { getExporterStrings } from './i18n-backend.mjs';

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportSessionCsv(report) {
  const rate = Number(report?.usd_to_vnd || 25500);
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
    'CacheSavedUSD',
    'CumulativeCostUSD',
    'Tools',
  ];

  const rows = [headers.join(',')];
  for (const s of report?.steps || []) {
    const tsIso = s.timestamp ? new Date(s.timestamp * 1000).toISOString() : '';
    const tools = (s.tool_details || []).map((t) => t.name).join('; ');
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
      Number(s.cost || 0).toFixed(6),
      Math.round(Number(s.cost || 0) * rate),
      Number(s.cache_saved || 0).toFixed(6),
      Number(s.cum_cost || 0).toFixed(6),
      tools,
    ].map(csvEscape);
    rows.push(line.join(','));
  }
  // UTF-8 BOM for clean Vietnamese display in Excel
  return `\uFEFF${rows.join('\r\n')}`;
}

export function exportSessionMarkdown(report, lang = 'vi') {
  const normLang = normalizeLanguage(lang, 'vi');
  const L = getExporterStrings(normLang);
  const t = report?.totals || {};
  const opt = report?.optimum || {};
  const rate = Number(report?.usd_to_vnd || 25500);
  const costUsd = Number(t.total_cost || 0);
  const costVnd = Math.round(costUsd * rate).toLocaleString('vi-VN');
  const savedUsd = Number(t.cache_saved || 0);
  const savedVnd = Math.round(savedUsd * rate).toLocaleString('vi-VN');

  const lines = [
    `# ${report?.title || 'Session Report'}`,
    '',
    `- **Session ID**: \`${report?.session_id || ''}\``,
    `- **${L.primaryModel}**: \`${report?.primary_model_label || report?.primary_model || '-'}\``,
    `- **${L.optimumScore}**: **${opt.score ?? '-'} / 100** (${opt.label || '-'}) — ${opt.reason || ''}`,
    `- **${L.totalCost}**: **$${costUsd.toFixed(4)}** (~${costVnd} ₫)`,
    `- **${L.cacheSaved}**: **$${savedUsd.toFixed(4)}** (~${savedVnd} ₫) · Hit Rate: **${t.cache_hit_pct ?? 0}%**`,
    `- **Tokens**: Input \`${t.input_tokens ?? 0}\` (New \`${t.uncached_input_tokens ?? 0}\` / Cache \`${t.cached_tokens ?? 0}\`) · Output \`${t.output_tokens ?? 0}\` · Peak Context \`${t.peak_context ?? 0}\``,
  ];

  if (report?.speed_stats?.has_live_timing) {
    const sp = report.speed_stats;
    lines.push(
      `- **${L.speedLatency}**: Avg \`${sp.avg_tok_per_sec ?? '-'} tok/s\` · Avg TTFT \`${sp.avg_ttft_sec ?? '-'}s\``
    );
  }

  lines.push('', `## ${L.modelsHeading}`, '');
  lines.push(`| Model | Steps | Input | Cache | Output | Cost (USD) | Avg tok/s |`);
  lines.push(`| :--- | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const m of report?.models || []) {
    lines.push(
      `| ${m.label || m.model} | ${m.steps} | ${m.input_tokens} | ${m.cached_tokens} | ${m.output_tokens} | $${Number(m.cost || 0).toFixed(4)} | ${m.avg_tok_per_sec ?? '-'} |`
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
