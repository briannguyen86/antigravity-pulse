import { getRuntimePaths, normalizeLanguage } from './config.mjs';
import { getHandoffStrings } from './i18n-backend.mjs';
import {
  findTranscriptPath,
  parseTranscriptFile,
  readAnnotationTitle,
  truncateText,
} from './transcript-parser.mjs';

const FILE_TOOL_RE = /^(?:read_file|edit_file|write_file|view_file|replace_file_content|write_to_file)$/i;

export function buildSmartHandoff(conversationId, options = {}) {
  const paths = options.paths || getRuntimePaths();
  const lang = normalizeLanguage(options.language, 'vi');
  const L = getHandoffStrings(lang);
  const found = findTranscriptPath(conversationId, paths);
  if (!found) {
    return { error: 'no-transcript', session_id: conversationId };
  }

  const parsed = parseTranscriptFile(found.path, conversationId, `${found.mtimeMs}:${found.size}`);
  if (!parsed) {
    return { error: 'no-transcript', session_id: conversationId };
  }

  const title = readAnnotationTitle(conversationId, paths) || parsed.prompt_title || `Session ${conversationId.slice(0, 8)}`;
  const turns = parsed.turns || [];
  const firstTurn = turns[0]?.text || parsed.prompt_title || '';
  const recentTurns = turns.slice(-3).map((t) => `#${t.turn_index}: ${truncateText(t.text, 180)}`);

  const touchedTargets = [];
  const seenTargets = new Set();
  let lastPreview = '';
  let lastError = '';
  let currentContext = 0;

  for (const st of parsed.steps || []) {
    if (st.input_tokens > 0) currentContext = st.input_tokens;
    if (st.preview && st.type !== 'USER_INPUT') {
      lastPreview = st.preview;
    }
    if (st.error) lastError = st.error;

    for (const td of st.tool_details || []) {
      const label = td.summary
        ? (FILE_TOOL_RE.test(td.name) ? td.summary : `${td.name}: ${truncateText(td.summary, 48)}`)
        : td.name;
      if (!label || seenTargets.has(label)) continue;
      seenTargets.add(label);
      touchedTargets.push(label);
    }
  }

  const targetSlice = touchedTargets.slice(-10);
  const lines = [];

  lines.push(L.header(truncateText(title, 80), conversationId.slice(0, 8)));
  if (firstTurn) lines.push(L.goal(truncateText(firstTurn, 240)));
  if (recentTurns.length > 1) lines.push(L.recentReqs(recentTurns.join('\n  ')));
  else if (parsed.last_prompt) lines.push(L.latestReq(truncateText(parsed.last_prompt, 220)));
  if (targetSlice.length > 0) lines.push(L.touched(targetSlice.join(', ')));
  if (lastPreview) lines.push(L.latestState(truncateText(lastPreview, 280)));
  if (lastError) lines.push(L.openError(truncateText(lastError, 180)));
  lines.push(L.closing);

  const prompt = lines.join('\n');
  const estimatedTokens = Math.max(1, Math.ceil(Buffer.byteLength(prompt, 'utf8') / 3.2));

  return {
    session_id: conversationId,
    title: truncateText(title, 80),
    new_title: L.newTitle(truncateText(title, 54)),
    prompt,
    estimated_tokens: estimatedTokens,
    current_context: currentContext,
    estimated_savings_tokens: Math.max(0, currentContext - estimatedTokens),
  };
}
