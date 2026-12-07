import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths } from '../backend/config.mjs';
import { auditStaticOverhead, resolveConfigShortcutTarget } from '../backend/overhead-auditor.mjs';
import { handleApiRoute } from '../backend/router.mjs';

test('resolveConfigShortcutTarget enforces strict 4-target whitelist', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-sc-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    assert.equal(resolveConfigShortcutTarget('plugins', paths).target, 'plugins');
    assert.equal(resolveConfigShortcutTarget('mcp', paths).target, 'mcp');
    assert.equal(resolveConfigShortcutTarget('skills', paths).target, 'skills');
    assert.equal(resolveConfigShortcutTarget('rules', paths).target, 'rules');

    assert.equal(resolveConfigShortcutTarget('../secret', paths), null);
    assert.equal(resolveConfigShortcutTarget('C:/Windows/System32', paths), null);
    assert.equal(resolveConfigShortcutTarget('', paths), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Optimize toggles: toggle-plugin, toggle-mcp (preserving secrets & deduping symlinks), and open-shortcut', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-opt-toggle-'));
  try {
    const paths = getRuntimePaths({ ANTIGRAVITY_GEMINI_DIR: root });
    const configDir = paths.configDir;
    const pluginsDir = join(configDir, 'plugins');
    mkdirSync(join(pluginsDir, 'antigravity-pulse'), { recursive: true });
    mkdirSync(join(pluginsDir, 'heavy-plugin', 'skills', 'heavy-skill'), { recursive: true });
    mkdirSync(join(configDir, 'skills', 'custom-skill'), { recursive: true });
    mkdirSync(paths.antigravityDir, { recursive: true });

    writeFileSync(join(pluginsDir, 'antigravity-pulse', 'plugin.json'), JSON.stringify({
      name: 'antigravity-pulse',
      displayName: 'Antigravity Pulse',
    }));
    writeFileSync(join(pluginsDir, 'heavy-plugin', 'plugin.json'), JSON.stringify({
      name: 'heavy-plugin',
      displayName: 'Heavy Plugin',
      description: 'D'.repeat(700),
    }));
    writeFileSync(
      join(pluginsDir, 'heavy-plugin', 'skills', 'heavy-skill', 'SKILL.md'),
      '---\nname: heavy-skill\ndescription: Heavy sample skill\n---\nBody\n'
    );
    writeFileSync(
      join(configDir, 'skills', 'custom-skill', 'SKILL.md'),
      '---\nname: custom-skill\n---\n'
    );
    writeFileSync(join(configDir, 'GEMINI.md'), '# Global rules\n');

    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      plugins: {
        'antigravity-pulse': { enabled: true },
        'heavy-plugin': { enabled: true, installedFrom: { id: 'demo/heavy', version: '1.0.0' } },
      },
      userSettings: { theme: 'dark' },
    }, null, 2));

    const configMcpPath = join(configDir, 'mcp_config.json');
    writeFileSync(configMcpPath, JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', 'gh-mcp'], env: { GITHUB_TOKEN: 'super-secret-token-value' } },
        playwright: { command: 'npx', args: ['-y', 'pw-mcp'], disabled: true },
      },
    }, null, 2));

    // Create a symlink antigravity/mcp_config.json -> config/mcp_config.json when platform allows
    try {
      symlinkSync(configMcpPath, join(paths.antigravityDir, 'mcp_config.json'));
    } catch {
      // ignore if Windows developer mode / symlink permission is unavailable
    }

    // 1. Audit dedupes symlinked mcp_config, exposes both enabled & disabled servers, never leaks env secrets
    const initial = auditStaticOverhead({ paths, language: 'vi' });
    assert.equal(initial.breakdown.active_global_mcp_count, 1);
    assert.deepEqual(initial.breakdown.global_mcp_names, ['github']);
    assert.deepEqual(initial.breakdown.global_mcp_servers, [
      { name: 'github', enabled: true },
      { name: 'playwright', enabled: false },
    ]);
    assert.equal(JSON.stringify(initial).includes('super-secret-token-value'), false);

    // 2. Self-protection: cannot disable antigravity-pulse
    const selfDisable = await handleApiRoute('/api/audit/toggle-plugin', 'POST', {
      plugin: 'antigravity-pulse',
      enabled: false,
    }, { paths, mode: 'ide-webview' });
    assert.equal(selfDisable.status, 400);
    assert.equal(selfDisable.body.error, 'cannot-disable-self');

    // 3. Disable heavy-plugin -> updates config.json, preserves metadata, lowers disk_estimated_tokens
    const offPlugin = await handleApiRoute('/api/audit/toggle-plugin', 'POST', {
      plugin: 'heavy-plugin',
      enabled: false,
    }, { paths, mode: 'ide-webview' });
    assert.equal(offPlugin.status, 200);
    assert.equal(offPlugin.body.enabled, false);
    assert.ok(offPlugin.body.audit.disk_estimated_tokens < initial.disk_estimated_tokens);

    const diskCfg = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.equal(diskCfg.plugins['heavy-plugin'].enabled, false);
    assert.equal(diskCfg.plugins['heavy-plugin'].installedFrom.version, '1.0.0');
    assert.equal(diskCfg.userSettings.theme, 'dark');

    // 4. Enable heavy-plugin back
    const onPlugin = await handleApiRoute('/api/audit/toggle-plugin', 'POST', {
      plugin: 'heavy-plugin',
      enabled: true,
    }, { paths, mode: 'ide-webview' });
    assert.equal(onPlugin.status, 200);
    assert.equal(onPlugin.body.audit.disk_estimated_tokens, initial.disk_estimated_tokens);

    // 5. Toggle MCP servers: disable github, enable playwright, preserve env secrets & never return them
    const offMcp = await handleApiRoute('/api/audit/toggle-mcp', 'POST', {
      server: 'github',
      enabled: false,
    }, { paths, mode: 'ide-webview' });
    assert.equal(offMcp.status, 200);
    assert.equal(offMcp.body.audit.breakdown.active_global_mcp_count, 0);
    assert.equal(JSON.stringify(offMcp.body).includes('super-secret-token-value'), false);

    const onMcp = await handleApiRoute('/api/audit/toggle-mcp', 'POST', {
      server: 'playwright',
      enabled: true,
    }, { paths, mode: 'ide-webview' });
    assert.equal(onMcp.status, 200);
    assert.equal(onMcp.body.audit.breakdown.active_global_mcp_count, 1);
    assert.deepEqual(onMcp.body.audit.breakdown.global_mcp_names, ['playwright']);

    const diskMcp = JSON.parse(readFileSync(configMcpPath, 'utf8'));
    assert.equal(diskMcp.mcpServers.github.disabled, true);
    assert.equal(diskMcp.mcpServers.github.env.GITHUB_TOKEN, 'super-secret-token-value');
    assert.equal('disabled' in diskMcp.mcpServers.playwright, false);

    // Unknown MCP -> 404
    const missingMcp = await handleApiRoute('/api/audit/toggle-mcp', 'POST', {
      server: 'nonexistent',
      enabled: true,
    }, { paths, mode: 'ide-webview' });
    assert.equal(missingMcp.status, 404);

    // 6. open-shortcut whitelist validation in ide-webview mode
    const scOk = await handleApiRoute('/api/audit/open-shortcut', 'POST', { target: 'skills' }, { paths, mode: 'ide-webview' });
    assert.equal(scOk.status, 200);
    assert.equal(scOk.body.target, 'skills');

    const scBad = await handleApiRoute('/api/audit/open-shortcut', 'POST', { target: '../config.json' }, { paths, mode: 'ide-webview' });
    assert.equal(scBad.status, 400);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
