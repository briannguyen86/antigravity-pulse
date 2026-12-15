import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const webDir = join(fileURLToPath(new URL('..', import.meta.url)), 'web');

function makeDom() {
  const idMap = new Map();
  const makeEl = (tag, id = '') => {
    const listeners = {};
    const attrs = {};
    const el = {
      tagName: tag.toUpperCase(), id, innerHTML: '', textContent: '', value: '', checked: false,
      hidden: false, open: false, disabled: false, tabIndex: 0, style: {}, dataset: {},
      classList: {
        _set: new Set(),
        toggle(k, f) { f === undefined ? (this._set.has(k) ? this._set.delete(k) : this._set.add(k)) : (f ? this._set.add(k) : this._set.delete(k)); },
        add(k) { this._set.add(k); },
        contains(k) { return this._set.has(k); },
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      removeAttribute(k) { delete attrs[k]; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type, ev = {}) { for (const fn of listeners[type] || []) fn({ preventDefault() {}, target: el, ...ev }); },
      querySelector(sel) { return idMap.get(sel.replace(/^#/, '')) || null; },
      querySelectorAll() { return []; },
      closest(sel) { return sel === '[role="tab"]' && el.dataset?.tab ? el : null; },
      focus() {}, scrollIntoView() {}, appendChild() {},
    };
    if (id) idMap.set(id, el);
    return el;
  };
  const tabKeys = ['session', 'quota', 'history', 'optimize', 'settings'];
  const tabBtns = tabKeys.map((k) => { const b = makeEl('button', `tab-${k}`); b.dataset.tab = k; return b; });
  ['appTitle', 'hubBadge', 'hubLabel', 'btnRefresh', 'btnLang', 'mainTablist', 'chartTooltip', 'srStatus', 'toast'].forEach((id) => makeEl('div', id));
  tabKeys.forEach((k) => makeEl('section', `panel-${k}`));
  idMap.get('mainTablist').querySelectorAll = (sel) => (sel === '[role="tab"]' ? tabBtns : []);
  return { idMap, makeEl, tabBtns };
}

test('UI auto-reloads all data when the account identity changes (no manual refresh)', async () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) => m[1].trim());
  const { idMap, makeEl } = makeDom();

  const calls = [];
  const identityQueue = ['AAA', 'AAA', 'BBB', 'BBB', 'BBB'];
  const quotaFor = { AAA: 'aa****@x.com', BBB: 'bb****@x.com' };
  let currentKey = 'AAA';

  const respond = (url) => {
    const p = String(url).split('?')[0];
    calls.push(String(url));
    let body = {};
    if (p === '/api/identity') {
      currentKey = identityQueue.shift() || currentKey;
      body = { identity_key: currentKey, email_masked: quotaFor[currentKey], connected: true };
    } else if (p === '/api/settings') body = { language: 'vi', usdToVnd: 25500, pollIntervalMs: 1500 };
    else if (p === '/api/health') body = { ok: true, ls_connected: true };
    else if (p === '/api/quota') body = { connected: true, account: { email_masked: quotaFor[currentKey], tier_name: 'Pro' }, pools: [], model_quotas: [], available_accounts: [] };
    else if (p === '/api/session') body = { error: 'no-conversation' };
    return Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  };

  const sandbox = {
    console, Math, Date, Number, String, Boolean, Array, Object, Set, Map, JSON, Promise, Intl,
    encodeURIComponent, URLSearchParams, clearTimeout, FormData: class {},
    // unref'd so the UI poll loop never keeps the test process alive
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    setInterval: () => 1, clearInterval: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      hidden: false,
      body: { classList: { contains: () => false }, appendChild() {} },
      documentElement: { lang: 'vi', style: {}, classList: { toggle() {} }, dataset: {} },
      getElementById(id) { return idMap.get(id) || makeEl('div', id); },
      addEventListener() {},
      activeElement: null,
    },
    window: {
      innerWidth: 420, innerHeight: 900, location: { search: '' },
      addEventListener() {},
      matchMedia: () => ({ matches: true, addEventListener() {} }),
      sidecar: { conversationId: '', fetch: (url) => respond(url) },
    },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const m of scripts) vm.runInContext(m[1], sandbox);

  // Initial load: identity learned (AAA), quota panel shows first account.
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(calls.some((c) => c.startsWith('/api/identity')), 'identity is probed at startup');
  const beforeQuotaCalls = calls.filter((c) => c.startsWith('/api/quota?refresh=1')).length;

  // Wait for >= 2 poll ticks (1.5s each). Identity flips AAA -> BBB, which must trigger a full forced reload.
  await new Promise((r) => setTimeout(r, 3600));
  const afterQuotaCalls = calls.filter((c) => c.startsWith('/api/quota?refresh=1')).length;
  assert.ok(afterQuotaCalls > beforeQuotaCalls, 'quota force-reloaded after account change');
  assert.ok(calls.filter((c) => c.startsWith('/api/health?refresh=1')).length >= 2, 'health re-probed with refresh=1');
  assert.match(idMap.get('toast').textContent, /bb\*\*\*\*@x\.com/, 'toast announces the new account');
  // Stop the poll loop so the test process can exit.
  sandbox.document.hidden = true;
});

