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
