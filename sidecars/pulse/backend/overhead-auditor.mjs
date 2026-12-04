import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getRuntimePaths, loadJson, normalizeLanguage } from './config.mjs';
import { getAuditStrings } from './i18n-backend.mjs';
import { buildContextBreakdown, indexRpcTrajectory } from './session-analytics.mjs';

const EST_BYTES_PER_TOKEN = 3.5;
const EST_TOKENS_PER_MCP_SERVER = 180;

function estTokensFromBytes(bytes) {
  const b = Number(bytes || 0);
  return b > 0 ? Math.max(1, Math.ceil(b / EST_BYTES_PER_TOKEN)) : 0;
}

function readSkillFrontmatterBytes(skillMdPath) {
  try {
    const raw = readFileSync(skillMdPath, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) return Buffer.byteLength(fm[1], 'utf8');
    return Math.min(240, Buffer.byteLength(raw, 'utf8'));
  } catch {
    return 0;
  }
}

function safeFileSize(filePath) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    return st && st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function readMcpServerNamesOnly(mcpJsonPath) {
  const parsed = loadJson(mcpJsonPath, null);
  const servers = parsed?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  // Strictly extract server names and disabled flag only; never read env/headers/secrets.
  return Object.entries(servers).map(([name, cfg]) => ({
    name: String(name),
    disabled: Boolean(cfg && typeof cfg === 'object' && cfg.disabled === true),
  }));
}