test('Quota tab hides hub-switcher when all windows share one active account and wires IDE Account button', async () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) => m[1].trim());
  const { idMap, makeEl } = makeDom();

  let ideAccountCalls = 0;
  const quotaBtn = makeEl('button', 'btnIdeAccount');
  idMap.get('panel-quota').querySelector = (sel) => {
    if (sel === '#btnIdeAccount') return quotaBtn;
    return idMap.get(sel.replace(/^#/, '')) || null;
  };

  const respond = (url) => {
    const p = String(url).split('?')[0];
    let body = {};
    if (p === '/api/identity') body = { identity_key: 'AAA', email_masked: 'de****@example.com', connected: true };
    else if (p === '/api/settings') body = { language: 'vi', usdToVnd: 25500, pollIntervalMs: 60000, selectedHubId: 'pid:1420:58624' };
    else if (p === '/api/health') body = { ok: true, ls_connected: true };
    else if (p === '/api/quota') {
      body = {
        connected: true,
        account: { email_masked: 'de****@example.com', tier_name: 'Google AI Pro' },
        pools: [],
        model_quotas: [],
        available_accounts: [
          { hub_id: 'env', email_masked: 'de****@example.com', tier_name: 'Google AI Pro', window_count: 3, workspace_names: ['w1', 'w2'], active: true },
        ],
      };
    } else if (p === '/api/session') body = { error: 'no-conversation' };
    return Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  };

  const sandbox = {
    console, Math, Date, Number, String, Boolean, Array, Object, Set, Map, JSON, Promise, Intl,
    encodeURIComponent, URLSearchParams, clearTimeout, FormData: class {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    setInterval: () => 1, clearInterval: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      hidden: false,
      body: { classList: { contains: () => false }, appendChild() {} },
      documentElement: { lang: 'vi', style: {}, classList: { toggle() {} }, dataset: {} },
      getElementById(id) { return idMap.get(id) || makeEl('div', id); },
      addEventListener() {},
      activeElement: null,
    },
    window: {
      innerWidth: 420, innerHeight: 900, location: { search: '' },
      addEventListener() {},
      matchMedia: () => ({ matches: true, addEventListener() {} }),
      sidecar: {
        conversationId: '',
        fetch: (url) => respond(url),
        openIdeAccount: async () => { ideAccountCalls += 1; return { ok: true }; },
      },
    },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const m of scripts) vm.runInContext(m[1], sandbox);

  await new Promise((r) => setTimeout(r, 250));
  idMap.get('mainTablist').dispatch('click', { target: idMap.get('tab-quota') });
  await new Promise((r) => setTimeout(r, 150));

  const quotaHtml = idMap.get('panel-quota').innerHTML;
  assert.ok(!quotaHtml.includes('class="hub-switcher"'), 'single active account must not render multi-window switcher');
  assert.match(quotaHtml, /3 cửa sổ/, 'shows compact active window count');
  assert.match(quotaHtml, /Tài khoản IDE/, 'renders IDE Account button');

  quotaBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ideAccountCalls, 1, 'clicking IDE Account button invokes sidecar.openIdeAccount()');
  sandbox.document.hidden = true;
});

