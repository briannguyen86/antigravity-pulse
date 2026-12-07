import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { UUID_RE, getRuntimePaths } from './config.mjs';

export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_SINGLE_LINE_BYTES = 32 * 1024 * 1024;
const FINGERPRINT_BYTES = 512;
const MAX_PARSE_CACHE_ENTRIES = 32;

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const parsedTranscriptCache = new Map(); // path -> { stamp, size, ino, prefixLen, prefixHex, commitOffset, committedState, parsed }
const parserStats = {
  cacheHits: 0,
  incrementalReads: 0,
  fullReads: 0,
  bytesRead: 0,
};

export function classifyBrainSource(brainDir) {
  const s = String(brainDir || '');
  if (/antigravity-cli/i.test(s)) return 'CLI';
  if (/antigravity-ide/i.test(s)) return 'IDE';
  return 'Desktop';
}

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

export function resolveTranscriptInLogsDir(logsDir, source = 'Desktop', maxBytes = MAX_TRANSCRIPT_BYTES) {
  const primary = join(logsDir, 'transcript.jsonl');
  if (existsSync(primary)) {
    const st = statSync(primary, { throwIfNoEntry: false });
    if (st && st.size <= maxBytes) {
      return { path: primary, size: st.size, mtimeMs: st.mtimeMs, source };
    }
  }
  const full = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(full)) {
    const st = statSync(full, { throwIfNoEntry: false });
    if (st && st.size <= maxBytes) {
      return { path: full, size: st.size, mtimeMs: st.mtimeMs, source };
    }
  }
  return null;
}