function listSubdirs(dir) {
  if (!dir || !existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

export function auditStaticOverhead(options = {}) {
  const paths = options.paths || getRuntimePaths();
  const lang = normalizeLanguage(options.language, 'vi');
  const L = getAuditStrings(lang);
  const configDir = paths.configDir || join(paths.geminiDir, 'config');

  const globalCfg = loadJson(join(configDir, 'config.json'), {});
  const cfgPlugins = globalCfg?.plugins && typeof globalCfg.plugins === 'object' ? globalCfg.plugins : {};

  // 1. Scan installed plugins
  const pluginsDir = join(configDir, 'plugins');
  const plugins = [];
  let tokenSaverSkillReady = false;

  for (const dirName of listSubdirs(pluginsDir)) {
    const pDir = join(pluginsDir, dirName);
    const manifest = loadJson(join(pDir, 'plugin.json'), null);
    if (!manifest) continue;

    const pluginName = String(manifest.name || dirName);
    const displayName = String(manifest.displayName || pluginName);
    const explicitCfg = cfgPlugins[dirName] || cfgPlugins[pluginName];
    const enabled = explicitCfg && typeof explicitCfg.enabled === 'boolean'
      ? explicitCfg.enabled
      : manifest.disabled !== true;

    let skillCount = 0;
    let skillBytes = 0;
    const skillsSubdir = join(pDir, 'skills');
    for (const sk of listSubdirs(skillsSubdir)) {
      const skFile = join(skillsSubdir, sk, 'SKILL.md');
      if (!existsSync(skFile)) continue;
      skillCount += 1;
      skillBytes += readSkillFrontmatterBytes(skFile);
      if (dirName === 'antigravity-pulse' && sk === 'token-saver') {
        tokenSaverSkillReady = true;
      }
    }

    let rulesCount = 0;
    let rulesBytes = 0;
    const rulesSubdir = join(pDir, 'rules');
    if (existsSync(rulesSubdir)) {
      try {
        for (const f of readdirSync(rulesSubdir)) {
          if (!/\.md$/i.test(f)) continue;
          const sz = safeFileSize(join(rulesSubdir, f));
          if (sz > 0) {
            rulesCount += 1;
            rulesBytes += sz;
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }

    let agentsCount = 0;
    let agentsBytes = 0;
    const agentsSubdir = join(pDir, 'agents');
    if (existsSync(agentsSubdir)) {
      try {
        for (const f of readdirSync(agentsSubdir)) {
          if (!/\.md$/i.test(f)) continue;
          const sz = safeFileSize(join(agentsSubdir, f));
          if (sz > 0) {
            agentsCount += 1;
            agentsBytes += Math.min(400, sz);
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }

    const mcpServers = readMcpServerNamesOnly(join(pDir, 'mcp_config.json'));
    const activeMcpCount = mcpServers.filter((s) => !s.disabled).length;
    const descBytes = Buffer.byteLength(String(manifest.description || ''), 'utf8');
    const estimatedTokens =
      estTokensFromBytes(descBytes + skillBytes + rulesBytes + agentsBytes) +
      activeMcpCount * EST_TOKENS_PER_MCP_SERVER;

    plugins.push({
      dir: dirName,
      name: pluginName,
      display_name: displayName,
      enabled,
      is_self: dirName === 'antigravity-pulse',
      skills_count: skillCount,
      rules_count: rulesCount,
      agents_count: agentsCount,
      mcp_count: activeMcpCount,
      mcp_names: mcpServers.map((s) => s.name),
      estimated_tokens: estimatedTokens,
    });
  }

  plugins.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.estimated_tokens - a.estimated_tokens);

  // 2. Scan standalone skills
  const standaloneSkillsDir = join(configDir, 'skills');
  let standaloneSkillsCount = 0;
  let standaloneSkillsBytes = 0;
  for (const sk of listSubdirs(standaloneSkillsDir)) {
    const skFile = join(standaloneSkillsDir, sk, 'SKILL.md');
    if (!existsSync(skFile)) continue;
    standaloneSkillsCount += 1;
    standaloneSkillsBytes += readSkillFrontmatterBytes(skFile);
    if (sk === 'token-saver') tokenSaverSkillReady = true;
  }

  // 3. Global rules (GEMINI.md / AGENTS.md / config/rules/*.md)
  let globalRulesBytes = 0;
  const globalRuleFiles = [];
  for (const fileName of ['GEMINI.md', 'AGENTS.md']) {
    const full = join(configDir, fileName);
    const sz = safeFileSize(full);
    if (sz > 0) {
      globalRulesBytes += sz;
      globalRuleFiles.push({ name: fileName, bytes: sz, tokens: estTokensFromBytes(sz) });
    }
  }
  const globalRulesDir = join(configDir, 'rules');
  if (existsSync(globalRulesDir)) {
    try {
      for (const f of readdirSync(globalRulesDir)) {
        if (!/\.md$/i.test(f)) continue;
        const sz = safeFileSize(join(globalRulesDir, f));
        if (sz > 0) {
          globalRulesBytes += sz;
          globalRuleFiles.push({ name: `rules/${f}`, bytes: sz, tokens: estTokensFromBytes(sz) });
        }
      }
    } catch {
      // ignore
    }
  }

  // 4. Global MCP configs (names only)
  const globalMcpServers = [
    ...readMcpServerNamesOnly(join(paths.antigravityDir, 'mcp_config.json')),
    ...readMcpServerNamesOnly(join(configDir, 'mcp_config.json')),
  ];
  const activeGlobalMcp = globalMcpServers.filter((s) => !s.disabled);

  const enabledPlugins = plugins.filter((p) => p.enabled);
  const pluginsEstTokens = enabledPlugins.reduce((acc, p) => acc + p.estimated_tokens, 0);
  const standaloneSkillsEstTokens = estTokensFromBytes(standaloneSkillsBytes);
  const globalRulesEstTokens = estTokensFromBytes(globalRulesBytes);
  const globalMcpEstTokens = activeGlobalMcp.length * EST_TOKENS_PER_MCP_SERVER;
  const totalDiskEstTokens = pluginsEstTokens + standaloneSkillsEstTokens + globalRulesEstTokens + globalMcpEstTokens;

  // 5. Optional live RPC context breakdown
  const rpcIndex = options.rpcTrajectory ? indexRpcTrajectory(options.rpcTrajectory) : null;
  const liveBreakdown = rpcIndex ? buildContextBreakdown(rpcIndex.latestContext) : null;

  const recommendations = [];
  const heavyPlugins = enabledPlugins.filter((p) => !p.is_self && p.estimated_tokens >= 600).slice(0, 3);
  if (heavyPlugins.length > 0) {
    const names = heavyPlugins.map((p) => `${p.display_name} (~${p.estimated_tokens} tok)`).join(', ');
    recommendations.push({
      severity: 'info',
      text: L.heavyPlugins(names),
    });
  }
  const totalMcpCount = activeGlobalMcp.length + enabledPlugins.reduce((acc, p) => acc + p.mcp_count, 0);
  if (totalMcpCount >= 3) {
    recommendations.push({
      severity: 'info',
      text: L.activeMcp(totalMcpCount),
    });
  }
  if (globalRulesEstTokens >= 1500) {
    recommendations.push({
      severity: 'info',
      text: L.globalRules(globalRulesEstTokens),
    });
  }

  return {
    live_static_tokens: liveBreakdown?.static_overhead_tokens ?? null,
    live_groups: liveBreakdown?.groups ?? null,
    disk_estimated_tokens: totalDiskEstTokens,
    breakdown: {
      enabled_plugins_tokens: pluginsEstTokens,
      standalone_skills_count: standaloneSkillsCount,
      standalone_skills_tokens: standaloneSkillsEstTokens,
      global_rules_tokens: globalRulesEstTokens,
      global_rules_files: globalRuleFiles,
      active_global_mcp_count: activeGlobalMcp.length,
      global_mcp_names: activeGlobalMcp.map((s) => s.name),
      global_mcp_tokens: globalMcpEstTokens,
    },
    plugins,
    token_saver_skill_ready: tokenSaverSkillReady,
    recommendations,
    updated_at: new Date().toISOString(),
  };
}