test('Session tab auto-follows new conversation after handoff instead of staying pinned to first session', async () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) => m[1].trim());
  const { idMap, makeEl } = makeDom();

  const sessionCalls = [];
  let activeSession = 'old';
  const makeReport = (id, title, score) => ({
    session_id: id,
    title,
    primary_model_label: 'Gemini 4 Neon (High)',
    usd_to_vnd: 25500,
    user_turn_count: 1,
    model_step_count: 1,
    duration_sec: 30,
    totals: { total_cost: 0.05, total_tokens: 10000, uncached_input_tokens: 2000, cached_tokens: 6000, output_tokens: 2000, cache_hit_rate: 75, cache_savings: 0.02, cost_per_turn: 0.05 },
    context: { current: 8000, peak: 8000, crit_limit: 409600, model_limit: 512000, pct: 2 },
    optimum: { score, state: score >= 70 ? 'good' : 'warn', status_label: score >= 70 ? 'Tối ưu' : 'Sắp tới hạn', reason: title },
    speed_stats: { avg_tok_per_sec: 50, latest_tok_per_sec: 55, avg_ttft_sec: 1.2 },
    efficiency_stats: { cache_miss_steps: 0 },
    steps: [{ step_index: 1, cost: 0.05, input_tokens: 8000, uncached_input_tokens: 2000, cached_tokens: 6000, output_tokens: 2000, total_tokens: 10000 }],
    turns: [],
    tools: [],
  });

  const respond = (url) => {
    const u = String(url);
    const p = u.split('?')[0];
    let body = {};
    if (p === '/api/identity') body = { identity_key: 'AAA', email_masked: 'de****@example.com', connected: true };
    else if (p === '/api/settings') body = { language: 'vi', usdToVnd: 25500, pollIntervalMs: 1500 };
    else if (p === '/api/health') body = { ok: true, ls_connected: true };
    else if (p === '/api/quota') body = { connected: true, account: { email_masked: 'de****@example.com', tier_name: 'Pro' }, pools: [], model_quotas: [], available_accounts: [] };
    else if (p === '/api/session') {
      sessionCalls.push(u);
      const q = new URLSearchParams(u.split('?')[1] || '');
      const cid = q.get('conversationId') || '';
      if (cid === '11111111-1111-1111-1111-111111111111') {
        body = makeReport(cid, 'Old Session', 25);
      } else if (activeSession === 'old') {
        body = makeReport('11111111-1111-1111-1111-111111111111', 'Old Session', 25);
      } else {
        body = makeReport('22222222-2222-2222-2222-222222222222', 'New Handoff Session', 92);
      }
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  };

  const sandbox = {
    console, Math, Date, Number, String, Boolean, Array, Object, Set, Map, JSON, Promise, Intl,
    encodeURIComponent, URLSearchParams, clearTimeout, FormData: class {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    setInterval: () => 1, clearInterval: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      hidden: false,
      body: { classList: { contains: () => false }, appendChild() {} },
      documentElement: { lang: 'vi', style: {}, classList: { toggle() {} }, dataset: {} },
      getElementById(id) { return idMap.get(id) || makeEl('div', id); },
      addEventListener() {},
      activeElement: null,
    },
    window: {
      innerWidth: 420, innerHeight: 900, location: { search: '' },
      addEventListener() {},
      matchMedia: () => ({ matches: true, addEventListener() {} }),
      sidecar: { conversationId: '', fetch: (url) => respond(url) },
    },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const m of scripts) vm.runInContext(m[1], sandbox);

  await new Promise((r) => setTimeout(r, 250));
  assert.match(idMap.get('panel-session').innerHTML, /Old Session/);

  // User hands off and opens a new conversation; next poll must NOT pin to Old Session ID.
  activeSession = 'new';
  await new Promise((r) => setTimeout(r, 1800));
  assert.match(idMap.get('panel-session').innerHTML, /New Handoff Session/);
  assert.match(idMap.get('panel-session').innerHTML, /92/);
  assert.ok(sessionCalls.every((u) => u.includes('conversationId=&')), 'auto-follow polls keep conversationId empty');
  sandbox.document.hidden = true;
});
