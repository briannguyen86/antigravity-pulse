import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractToolDetails,
  extractUserPromptText,
  findTranscriptPath,
  parseTranscriptFile,
  readAnnotationTitle,
} from '../backend/transcript-parser.mjs';
import { getRuntimePaths } from '../backend/config.mjs';

test('extractUserPromptText extracts inner USER_REQUEST content', () => {
  const raw = '<USER_REQUEST>\nXin chào   Antigravity\n</USER_REQUEST>';
  assert.equal(extractUserPromptText(raw), 'Xin chào Antigravity');
  assert.equal(extractUserPromptText('plain message'), 'plain message');
});

test('extractToolDetails summarizes tool args safely', () => {
  const tools = extractToolDetails([
    { name: 'run_command', args: { toolSummary: 'Run unit tests', CommandLine: 'npm test' } },
    { name: 'read_file', args: { Path: 'C:\\repo\\src\\index.js' } },
    { name: 'call_mcp_tool', args: { ServerName: 'github', ToolName: 'get_issue' } },
  ]);
  assert.equal(tools.length, 3);
  assert.deepEqual(tools[0], { name: 'run_command', summary: 'Run unit tests' });
  assert.deepEqual(tools[1], { name: 'read_file', summary: 'index.js' });
  assert.deepEqual(tools[2], { name: 'call_mcp_tool', summary: 'github.get_issue' });
});

test('parseTranscriptFile parses steps, turns, tokens, and ignores broken trailing lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-tp-'));
  try {
    const cid = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'logs');
    const annDir = join(root, 'antigravity', 'annotations');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(annDir, { recursive: true });

    writeFileSync(join(annDir, `${cid}.pbtxt`), 'title: "Kiểm thử \\"Transcript\\""\n', 'utf8');
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-03T04:00:00Z',
        content: '<USER_REQUEST>Phân tích mã nguồn</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-medium',
        input_tokens: 10000,
        cache_read_tokens: 20000,
        output_tokens: 500,
        created_at: '2026-12-03T04:00:05Z',
        tool_calls: [{ name: 'read_file', args: { Path: '/a/b/main.mjs' } }],
      }),
      '{"corrupted_partial_line": ',
    ];
    writeFileSync(transcriptFile, lines.join('\n'), 'utf8');

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const found = findTranscriptPath(cid, paths);
    assert.ok(found);
    assert.equal(found.source, 'Desktop');
    assert.equal(readAnnotationTitle(cid, paths), 'Kiểm thử "Transcript"');

    const parsed = parseTranscriptFile(found.path, cid);
    assert.equal(parsed.user_turn_count, 1);
    assert.equal(parsed.tool_call_count, 1);
    assert.equal(parsed.prompt_title, 'Phân tích mã nguồn');
    assert.equal(parsed.steps.length, 2);
    assert.equal(parsed.steps[1].input_tokens, 30000);
    assert.equal(parsed.steps[1].uncached_input_tokens, 10000);
    assert.equal(parsed.steps[1].cached_tokens, 20000);
    assert.equal(parsed.steps[1].cache_hit_rate, 66.7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
