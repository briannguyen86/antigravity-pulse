#!/usr/bin/env node
/**
 * Pulse CLI — token-lean interface for agents.
 * Prints SHORT text (never the multi-hundred-KB raw reports), so a model can
 * decide the next step without reading unnecessary data.
 *
 *   node pulse-cli.mjs digest [--lang vi|en|zh|ja|ko|es] [--en] [--json] [--conversation <uuid>]
 *   node pulse-cli.mjs top [N]            # N most expensive steps
 *   node pulse-cli.mjs quota              # quota pools + burn-rate forecast
 *   node pulse-cli.mjs budget             # daily / monthly budget status
 *   node pulse-cli.mjs accounts           # list live hubs/accounts (masked)
 *   node pulse-cli.mjs use <hubId|auto>   # switch account/hub
 *   node pulse-cli.mjs audit              # static overhead, top contributors
 *   node pulse-cli.mjs handoff            # <500-token handoff prompt
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSystemLanguage, getRuntimePaths, normalizeLanguage } from '../backend/config.mjs';
import { formatCompactDuration } from '../backend/i18n-backend.mjs';
import { handleApiRoute } from '../backend/router.mjs';

const __filename = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const out = { cmd: 'digest', rest: [], lang: '', json: false, conversation: '' };
  const items = [...argv];
  if (items[0] && !items[0].startsWith('-')) out.cmd = items.shift();
  while (items.length) {
    const a = items.shift();
    if (a === '--en') out.lang = 'en';
    else if (a === '--lang') out.lang = String(items.shift() || '');
    else if (a.startsWith('--lang=')) out.lang = a.slice(7);
    else if (a === '--json') out.json = true;
    else if (a === '--conversation') out.conversation = String(items.shift() || '');
    else out.rest.push(a);
  }
  return out;
}

async function call(path, method, data, ctx) {
  const res = await handleApiRoute(path, method, data, ctx);
  if (!res) throw new Error(`Route not found: ${path}`);
  return res.body ?? res.rawBody;
}

export async function runCli(argv = process.argv.slice(2), io = { log: console.log }) {
  const args = parseArgs(argv);
  const paths = getRuntimePaths();
  const ctx = { paths, mode: 'standalone' };
  const savedLang = (await call('/api/settings', 'GET', {}, ctx))?.language || detectSystemLanguage();
  const lang = args.lang ? normalizeLanguage(args.lang, savedLang) : savedLang;
  const conv = args.conversation ? { conversationId: args.conversation } : { fallbackLatest: '1' };

  if (args.cmd === 'digest' || args.cmd === 'top') {
    // ONE call to the server-side digest: the multi-hundred-KB session/quota/audit payloads never leave the process.
    const query = { ...conv, lang, ...(args.cmd === 'top' ? { top: String(Number(args.rest[0]) || 5) } : {}) };
    const d = await call('/api/digest', 'GET', query, ctx);
    if (args.cmd === 'top') {
      const rows = d.top_steps || [];
      if (args.json) return io.log(JSON.stringify(rows));
      return io.log(rows.length
        ? rows.map((r) => `#${r.step} $${r.cost_usd} in+${r.uncached_in} out ${r.out} cache ${r.cache_pct}% ${r.tools.join(',')}`).join('\n')
        : 'No billed steps.');
    }
    const { text, top_steps: _ignored, ...compactData } = d;
    return io.log(args.json ? JSON.stringify(compactData) : text);
  }

  if (args.cmd === 'quota' || args.cmd === 'accounts' || args.cmd === 'use') {
    let q;
    if (args.cmd === 'use') {
      q = await call('/api/quota/select', 'POST', { hubId: args.rest[0] || 'auto' }, ctx);
    } else {
      q = await call('/api/quota', 'GET', { refresh: '1', lang }, ctx);
    }
    if (args.cmd === 'accounts') {
      return io.log((q.available_accounts || [])
        .map((a) => `${a.active ? '*' : ' '} ${a.hub_id}  ${a.email_masked}  ${a.tier_name}  ${(a.workspace_names || []).join(',')}`)
        .join('\n') || 'No live hub.');
    }
    if (args.json) return io.log(JSON.stringify({ pools: q.pools || [], forecast: q.forecast || null, budget: q.budget || null, alerts: q.alerts || [] }));
    const lines = [`${q.account?.email_masked || 'offline'} · ${q.account?.tier_name || ''}`];
    for (const p of q.pools || []) {
      const fc = p.forecast;
      const burnTxt = fc && fc.burn_rate_pct_per_hour > 0 && fc.eta_exhaust_sec
        ? ` · burn ${fc.burn_rate_pct_per_hour}%/h (ETA ${formatCompactDuration(lang, fc.eta_exhaust_sec)})`
        : '';
      lines.push(`${p.pool_label}: 5h ${p.bucket_5h?.remaining_pct ?? '-'}% · week ${p.bucket_weekly?.remaining_pct ?? '-'}%${burnTxt}`);
    }
    for (const a of q.alerts || []) {
      lines.push(`⚠ ${a.message}${a.switch_hint ? ` ${a.switch_hint}` : ''}`);
    }
    return io.log(lines.join('\n'));
  }

  if (args.cmd === 'budget') {
    const res = await call('/api/budget', 'GET', { lang }, ctx);
    if (args.json) return io.log(JSON.stringify(res));
    const b = res.budget || {};
    const fmt = (x, label) =>
      x?.enabled
        ? `${label}: $${x.spent_usd.toFixed(2)} / $${x.budget_usd.toFixed(2)} (${x.used_pct}%) [${x.status}]`
        : `${label}: off (spent $${Number(x?.spent_usd || 0).toFixed(2)})`;
    const lines = [fmt(b.daily, 'Daily'), fmt(b.monthly, 'Monthly')];
    for (const a of res.alerts || []) lines.push(`⚠ ${a.message}`);
    return io.log(lines.join('\n'));
  }

  if (args.cmd === 'audit') {
    const a = await call('/api/audit', 'GET', { ...(args.conversation ? { conversationId: args.conversation } : {}), lang }, ctx);
    const top = (a.plugins || []).filter((p) => p.enabled).slice(0, 5)
      .map((p) => `${p.display_name} ~${p.estimated_tokens}`).join(' | ');
    return io.log([
      `static live ${a.live_static_tokens ?? '-'} · disk ~${a.disk_estimated_tokens}`,
      `top plugins: ${top || '-'}`,
      ...(a.recommendations || []).slice(0, 3).map((r) => `→ ${r.text}`),
    ].join('\n'));
  }

  if (args.cmd === 'handoff') {
    const h = await call('/api/handoff', 'GET', { ...conv, lang }, ctx);
    return io.log(h?.prompt || h?.error || 'No handoff available.');
  }

  io.log('Usage: pulse-cli <digest|top|quota|budget|accounts|use|audit|handoff> [--lang vi|en|zh|ja|ko|es] [--en] [--json]');
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === resolve(__filename)) {
  runCli().then(() => process.exit(0)).catch((err) => {
    console.error(`pulse-cli: ${err.message}`);
    process.exit(1);
  });
}