export function findTranscriptPath(conversationId, paths = getRuntimePaths()) {
  if (!UUID_RE.test(conversationId || '')) return null;
  const idLower = conversationId.toLowerCase();
  for (const brainDir of paths.brainDirs) {
    if (!brainDir) continue;
    const logsDir = join(brainDir, idLower, '.system_generated', 'logs');
    const found = resolveTranscriptInLogsDir(logsDir, classifyBrainSource(brainDir));
    if (found) return found;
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

function createEmptyParserState() {
  return {
    lineNo: 0,
    promptTitle: '',
    lastPrompt: '',
    userTurnCount: 0,
    toolCallCount: 0,
    errorCount: 0,
    firstTs: 0,
    lastTs: 0,
    lastTokenTs: 0,
    lastModel: '',
    prevMs: 0,
    prevCtx: 0,
    steps: [],
    turns: [],
    toolsMap: new Map(),
  };
}

function cloneParserStateShallow(s) {
  return {
    ...s,
    steps: s.steps.slice(),
    turns: s.turns.slice(),
    toolsMap: new Map(s.toolsMap),
  };
}

function processTranscriptLine(state, rawLine) {
  const lineNo = state.lineNo;
  state.lineNo += 1;

  const line = String(rawLine || '').trim();
  if (!line) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (!rec || typeof rec !== 'object') return;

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
    state.errorCount += 1;
  }

  const rawModel = String(rec.model || rec.generator_model || '').trim();
  if (rawModel) state.lastModel = rawModel;
  const modelUsed = rawModel || state.lastModel || 'unknown';

  const createdAtIso = String(rec.created_at || rec.createdAt || '');
  const createdAtMs = parseIsoMs(createdAtIso);
  const tsSec = createdAtMs > 0 ? Math.floor(createdAtMs / 1000) : 0;
  if (tsSec > 0) {
    if (state.firstTs === 0 || tsSec < state.firstTs) state.firstTs = tsSec;
    if (tsSec > state.lastTs) state.lastTs = tsSec;
  }

  let durationMs = 0;
  if (createdAtMs > 0 && state.prevMs > 0) {
    const diff = Math.round(createdAtMs - state.prevMs);
    if (diff > 0 && diff <= 600_000) durationMs = diff;
  }
  if (createdAtMs > 0) state.prevMs = createdAtMs;

  const toolDetails = extractToolDetails(rec.tool_calls);
  if (toolDetails.length > 0) {
    state.toolCallCount += toolDetails.length;
    for (const td of toolDetails) {
      state.toolsMap.set(td.name, (state.toolsMap.get(td.name) || 0) + 1);
    }
  }

  let preview = '';
  if (upperType === 'USER_INPUT' || upperType === 'CORTEX_STEP_TYPE_USER_INPUT') {
    state.userTurnCount += 1;
    const promptText = extractUserPromptText(rec.content);
    if (promptText) {
      if (!state.promptTitle) state.promptTitle = truncateText(promptText, 120);
      state.lastPrompt = promptText;
    }
    state.turns.push({
      turn_index: state.userTurnCount,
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
    deltaCtx = state.prevCtx > 0 ? totalIn - state.prevCtx : totalIn;
    state.prevCtx = totalIn;
    if (tsSec > state.lastTokenTs) state.lastTokenTs = tsSec;
  }

  const isModelStep = totalTok > 0 || (upperType === 'PLANNER_RESPONSE' && Boolean(rawModel));

  state.steps.push({
    step_index: stepIndex,
    turn_index: state.userTurnCount,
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

function buildParsedSnapshot(state, sessionId, copyArrays = false) {
  return {
    session_id: sessionId,
    prompt_title: state.promptTitle,
    last_prompt: truncateText(state.lastPrompt, 180),
    first_timestamp: state.firstTs,
    last_timestamp: state.lastTs,
    last_token_timestamp: state.lastTokenTs || state.lastTs,
    user_turn_count: state.userTurnCount,
    tool_call_count: state.toolCallCount,
    error_count: state.errorCount,
    last_model: state.lastModel,
    tools: Array.from(state.toolsMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    turns: copyArrays ? state.turns.slice() : state.turns,
    steps: copyArrays ? state.steps.slice() : state.steps,
  };
}

function readPrefixFingerprint(fd, fileSize) {
  const prefixLen = Math.min(FINGERPRINT_BYTES, fileSize);
  if (prefixLen <= 0) return { prefixLen: 0, prefixHex: '' };
  const buf = Buffer.allocUnsafe(prefixLen);
  const bytes = readSync(fd, buf, 0, prefixLen, 0);
  return {
    prefixLen: bytes,
    prefixHex: buf.subarray(0, bytes).toString('hex'),
  };
}

function canResumeIncrementally(cached, st, prefix) {
  if (!cached || !cached.committedState) return false;
  if (st.size < cached.commitOffset) return false;
  if (cached.ino && st.ino && cached.ino !== st.ino) return false;
  if (cached.prefixLen > 0) {
    if (prefix.prefixLen < cached.prefixLen) return false;
    const compareHex = prefix.prefixLen === cached.prefixLen
      ? prefix.prefixHex
      : prefix.prefixHex.slice(0, cached.prefixLen * 2);
    if (compareHex !== cached.prefixHex) return false;
  }
  return true;
}

export function parseTranscriptFile(transcriptPath, sessionId = '', stampHint = null) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  const st = statSync(transcriptPath, { throwIfNoEntry: false });
  if (!st) return null;
  const stamp = stampHint || `${st.mtimeMs}:${st.size}`;

  const cached = parsedTranscriptCache.get(transcriptPath);
  if (cached && cached.stamp === stamp && cached.size === st.size) {
    parserStats.cacheHits += 1;
    // Refresh LRU order
    parsedTranscriptCache.delete(transcriptPath);
    parsedTranscriptCache.set(transcriptPath, cached);
    if (cached.parsed.session_id === sessionId) return cached.parsed;
    return { ...cached.parsed, session_id: sessionId };
  }

  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const prefix = readPrefixFingerprint(fd, st.size);
    const incremental = canResumeIncrementally(cached, st, prefix);
    const state = incremental ? cached.committedState : createEmptyParserState();
    let readPos = incremental ? cached.commitOffset : 0;
    let commitOffset = readPos;

    if (incremental) parserStats.incrementalReads += 1;
    else parserStats.fullReads += 1;

    const remaining = Math.max(0, st.size - readPos);
    const chunkBuf = remaining > 0 ? Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining)) : null;

    let pendingChunks = [];
    let pendingLen = 0;
    let dropCurrentLine = false;

    while (chunkBuf && readPos < st.size) {
      const toRead = Math.min(chunkBuf.length, st.size - readPos);
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, readPos);
      if (bytesRead <= 0) break;
      parserStats.bytesRead += bytesRead;

      const chunkStart = readPos;
      readPos += bytesRead;

      let cursor = 0;
      while (cursor < bytesRead) {
        const nlIdx = chunkBuf.indexOf(0x0a, cursor);
        if (nlIdx === -1 || nlIdx >= bytesRead) {
          const tailLen = bytesRead - cursor;
          if (!dropCurrentLine) {
            if (pendingLen + tailLen > MAX_SINGLE_LINE_BYTES) {
              dropCurrentLine = true;
              pendingChunks = [];
              pendingLen = 0;
            } else if (tailLen > 0) {
              // Copy slice out of reusable chunkBuf before next readSync overwrites it.
              pendingChunks.push(Buffer.from(chunkBuf.subarray(cursor, bytesRead)));
              pendingLen += tailLen;
            }
          }
          break;
        }

        const segLen = nlIdx - cursor;
        if (!dropCurrentLine) {
          let lineStr = '';
          if (pendingChunks.length === 0) {
            lineStr = segLen > 0 ? chunkBuf.toString('utf8', cursor, nlIdx) : '';
          } else {
            if (segLen > 0) pendingChunks.push(chunkBuf.subarray(cursor, nlIdx));
            lineStr = Buffer.concat(pendingChunks, pendingLen + segLen).toString('utf8');
            pendingChunks = [];
            pendingLen = 0;
          }
          processTranscriptLine(state, lineStr);
        } else {
          // Skipped an oversized line; advance line counter so fallback stepIndex stays aligned.
          state.lineNo += 1;
          dropCurrentLine = false;
        }

        cursor = nlIdx + 1;
        commitOffset = chunkStart + cursor;
      }
    }

    let parsed;
    if (!dropCurrentLine && pendingLen > 0) {
      // File ends without trailing '\n' (either EOF line or mid-write partial line):
      // keep committedState before this line so future appends re-read & complete it cleanly.
      const finalState = cloneParserStateShallow(state);
      const tailLine = Buffer.concat(pendingChunks, pendingLen).toString('utf8');
      processTranscriptLine(finalState, tailLine);
      parsed = buildParsedSnapshot(finalState, sessionId, false);
    } else {
      parsed = buildParsedSnapshot(state, sessionId, true);
    }

    if (parsedTranscriptCache.has(transcriptPath)) {
      parsedTranscriptCache.delete(transcriptPath);
    } else if (parsedTranscriptCache.size >= MAX_PARSE_CACHE_ENTRIES) {
      const oldest = parsedTranscriptCache.keys().next().value;
      parsedTranscriptCache.delete(oldest);
    }

    parsedTranscriptCache.set(transcriptPath, {
      stamp,
      size: st.size,
      ino: st.ino || 0,
      prefixLen: prefix.prefixLen,
      prefixHex: prefix.prefixHex,
      commitOffset,
      committedState: state,
      parsed,
    });
    return parsed;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function resetTranscriptParserCacheForTest() {
  parsedTranscriptCache.clear();
  parserStats.cacheHits = 0;
  parserStats.incrementalReads = 0;
  parserStats.fullReads = 0;
  parserStats.bytesRead = 0;
}

export function getTranscriptParserStatsForTest() {
  return { ...parserStats };
}
