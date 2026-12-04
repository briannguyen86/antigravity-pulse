import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import {
  analyzeCostTrend,
  analyzeOptimum,
  buildSessionReport,
} from '../backend/session-analytics.mjs';

test('analyzeOptimum returns wait state on short sessions and degrades as context bloats', () => {
  const shortSteps = [
    { step_index: 1, input_tokens: 10000, cached_tokens: 0, uncached_input_tokens: 10000, cost: 0.03 },
    { step_index: 2, input_tokens: 12000, cached_tokens: 10000, uncached_input_tokens: 2000, cost: 0.01 },
  ];
  const early = analyzeOptimum(shortSteps, 12000, 50, 1, { language: 'vi' });
  assert.equal(early.state, 'wait');
  assert.equal(early.score, 100);

  const bloatedSteps = Array.from({ length: 12 }, (_, i) => ({
    step_index: i + 1,
    input_tokens: 195000 + i * 2000,
    cached_tokens: 50000,
    uncached_input_tokens: 145000,
    cost: 0.55,
  }));
  const bloated = analyzeOptimum(bloatedSteps, 217000, 25, 4, { language: 'en' });
  assert.equal(bloated.state, 'new');
  assert.ok(bloated.score < 25);
  assert.match(bloated.reason, /exceeded 200\.0K/i);
});

test('analyzeCostTrend detects upward cost slope', () => {
  const rising = [
    { cost: 0.01 },
    { cost: 0.015 },
    { cost: 0.02 },
    { cost: 0.05 },
    { cost: 0.08 },
    { cost: 0.12 },
  ];
  const trend = analyzeCostTrend(rising, 'vi');
  assert.equal(trend.trend_state, 'up_fast');
  assert.ok(trend.slope_per_step > 0);
  assert.ok(trend.half_change_pct > 25);
});

test('buildSessionReport merges transcript.jsonl with live RPC trajectory timing & TTFT', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-sa-'));
  try {
    const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const logsDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-03T04:00:00Z',
          content: '<USER_REQUEST>Build pulse plugin</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-medium',
          input_tokens: 10000,
          cache_read_tokens: 0,
          output_tokens: 400,
          created_at: '2026-12-03T04:00:00Z',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-medium',
          input_tokens: 2000,
          cache_read_tokens: 10000,
          output_tokens: 600,
          created_at: '2026-12-03T04:00:10Z',
        }),
      ].join('\n'),
      'utf8'
    );

    const mockRpcTrajectory = {
      status: 'CASCADE_RUN_STATUS_IDLE',
      trajectory: {
        steps: [
          {
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              sourceTrajectoryStepInfo: { stepIndex: 1 },
              createdAt: '2026-12-03T04:00:00.000000000Z',
              finishedGeneratingAt: '2026-12-03T04:00:05.000000000Z',
              modelUsage: { model: 'MODEL_PLACEHOLDER_M533', outputTokens: '400', thinkingOutputTokens: '250', responseOutputTokens: '150' },
            },
          },
          {
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              sourceTrajectoryStepInfo: { stepIndex: 2 },
              createdAt: '2026-12-03T04:00:10.000000000Z',
              finishedGeneratingAt: '2026-12-03T04:00:16.000000000Z',
              modelUsage: { model: 'MODEL_PLACEHOLDER_M533', outputTokens: '600', thinkingOutputTokens: '300', responseOutputTokens: '300' },
            },
          },
        ],
        generatorMetadata: [
          {
            stepIndices: [1],
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M533',
              responseModel: 'gemini-4-neon',
              modelDisplayName: 'Gemini 4 Neon (Medium)',
              timeToFirstToken: '1.250000000s',
              chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 12000, maxContextTokens: 512000 } },
            },
          },
          {
            stepIndices: [2],
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M533',
              responseModel: 'gemini-4-neon',
              modelDisplayName: 'Gemini 4 Neon (Medium)',
              timeToFirstToken: '0.750000000s',
              chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 13000, maxContextTokens: 512000 } },
            },
          },
        ],
      },
    };

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const report = buildSessionReport(cid, {
      paths,
      settings: { language: 'vi', usdToVnd: 25500 },
      rpcTrajectory: mockRpcTrajectory,
    });

    assert.equal(report.session_id, cid);
    assert.equal(report.totals.uncached_input_tokens, 12000);
    assert.equal(report.totals.cached_tokens, 10000);
    assert.equal(report.totals.output_tokens, 1000);
    assert.equal(report.totals.thinking_tokens, 550);
    assert.equal(report.totals.model_max_context, 512000);
    assert.equal(report.totals.ctx_crit, 384000);
    assert.equal(report.speed_stats.has_live_timing, true);
    assert.equal(report.speed_stats.avg_tok_per_sec, 90); // (400/5=80 + 600/6=100)/2 = 90
    assert.equal(report.speed_stats.avg_ttft_sec, 1); // (1.25 + 0.75)/2 = 1.0
    assert.equal(report.steps[0].tok_per_sec, 80);
    assert.equal(report.steps[1].tok_per_sec, 100);
    assert.ok(report.totals.total_cost > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
