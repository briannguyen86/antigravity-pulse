import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { UUID_RE, getRuntimePaths } from './config.mjs';

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_TRANSCRIPT_FULL_BYTES = 16 * 1024 * 1024;
const MAX_PARSE_CACHE_ENTRIES = 32;

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const parsedTranscriptCache = new Map(); // path -> { stamp, parsed }

export function collapseWs(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function truncateText(text, maxLen = 120) {
  const str = String(text ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

export function parseIsoMs(iso) {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 0;
  const frac = iso.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i);
  if (!frac) return ms;
  return Math.floor(ms / 1000) * 1000 + Number(`0.${frac[1]}`) * 1000;
}

export function parseTimestampNs(iso) {
  if (typeof iso !== 'string' || !iso) return null;
  const m = iso.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}${m[3]}`);
  if (!Number.isFinite(ms)) return null;
  const nanos = BigInt((m[2] || '').padEnd(9, '0'));
  return BigInt(ms) * 1_000_000n + nanos;
}

export function findTranscriptPath(conversationId, paths = getRuntimePaths()) {
  if (!UUID_RE.test(conversationId || '')) return null;
  const idLower = conversationId.toLowerCase();
  for (const brainDir of paths.brainDirs) {
    if (!brainDir) continue;
    const logsDir = join(brainDir, idLower, '.system_generated', 'logs');
    const primary = join(logsDir, 'transcript.jsonl');
    if (existsSync(primary)) {
      const st = statSync(primary, { throwIfNoEntry: false });
      if (st && st.size <= MAX_TRANSCRIPT_BYTES) {
        return { path: primary, size: st.size, mtimeMs: st.mtimeMs, source: brainDir.includes('antigravity-cli') ? 'CLI' : 'Desktop' };
      }
    }
    const full = join(logsDir, 'transcript_full.jsonl');
    if (existsSync(full)) {
      const st = statSync(full, { throwIfNoEntry: false });
      if (st && st.size <= MAX_TRANSCRIPT_FULL_BYTES) {
        return { path: full, size: st.size, mtimeMs: st.mtimeMs, source: brainDir.includes('antigravity-cli') ? 'CLI' : 'Desktop' };
      }
    }
  }
  return null;
}

export function readAnnotationTitle(conversationId, paths = getRuntimePaths()) {
  if (!UUID_RE.test(conversationId || '')) return '';
  const idLower = conversationId.toLowerCase();
  for (const dir of paths.annotationDirs) {
    if (!dir) continue;
    const file = join(dir, `${idLower}.pbtxt`);
    if (!existsSync(file)) continue;
    try {
      const raw = readFileSync(file, 'utf8');
      const m = raw.match(/(?:^|\r?\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (m) {
        return m[1]
          .replace(/\\"/g, '"')
          .replace(/\\n/g, ' ')
          .replace(/\\\\/g, '\\')
          .trim();
      }
    } catch {
      // ignore invalid pbtxt
    }
  }
  return '';
}

export function extractUserPromptText(content) {
  if (content === null || content === undefined) return '';
  const raw = typeof content === 'string' ? content : JSON.stringify(content);
  const m = raw.match(USER_REQUEST_RE);
  return collapseWs(m ? m[1] : raw);
}

export function extractToolDetails(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const out = [];
  for (const tc of toolCalls) {
    if (typeof tc === 'string' && tc) {
      out.push({ name: tc, summary: '' });
      continue;
    }
    if (!tc || typeof tc !== 'object') continue;
    const name = tc.name || tc.tool_name || tc.function?.name;
    if (!name) continue;
    let rawArgs = tc.args || tc.arguments || tc.function?.arguments;
    if (typeof rawArgs === 'string') {
      try {
        rawArgs = JSON.parse(rawArgs);
      } catch {
        rawArgs = null;
      }
    }
    let summary = '';
    if (rawArgs && typeof rawArgs === 'object') {
      if (rawArgs.toolSummary) summary = String(rawArgs.toolSummary);
      else if (rawArgs.focus) summary = String(rawArgs.focus);
      else if (rawArgs.Role) summary = `${rawArgs.TypeName || ''}: ${rawArgs.Role}`.replace(/^:\s*/, '');
      else if (rawArgs.Path) summary = basename(String(rawArgs.Path).replace(/\\/g, '/')) || String(rawArgs.Path);
      else if (rawArgs.ToolName) summary = `${rawArgs.ServerName || ''}.${rawArgs.ToolName}`.replace(/^\./, '');
      else if (rawArgs.query) summary = String(rawArgs.query);
      else if (rawArgs.CommandLine) summary = collapseWs(String(rawArgs.CommandLine));
    }
    out.push({ name: String(name), summary: truncateText(collapseWs(summary), 80) });
  }
  return out;
}

export function parseTranscriptFile(transcriptPath, sessionId = '', stampHint = null) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let stamp = stampHint;
  if (!stamp) {
    const st = statSync(transcriptPath, { throwIfNoEntry: false });
    if (!st) return null;
    stamp = `${st.mtimeMs}:${st.size}`;
  }

  const cached = parsedTranscriptCache.get(transcriptPath);
  if (cached && cached.stamp === stamp) {
    return cached.parsed;
  }

  const rawText = readFileSync(transcriptPath, 'utf8');
  const rawLines = rawText.split(/\r?\n/);

  let promptTitle = '';
  let lastPrompt = '';
  let userTurnCount = 0;
  let toolCallCount = 0;
  let errorCount = 0;
  let firstTs = 0;
  let lastTs = 0;
  let lastTokenTs = 0;
  let lastModel = '';
  let prevMs = 0;
  let prevCtx = 0;

  const steps = [];
  const turns = [];
  const toolsMap = new Map();

  for (let lineNo = 0; lineNo < rawLines.length; lineNo += 1) {
    const line = rawLines[lineNo].trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;

    const stepIndex = Number.isInteger(rec.step_index) ? rec.step_index : lineNo;
    const stepType = String(rec.type || '').trim();
    const upperType = stepType.toUpperCase();
    const statusStr = String(rec.status || 'DONE').trim().toUpperCase();
    const isCompaction = upperType === 'CHECKPOINT' || upperType === 'CORTEX_STEP_TYPE_CHECKPOINT';

    const errRaw = rec.error;
    const errText = typeof errRaw === 'string'
      ? errRaw
      : errRaw !== undefined && errRaw !== null
        ? JSON.stringify(errRaw)
        : '';
    if (statusStr === 'ERROR' || Boolean(errText)) {
      errorCount += 1;
    }

    const rawModel = String(rec.model || rec.generator_model || '').trim();
    if (rawModel) lastModel = rawModel;
    const modelUsed = rawModel || lastModel || 'unknown';

    const createdAtIso = String(rec.created_at || rec.createdAt || '');
    const createdAtMs = parseIsoMs(createdAtIso);
    const tsSec = createdAtMs > 0 ? Math.floor(createdAtMs / 1000) : 0;
    if (tsSec > 0) {
      if (firstTs === 0 || tsSec < firstTs) firstTs = tsSec;
      if (tsSec > lastTs) lastTs = tsSec;
    }

    let durationMs = 0;
    if (createdAtMs > 0 && prevMs > 0) {
      const diff = Math.round(createdAtMs - prevMs);
      if (diff > 0 && diff <= 600_000) durationMs = diff;
    }
    if (createdAtMs > 0) prevMs = createdAtMs;

    const toolDetails = extractToolDetails(rec.tool_calls);
    if (toolDetails.length > 0) {
      toolCallCount += toolDetails.length;
      for (const td of toolDetails) {
        toolsMap.set(td.name, (toolsMap.get(td.name) || 0) + 1);
      }
    }

    let preview = '';
    if (upperType === 'USER_INPUT' || upperType === 'CORTEX_STEP_TYPE_USER_INPUT') {
      userTurnCount += 1;
      const promptText = extractUserPromptText(rec.content);
      if (promptText) {
        if (!promptTitle) promptTitle = truncateText(promptText, 120);
        lastPrompt = promptText;
      }
      turns.push({
        turn_index: userTurnCount,
        step_index: stepIndex,
        timestamp: tsSec,
        text: truncateText(promptText, 220),
        step_count: 0,
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        cost: 0,
        tool_calls: 0,
      });
      preview = truncateText(promptText, 160);
    } else {
      const rawPreview = typeof rec.content === 'string'
        ? rec.content
        : rec.content !== undefined && rec.content !== null
          ? JSON.stringify(rec.content)
          : '';
      preview = truncateText(collapseWs(rawPreview), 160);
    }

    const uncachedIn = Math.max(0, Number(rec.input_tokens) || 0);
    const cachedIn = Math.max(0, Number(rec.cache_read_tokens) || 0);
    const outTok = Math.max(0, Number(rec.output_tokens) || 0);
    const thinkingTok = Math.max(0, Number(rec.thinking_tokens) || 0);
    const responseTok = rec.response_tokens !== undefined && rec.response_tokens !== null
      ? Math.max(0, Number(rec.response_tokens) || 0)
      : Math.max(0, outTok - thinkingTok);

    const totalIn = uncachedIn + cachedIn;
    const totalTok = totalIn + outTok;

    let deltaCtx = 0;
    if (totalTok > 0) {
      deltaCtx = prevCtx > 0 ? totalIn - prevCtx : totalIn;
      prevCtx = totalIn;
      if (tsSec > lastTokenTs) lastTokenTs = tsSec;
    }

    const isModelStep = totalTok > 0 || (upperType === 'PLANNER_RESPONSE' && Boolean(rawModel));

    steps.push({
      step_index: stepIndex,
      turn_index: userTurnCount,
      timestamp: tsSec,
      created_at_ms: createdAtMs,
      created_at: createdAtIso,
      type: stepType,
      status: statusStr,
      is_compaction: isCompaction,
      raw_model: rawModel,
      model_hint: modelUsed,
      has_usage: totalTok > 0,
      is_model_step: isModelStep,
      input_tokens: totalIn,
      uncached_input_tokens: uncachedIn,
      cached_tokens: cachedIn,
      output_tokens: outTok,
      thinking_tokens: thinkingTok,
      response_tokens: responseTok,
      total_tokens: totalTok,
      delta_context: deltaCtx,
      cache_hit_rate: totalIn > 0 ? Number(((cachedIn / totalIn) * 100).toFixed(1)) : 0,
      duration_ms: durationMs,
      tool_details: toolDetails,
      preview,
      error: errText ? truncateText(errText, 240) : '',
    });
  }

  const parsed = {
    session_id: sessionId,
    prompt_title: promptTitle,
    last_prompt: truncateText(lastPrompt, 180),
    first_timestamp: firstTs,
    last_timestamp: lastTs,
    last_token_timestamp: lastTokenTs || lastTs,
    user_turn_count: userTurnCount,
    tool_call_count: toolCallCount,
    error_count: errorCount,
    last_model: lastModel,
    tools: Array.from(toolsMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    turns,
    steps,
  };

  if (parsedTranscriptCache.size >= MAX_PARSE_CACHE_ENTRIES) {
    const oldest = parsedTranscriptCache.keys().next().value;
    parsedTranscriptCache.delete(oldest);
  }
  parsedTranscriptCache.set(transcriptPath, { stamp, parsed });
  return parsed;
}
