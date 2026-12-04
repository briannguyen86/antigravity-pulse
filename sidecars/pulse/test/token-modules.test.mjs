import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { buildSmartHandoff } from '../backend/handoff-builder.mjs';
import { auditStaticOverhead } from '../backend/overhead-auditor.mjs';
import {
  buildBloatCulprits,
  buildContextBreakdown,
  buildEfficiencyStats,
  buildSessionReport,
} from '../backend/session-analytics.mjs';

test('Module 1 & 4: buildContextBreakdown, buildBloatCulprits, and buildEfficiencyStats flag static overhead, cache resets, and thinking share', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-tm-'));
  try {
    const cid = '55555555-6666-7777-8888-999999999999';
    const logsDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-03T11:00:00Z',
          content: '<USER_REQUEST>Refactor auth guard and trim bloat</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 42000,
          cache_read_tokens: 4000,
          output_tokens: 4000,
          created_at: '2026-12-03T11:00:05Z',
          tool_calls: [{ name: 'read_file', path: 'src/auth.ts' }],
          error: 'AssertionError: expected true to be false',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 4000,
          cache_read_tokens: 46000,
          output_tokens: 2000,
          created_at: '2026-12-03T11:00:12Z',
          preview: 'Updated guard helper in src/auth.ts',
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
              createdAt: '2026-12-03T11:00:00Z',
              finishedGeneratingAt: '2026-12-03T11:00:04Z',
              modelUsage: {
                model: 'gemini-4-neon-high',
                outputTokens: '4000',
                thinkingOutputTokens: '3400',
                responseOutputTokens: '600',
              },
            },
          },
          {
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              sourceTrajectoryStepInfo: { stepIndex: 2 },
              createdAt: '2026-12-03T11:00:10Z',
              finishedGeneratingAt: '2026-12-03T11:00:12Z',
              modelUsage: {
                model: 'gemini-4-neon-high',
                outputTokens: '2000',
                thinkingOutputTokens: '1200',
                responseOutputTokens: '800',
              },
            },
          },
        ],
        generatorMetadata: [
          {
            stepIndices: [1, 2],
            chatModel: {
              model: 'gemini-4-neon-high',
              chatStartMetadata: {
                contextWindowMetadata: {
                  estimatedTokensUsed: 52000,
                  maxContextTokens: 1000000,
                  tokenBreakdown: {
                    groups: [
                      { type: 'Plugins', numTokens: 12000, children: [{ name: 'antigravity-pulse', numTokens: 12000 }] },
                      { type: 'Skills', numTokens: 8000 },
                      { type: 'Rules', numTokens: 6000 },
                      { type: 'Mcp Tools', numTokens: 3000 },
                      { type: 'Chat Messages', numTokens: 23000 },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    };

    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const report = buildSessionReport(cid, {
      paths,
      settings: { language: 'en' },
      rpcTrajectory: mockRpcTrajectory,
    });

    assert.equal(report.context_breakdown.static_overhead_tokens, 29000);
    assert.equal(report.context_breakdown.dynamic_chat_tokens, 23000);
    assert.equal(report.context_breakdown.groups.length, 5);
    assert.equal(report.bloat_culprits.length, 2);
    assert.equal(report.bloat_culprits[0].step_index, 1);
    assert.equal(report.bloat_culprits[0].is_cache_reset, true);

    assert.equal(report.efficiency_stats.cache_miss_steps, 1);
    assert.ok(report.efficiency_stats.thinking_share_pct > 70);
    const hintCodes = report.efficiency_stats.advisor_hints.map((h) => h.code);
    assert.ok(hintCodes.includes('cache_reset'));
    assert.ok(hintCodes.includes('thinking'));
    assert.ok(hintCodes.includes('static_overhead'));

    // Direct helper null-safety checks
    assert.equal(buildContextBreakdown(null), null);
    assert.deepEqual(buildBloatCulprits([]), []);
    const emptyEff = buildEfficiencyStats({ tokenSteps: [], totals: {} });
    assert.equal(emptyEff.thinking_share_pct, 0);

    // Module 2: Smart Handoff (VI & EN)
    const handoffEn = buildSmartHandoff(cid, { paths, language: 'en' });
    assert.equal(handoffEn.session_id, cid);
    assert.match(handoffEn.prompt, /Refactor auth guard and trim bloat/);
    assert.match(handoffEn.prompt, /src\/auth\.ts|AssertionError/);
    assert.ok(handoffEn.estimated_tokens < 400);
    assert.ok(handoffEn.estimated_savings_tokens > 40_000);

    const handoffVi = buildSmartHandoff(cid, { paths, language: 'vi' });
    assert.match(handoffVi.new_title, /^Tiếp nối:/);
    assert.match(handoffVi.prompt, /Mục tiêu ban đầu:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Module 3 & 5: auditStaticOverhead measures plugins, rules, skills, and MCP names without leaking secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-audit-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const configDir = paths.configDir;

    mkdirSync(join(configDir, 'plugins', 'antigravity-pulse', 'skills', 'token-saver'), { recursive: true });
    mkdirSync(join(configDir, 'plugins', 'disabled-plugin'), { recursive: true });
    mkdirSync(join(configDir, 'skills', 'helper-skill'), { recursive: true });
    mkdirSync(join(configDir, 'rules'), { recursive: true });
    mkdirSync(paths.antigravityDir, { recursive: true });

    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ plugins: { 'disabled-plugin': { enabled: false } } }),
      'utf8'
    );
    writeFileSync(
      join(configDir, 'plugins', 'antigravity-pulse', 'plugin.json'),
      JSON.stringify({ name: 'antigravity-pulse', displayName: 'Antigravity Pulse', description: 'Token analytics' }),
      'utf8'
    );
    writeFileSync(
      join(configDir, 'plugins', 'antigravity-pulse', 'skills', 'token-saver', 'SKILL.md'),
      '---\nname: token-saver\ndescription: Compress token usage on routine edits.\n---\n# Body\nLong body ignored by frontmatter check.\n',
      'utf8'
    );
    writeFileSync(
      join(configDir, 'plugins', 'disabled-plugin', 'plugin.json'),
      JSON.stringify({ name: 'disabled-plugin', description: 'Heavy disabled plugin' }),
      'utf8'
    );
    writeFileSync(
      join(configDir, 'skills', 'helper-skill', 'SKILL.md'),
      '---\nname: helper-skill\ndescription: Quick helper.\n---\nBody',
      'utf8'
    );
    writeFileSync(join(configDir, 'GEMINI.md'), '# Global rules\n'.repeat(400), 'utf8');
    writeFileSync(join(configDir, 'rules', 'extra.md'), '# Extra rule\nKeep short.', 'utf8');

    // Secret-bearing MCP config — audit MUST extract only server name + disabled flag!
    const fakeSecret = 'TOP_SECRET_PAT_VALUE_DO_NOT_LEAK';
    writeFileSync(
      join(paths.antigravityDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', env: { GITHUB_PERSONAL_ACCESS_TOKEN: fakeSecret }, disabled: false },
          figma: { command: 'npx', headers: { Authorization: `Bearer ${fakeSecret}` }, disabled: true },
        },
      }),
      'utf8'
    );

    const audit = auditStaticOverhead({ paths, language: 'vi' });
    assert.equal(audit.token_saver_skill_ready, true);
    assert.equal(audit.breakdown.standalone_skills_count, 1);
    assert.equal(audit.breakdown.active_global_mcp_count, 1);
    assert.deepEqual(audit.breakdown.global_mcp_names, ['github']);
    assert.equal(audit.plugins.length, 2);
    assert.equal(audit.plugins.find((p) => p.dir === 'disabled-plugin').enabled, false);
    assert.ok(audit.breakdown.global_rules_tokens > 1000);
    assert.ok(audit.disk_estimated_tokens > 1000);

    // Verify no secret leaked anywhere in the serialized JSON
    assert.equal(JSON.stringify(audit).includes(fakeSecret), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
