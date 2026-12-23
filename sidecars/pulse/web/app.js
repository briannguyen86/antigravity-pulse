(() => {
const DICT = window.__ANTIGRAVITY_PULSE_DICT__ || { vi: {}, en: {} };

window.addEventListener('error', (ev) => {
  const el = document.getElementById('panel-session');
  if (el && !el.innerHTML.trim()) {
    el.textContent = `UI error: ${String(ev.message || 'Unknown error')}`;
    el.classList.add('empty-box');
  }
});

const params = new URLSearchParams(window.location.search);
const hostConversationId = (window.sidecar && window.sidecar.conversationId) || params.get('conversationId') || '';
const doFetch = window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);

const LANG_OPTIONS = [
  { code: 'vi', label: 'Tiếng Việt', short: 'VI' },
  { code: 'en', label: 'English', short: 'EN' },
  { code: 'zh', label: '简体中文', short: 'ZH' },
  { code: 'ja', label: '日本語', short: 'JA' },
  { code: 'ko', label: '한국어', short: 'KO' },
  { code: 'es', label: 'Español', short: 'ES' },
];

const LOCALE_MAP = {
  vi: 'vi-VN',
  en: 'en-US',
  zh: 'zh-CN',
  ja: 'ja-JP',
  ko: 'ko-KR',
  es: 'es-ES',
};

const DEFAULT_SUPPORT_URL = 'https://github.com/briannguyen86/antigravity-pulse#support';

const CURRENCY_PRESETS = {
  VND: { code: 'VND', label: 'VND (₫)', symbol: '₫', pos: 'suffix', decimals: 0, defaultRate: 25500, minRate: 1000, maxRate: 200000, locale: 'vi-VN' },
  EUR: { code: 'EUR', label: 'EUR (€)', symbol: '€', pos: 'prefix', decimals: 2, defaultRate: 0.92, minRate: 0.01, maxRate: 50, locale: 'de-DE' },
  GBP: { code: 'GBP', label: 'GBP (£)', symbol: '£', pos: 'prefix', decimals: 2, defaultRate: 0.79, minRate: 0.01, maxRate: 50, locale: 'en-GB' },
  JPY: { code: 'JPY', label: 'JPY (¥)', symbol: '¥', pos: 'prefix', decimals: 0, defaultRate: 155, minRate: 1, maxRate: 5000, locale: 'ja-JP' },
  KRW: { code: 'KRW', label: 'KRW (₩)', symbol: '₩', pos: 'prefix', decimals: 0, defaultRate: 1400, minRate: 10, maxRate: 50000, locale: 'ko-KR' },
  CNY: { code: 'CNY', label: 'CNY (CN¥)', symbol: 'CN¥', pos: 'prefix', decimals: 2, defaultRate: 7.25, minRate: 0.1, maxRate: 500, locale: 'zh-CN' },
};

function defaultLocalForLang(lang) {
  if (lang === 'vi') return 'VND';
  if (lang === 'ja') return 'JPY';
  if (lang === 'ko') return 'KRW';
  if (lang === 'zh') return 'CNY';
  return 'EUR';
}

function detectBrowserDefaults() {
  let raw = '';
  let tz = '';
  try {
    raw = String(
      (typeof navigator !== 'undefined' && ((navigator.languages && navigator.languages[0]) || navigator.language)) || ''
    );
  } catch {
    raw = '';
  }
  try {
    tz = String((Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || '').toLowerCase();
  } catch {
    tz = '';
  }
  const primary = raw.split(/[-_]/)[0].trim().toLowerCase();
  const supported = ['vi', 'en', 'zh', 'ja', 'ko', 'es'];
  let lang = supported.includes(primary) ? primary : 'en';
  if (lang === 'en' && (tz === 'asia/saigon' || tz === 'asia/ho_chi_minh')) {
    lang = 'vi';
  }
  const localCurrency = defaultLocalForLang(lang);
  return {
    language: lang,
    currency: lang === 'vi' ? 'BOTH' : 'USD',
    localCurrency,
    fxRate: CURRENCY_PRESETS[localCurrency].defaultRate,
  };
}

const initialDefaults = detectBrowserDefaults();

const state = {
  activeTab: 'session',
  activeSubtab: 'steps',
  historyRange: '7d',
  selectedSessionId: hostConversationId,
  settings: {
    language: initialDefaults.language,
    currency: initialDefaults.currency,
    localCurrency: initialDefaults.localCurrency,
    fxRate: initialDefaults.fxRate,
    usdToVnd: 25500,
    ctxCritMode: 'auto',
    pollIntervalMs: 3000,
    showTokenChartLine: true,
    supportUrl: '',
    dailyBudgetUsd: 0,
    monthlyBudgetUsd: 0,
    budgetWarnPct: 80,
    proactiveAlerts: true,
    customPricing: {},
  },
  health: null,
  pricingCatalog: null,
  sessionReport: null,
  quotaReport: null,
  historyReport: null,
  optimizeHistoryReport: null,
  auditReport: null,
  expandedStep: null,
  highlightStep: null,
  trendOpen: false,
  ctxBreakdownOpen: false,
  handoffOpen: false,
  handoffData: null,
  quotaRefreshing: false,
  identityKey: null,
  accountEpoch: 0,
  polling: false,
  pollCount: 0,
  seenAlertKeys: new Set(),
  seq: { session: 0, quota: 0, history: 0, audit: 0 },
  lastSessionSig: '',
  lastQuotaSig: '',
  pollTimer: null,
};

const els = {
  appTitle: document.getElementById('appTitle'),
  hubBadge: document.getElementById('hubBadge'),
  hubLabel: document.getElementById('hubLabel'),
  btnSupport: document.getElementById('btnSupport'),
  supportLabel: document.getElementById('supportLabel'),
  langSelect: document.getElementById('langSelect'),
  btnRefresh: document.getElementById('btnRefresh'),
  tablist: document.getElementById('mainTablist'),
  panels: {
    session: document.getElementById('panel-session'),
    quota: document.getElementById('panel-quota'),
    history: document.getElementById('panel-history'),
    optimize: document.getElementById('panel-optimize'),
    settings: document.getElementById('panel-settings'),
  },
  srStatus: document.getElementById('srStatus'),
  tooltip: document.getElementById('chartTooltip'),
  toast: document.getElementById('toast'),
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function t() {
  return DICT[state.settings.language] || DICT.en || DICT.vi || {};
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function esc(val) {
  return String(val ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function fmtTok(n) {
  const v = num(n);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtUsd(v) {
  const n = num(v);
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(4)}`;
}

function fmtLocal(usd, fallbackVndRate = state.settings.usdToVnd, overrideCode = null, overrideRate = null) {
  const rawCode = String(
    overrideCode || (state.settings.currency === 'VND' ? 'VND' : state.settings.localCurrency) || 'VND'
  ).toUpperCase();
  const preset = CURRENCY_PRESETS[rawCode] || CURRENCY_PRESETS.VND;
  const candidate = overrideRate ?? (rawCode === 'VND' ? (state.settings.localCurrency === 'VND' ? state.settings.fxRate : fallbackVndRate) : state.settings.fxRate);
  const rNum = Number(candidate);
  const rate = Number.isFinite(rNum) && rNum >= preset.minRate && rNum <= preset.maxRate ? rNum : preset.defaultRate;
  const val = Math.max(0, num(usd)) * rate;

  let numStr;
  if (preset.decimals === 0) {
    numStr = Math.round(val).toLocaleString(preset.locale);
  } else if (val > 0 && val < 0.01) {
    numStr = val.toFixed(4);
  } else if (val > 0 && val < 1) {
    numStr = val.toFixed(3);
  } else {
    numStr = val.toLocaleString(preset.locale, {
      minimumFractionDigits: preset.decimals,
      maximumFractionDigits: preset.decimals,
    });
  }
  return preset.pos === 'suffix' ? `${numStr}\u00A0${preset.symbol}` : `${preset.symbol}${numStr}`;
}

function fmtVnd(usd, rate) {
  const vnd = Math.round(num(usd) * num(rate, 25500));
  return `${vnd.toLocaleString('vi-VN')}\u00A0₫`;
}

function fmtMoney(usd, rate = state.settings.usdToVnd) {
  const mode = state.settings.currency;
  if (mode === 'LOCAL' || mode === 'VND') return fmtLocal(usd, rate);
  if (mode === 'USD') return fmtUsd(usd);
  return `${fmtUsd(usd)} · ${fmtLocal(usd, rate)}`;
}

function fmtMoneyPrimary(usd, rate = state.settings.usdToVnd) {
  const mode = state.settings.currency;
  if (mode === 'LOCAL' || mode === 'VND') return fmtLocal(usd, rate);
  return fmtUsd(usd);
}

function fmtMoneySecondary(usd, rate = state.settings.usdToVnd) {
  const mode = state.settings.currency;
  if (mode === 'BOTH') return fmtLocal(usd, rate);
  return '';
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtCountdown(sec) {
  const tr = t();
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s <= 0) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}${tr.daysUnit} ${h}${tr.hoursUnit}`;
  if (h > 0) return `${h}${tr.hoursUnit} ${m}${tr.minsUnit}`;
  return `${Math.max(1, m)}${tr.minsUnit}`;
}

function fmtTime(tsSec) {
  if (!tsSec) return '—';
  const locale = LOCALE_MAP[state.settings.language] || 'vi-VN';
  return new Date(tsSec * 1000).toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(els.toast._timer);
  els.toast._timer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2200);
}

async function copyText(text, okMsg) {
  try {
    if (window.sidecar?.copyText) {
      await window.sidecar.copyText(text);
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(okMsg);
    return true;
  } catch {
    showToast(text);
    return false;
  }
}

function resolveSupportUrl() {
  const candidate = String(state.settings.supportUrl || state.health?.support_url || DEFAULT_SUPPORT_URL).trim();
  return /^https:\/\//i.test(candidate) ? candidate : DEFAULT_SUPPORT_URL;
}

async function openExternalUrl(rawUrl) {
  const tr = t();
  const url = /^https:\/\//i.test(String(rawUrl || '').trim()) ? String(rawUrl).trim() : DEFAULT_SUPPORT_URL;
  try {
    if (window.sidecar?.openExternal) {
      await window.sidecar.openExternal(url);
      showToast(`${tr.supportOpened || 'Opened'}`);
      return true;
    }
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (win) {
      showToast(`${tr.supportOpened || 'Opened'}`);
      return true;
    }
  } catch {
    // Fallback to copying URL below
  }
  await copyText(url, url);
  return false;
}

/* Host Theme Sync */
function parseColorLuminance(cssColor) {
  const m = String(cssColor || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (m) {
    return (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
  }
  const hex = String(cssColor || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const v = hex[1];
    const r = parseInt(v.slice(0, 2), 16);
    const g = parseInt(v.slice(2, 4), 16);
    const b = parseInt(v.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  return null;
}

const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
function syncHostTheme() {
  const styles = getComputedStyle(document.documentElement);
  const bg = styles.getPropertyValue('--background').trim()
    || styles.getPropertyValue('--vscode-sideBar-background').trim()
    || styles.getPropertyValue('--vscode-editor-background').trim()
    || getComputedStyle(document.body).backgroundColor;
  const lum = parseColorLuminance(bg);
  let theme;
  if (document.body?.classList?.contains('vscode-light')) theme = 'light';
  else if (document.body?.classList?.contains('vscode-dark') || document.body?.classList?.contains('vscode-high-contrast')) theme = 'dark';
  else theme = lum !== null ? (lum < 0.5 ? 'dark' : 'light') : (darkMedia.matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}
darkMedia.addEventListener('change', syncHostTheme);
window.addEventListener('message', (e) => {
  if (e.data?.type === 'theme-change') setTimeout(syncHostTheme, 20);
});

/* API Helpers */
async function apiGet(url) {
  const res = await doFetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function apiPost(url, payload) {
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/* Sortable Table Enhancer (modern-web-guidance sortable-table pattern) */
function bindSortableTables(container) {
  container.querySelectorAll('table[data-sortable]').forEach((table) => {
    const tbody = table.tBodies[0];
    if (!tbody) return;
    table.tHead?.querySelectorAll('button.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const th = btn.closest('th');
        if (!th) return;
        const dir = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
        for (const h of table.tHead.rows[0].cells) h.removeAttribute('aria-sort');
        th.setAttribute('aria-sort', dir);

        const colIdx = th.cellIndex;
        const type = th.dataset.type || 'string';
        const factor = dir === 'ascending' ? 1 : -1;
        const rows = Array.from(tbody.rows);
        rows.sort((a, b) => {
          const va = a.cells[colIdx]?.dataset.value ?? a.cells[colIdx]?.textContent.trim() ?? '';
          const vb = b.cells[colIdx]?.dataset.value ?? b.cells[colIdx]?.textContent.trim() ?? '';
          if (type === 'number') return factor * (Number(va || 0) - Number(vb || 0));
          return factor * collator.compare(va, vb);
        });
        for (const row of rows) {
          if (typeof tbody.moveBefore === 'function') tbody.moveBefore(row, null);
          else tbody.appendChild(row);
        }
        const tr = t();
        els.srStatus.textContent = `${tr.sortedStatus} ${btn.textContent.trim()}, ${dir === 'ascending' ? tr.asc : tr.desc}`;
      });
    });
  });
}

/* Tooltip Helpers */
function hideTooltip() {
  els.tooltip.hidden = true;
}

function positionTooltipAt(x, y) {
  els.tooltip.hidden = false;
  const tw = els.tooltip.offsetWidth || 250;
  const th = els.tooltip.offsetHeight || 140;
  const left = x + 14 + tw > window.innerWidth ? Math.max(8, x - tw - 12) : x + 14;
  const top = Math.max(8, Math.min(window.innerHeight - th - 8, y + 12));
  els.tooltip.style.left = `${left}px`;
  els.tooltip.style.top = `${top}px`;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideTooltip();
});

/* Tabs Navigation (ARIA tablist with arrow keys + focus management) */
function selectTab(tabKey, focusTab = false) {
  state.activeTab = tabKey;
  const tabBtns = Array.from(els.tablist.querySelectorAll('[role="tab"]'));
  for (const btn of tabBtns) {
    const selected = btn.dataset.tab === tabKey;
    btn.setAttribute('aria-selected', String(selected));
    btn.tabIndex = selected ? 0 : -1;
    if (selected && focusTab) btn.focus();
  }
  for (const [k, panel] of Object.entries(els.panels)) {
    panel.hidden = k !== tabKey;
    if (k === tabKey) panel.tabIndex = 0;
    else panel.removeAttribute('tabindex');
  }
  if (tabKey === 'quota' && !state.quotaReport) void loadQuota(true);
  if (tabKey === 'history' && !state.historyReport) void loadHistory(true);
  if (tabKey === 'optimize') {
    if (!state.auditReport) void loadAudit(true);
    else if (!state.optimizeHistoryReport && state.historyRange !== '30d') void loadAudit(false);
  }
  if (tabKey === 'settings' && !state.pricingCatalog) void loadPricingCatalog();
  renderActiveTab();
}

els.tablist.addEventListener('click', (e) => {
  const btn = e.target.closest('[role="tab"]');
  if (btn) selectTab(btn.dataset.tab);
});

els.tablist.addEventListener('keydown', (e) => {
  const tabs = Array.from(els.tablist.querySelectorAll('[role="tab"]'));
  const idx = tabs.indexOf(document.activeElement);
  if (idx < 0) return;
  let nextIdx = -1;
  if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = tabs.length - 1;
  if (nextIdx >= 0) {
    e.preventDefault();
    selectTab(tabs[nextIdx].dataset.tab, true);
  }
});

/* Chrome Localization */
function renderChrome() {
  const tr = t();
  const lang = LOCALE_MAP[state.settings.language] ? state.settings.language : 'vi';
  document.documentElement.lang = lang;
  els.appTitle.textContent = tr.appTitle;
  if (els.langSelect) {
    els.langSelect.value = lang;
    els.langSelect.title = tr.langSwitchLabel || 'Language';
    els.langSelect.setAttribute('aria-label', tr.langSwitchLabel || 'Language');
  }
  if (els.supportLabel) els.supportLabel.textContent = tr.supportBtn || 'Support';
  if (els.btnSupport) {
    els.btnSupport.title = tr.supportTitle || tr.supportBtn || 'Support';
    els.btnSupport.setAttribute('aria-label', tr.supportBtn || 'Support');
  }
  els.btnRefresh.title = tr.refresh;
  els.btnRefresh.setAttribute('aria-label', tr.refresh);

  const online = Boolean(state.health?.ls_connected || state.quotaReport?.connected);
  els.hubBadge.classList.toggle('on', online);
  els.hubLabel.textContent = online ? tr.hubOnline : tr.hubOffline;

  for (const btn of els.tablist.querySelectorAll('[role="tab"]')) {
    const key = btn.dataset.tab;
    btn.textContent = tr.tabs?.[key] || key;
    if (tr.tabTitles?.[key]) btn.title = tr.tabTitles[key];
  }
}

/* Render Tab 1: Session */
function buildStepChartSvg(steps, rate) {
  const tr = t();
  const billed = steps.filter((s) => s.has_usage);
  if (billed.length === 0) return '';

  const W = 560;
  const H = 175;
  const padL = 42;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxStepTok = Math.max(
    1,
    ...billed.map((s) => (s.uncached_input_tokens || 0) + (s.cached_tokens || 0) + (s.output_tokens || 0))
  );
  const maxCtx = Math.max(1, ...billed.map((s) => s.input_tokens || 0));
  const barStepW = plotW / billed.length;
  const barW = Math.max(4, Math.min(24, barStepW * 0.68));

  const gridLines = [0.25, 0.5, 0.75, 1].map((f) => {
    const y = padT + plotH * (1 - f);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-dasharray="2 3" />
      <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--dim)" font-size="9.5">${fmtTok(maxStepTok * f)}</text>
    `;
  }).join('');

  const bars = [];
  const ctxPts = [];

  billed.forEach((s, i) => {
    const cx = padL + i * barStepW + barStepW / 2;
    const x = cx - barW / 2;
    const uIn = s.uncached_input_tokens || 0;
    const ca = s.cached_tokens || 0;
    const out = s.output_tokens || 0;

    const hIn = (uIn / maxStepTok) * plotH;
    const hCa = (ca / maxStepTok) * plotH;
    const hOut = (out / maxStepTok) * plotH;

    let yCursor = padT + plotH;
    const yOut = yCursor - hOut;
    yCursor = yOut;
    const yCa = yCursor - hCa;
    yCursor = yCa;
    const yIn = yCursor - hIn;

    const ctxY = padT + plotH - ((s.input_tokens || 0) / maxCtx) * plotH;
    ctxPts.push(`${cx.toFixed(1)},${ctxY.toFixed(1)}`);

    const isHl = state.highlightStep === s.step_index;
    bars.push(`
      <g class="chart-hit" data-step="${s.step_index}" tabindex="0" role="button" aria-label="${tr.stepPrefix} #${s.step_index}: ${fmtMoney(s.cost, rate)}">
        <rect class="bar-hl" x="${(cx - barStepW / 2).toFixed(1)}" y="${padT}" width="${barStepW.toFixed(1)}" height="${plotH}" fill="var(--accent)" opacity="${isHl ? '0.16' : '0'}" rx="3" />
        ${hOut > 0 ? `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" fill="var(--purple)" rx="1.5" />` : ''}
        ${hCa > 0 ? `<rect x="${x.toFixed(1)}" y="${yCa.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCa.toFixed(1)}" fill="var(--green)" rx="1.5" />` : ''}
        ${hIn > 0 ? `<rect x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${hIn.toFixed(1)}" fill="var(--blue)" rx="1.5" />` : ''}
      </g>
    `);
  });

  const ctxLine = state.settings.showTokenChartLine && ctxPts.length > 1
    ? `<polyline fill="none" stroke="var(--amber)" stroke-width="2" stroke-linejoin="round" points="${ctxPts.join(' ')}" pointer-events="none" />`
    : '';

  const firstLabel = `#${billed[0].step_index}`;
  const lastLabel = `#${billed[billed.length - 1].step_index}`;

  return `
    <div class="card">
      <div class="chart-hdr">
        <h3 class="section-title">${esc(tr.chartTitle)}</h3>
        <div class="legend">
          <span class="legend-item"><i class="swatch" style="background:var(--blue)"></i>${esc(tr.legendNew)}</span>
          <span class="legend-item"><i class="swatch" style="background:var(--green)"></i>${esc(tr.legendCache)}</span>
          <span class="legend-item"><i class="swatch" style="background:var(--purple)"></i>${esc(tr.legendOut)}</span>
          ${state.settings.showTokenChartLine ? `<span class="legend-item"><i class="swatch" style="background:var(--amber)"></i>${esc(tr.legendCtx)}</span>` : ''}
        </div>
      </div>
      <svg class="svg-chart" viewBox="0 0 ${W} ${H}" aria-label="${esc(tr.chartTitle)}">
        ${gridLines}
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--line)" />
        ${bars.join('')}
        ${ctxLine}
        <text x="${padL}" y="${H - 6}" fill="var(--dim)" font-size="10">${firstLabel}</text>
        <text x="${W - padR}" y="${H - 6}" text-anchor="end" fill="var(--dim)" font-size="10">${lastLabel}</text>
      </svg>
    </div>
  `;
}

function buildContextEfficiencyCard(r, rate) {
  const tr = t();
  const cb = r.context_breakdown;
  const eff = r.efficiency_stats || {};
  const culprits = r.bloat_culprits || [];
  if (!cb && culprits.length === 0 && !(eff.advisor_hints?.length)) return '';

  const groupColors = {
    TOKEN_TYPE_CHAT_MESSAGES: 'var(--blue)',
    TOKEN_TYPE_SKILLS: 'var(--purple)',
    TOKEN_TYPE_TOOLS: 'var(--cyan)',
    TOKEN_TYPE_SYSTEM_PROMPT: 'var(--green)',
    TOKEN_TYPE_RULES: 'var(--amber)',
    TOKEN_TYPE_SUBAGENTS: 'var(--rose)',
    TOKEN_TYPE_PLUGINS: '#6366f1',
    TOKEN_TYPE_MCP_TOOLS: '#14b8a6',
  };

  const stackHtml = cb ? `
    <div class="meta-row num" style="justify-content:space-between;margin-top:4px">
      <span>${esc(tr.ctxStatic)}: <strong>${fmtTok(cb.static_overhead_tokens)}</strong> (${cb.static_pct}%)</span>
      <span>${esc(tr.ctxDynamic)}: <strong>${fmtTok(cb.dynamic_chat_tokens)}</strong> (${cb.dynamic_pct}%)</span>
    </div>
    <div class="ctx-stack" aria-label="${esc(tr.ctxBreakdownTitle)}">
      ${cb.groups.map((g) => `<div class="ctx-seg" style="width:${Math.max(1, g.pct)}%;background:${groupColors[g.type] || 'var(--dim)'}" title="${esc(g.name)}: ${fmtTok(g.tokens)} (${g.pct}%)"></div>`).join('')}
    </div>
    <div class="meta-row num">
      ${cb.groups.map((g) => `<span class="pill"><i class="swatch" style="background:${groupColors[g.type] || 'var(--dim)'};border-radius:999px"></i>${esc(g.name)}: ${fmtTok(g.tokens)} (${g.pct}%)</span>`).join('')}
    </div>
  ` : '';

  const effRow = `
    <div class="meta-row num" style="margin-top:8px">
      <span class="pill">${esc(tr.effThinking)}: <strong>${eff.thinking_share_pct ?? 0}%</strong> (${fmtTok(eff.thinking_tokens)})</span>
      <span class="pill">${esc(tr.effOutShare)}: <strong>${eff.output_cost_share_pct ?? 0}%</strong></span>
      ${eff.cache_miss_steps ? `<span class="pill warn">${esc(tr.effCacheMiss)}: <strong>${eff.cache_miss_steps}</strong></span>` : ''}
    </div>
  `;

  const hintsHtml = (eff.advisor_hints || []).length ? `
    <div class="hint-list">
      ${eff.advisor_hints.map((h) => `<div class="hint-item ${h.severity === 'warn' ? 'warn' : ''}">${esc(h.text)}</div>`).join('')}
    </div>
  ` : '';

  const culpritsHtml = culprits.length ? `
    <div style="margin-top:9px">
      <div style="font-size:11.5px;font-weight:700;margin-bottom:4px">${esc(tr.bloatTitle)}</div>
      ${culprits.map((c) => `
        <button type="button" class="culprit-row" data-jump-step="${c.step_index}">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            <strong class="num">#${c.step_index}</strong>
            ${c.is_cache_reset ? `<span class="pill bad" style="margin-left:4px">${esc(tr.cacheResetTag)} (${c.cache_hit_rate}%)</span>` : ''}
            <span class="dim" style="margin-left:4px">${esc((c.tools || []).join(', ') || '—')}</span>
          </span>
          <span class="num" style="flex:none;font-weight:700">
            ${c.delta_context > 0 ? `+${fmtTok(c.delta_context)}` : fmtTok(c.uncached_input_tokens)} · <span style="color:var(--green)">${fmtMoneyPrimary(c.cost, rate)}</span>
          </span>
        </button>
      `).join('')}
    </div>
  ` : '';

  const shouldAutoOpen = state.ctxBreakdownOpen || (eff.advisor_hints || []).some((h) => h.severity === 'warn');
  return `
    <details class="card" id="ctxBreakdownDetails" style="padding:9px 11px" ${shouldAutoOpen ? 'open' : ''}>
      <summary style="cursor:pointer;font-weight:700;font-size:12px">
        ${esc(tr.ctxBreakdownTitle)}
        ${cb ? `<span class="dim num" style="font-weight:600;margin-left:6px">(${esc(tr.ctxStatic)} ${fmtTok(cb.static_overhead_tokens)})</span>` : ''}
      </summary>
      <div style="margin-top:6px">
        ${stackHtml}
        ${effRow}
        ${hintsHtml}
        ${culpritsHtml}
      </div>
    </details>
  `;
}

function buildHandoffCardHtml(r) {
  if (!state.handoffOpen) return '';
  const tr = t();
  const hd = state.handoffData;
  if (!hd) {
    return `<div class="card handoff-box"><div class="dim">${esc(tr.loading)}</div></div>`;
  }
  return `
    <div class="card handoff-box">
      <div class="opt-top">
        <strong style="font-size:12.5px">${esc(tr.handoffTitle)}</strong>
        <button type="button" id="btnCloseHandoff" style="padding:2px 8px;font-size:11px">✕</button>
      </div>
      <div class="meta-row num" style="margin-top:6px">
        <span class="pill">${esc(tr.handoffEstTokens)}: <strong>~${fmtTok(hd.estimated_tokens)}</strong></span>
        <span class="pill model">${esc(tr.handoffSavings)}: <strong>-${fmtTok(hd.estimated_savings_tokens)}</strong></span>
      </div>
      <textarea id="handoffPromptInput" class="handoff-ta" aria-label="${esc(tr.handoffTitle)}">${esc(hd.prompt || '')}</textarea>
      <div class="opt-actions" style="margin-top:2px">
        <button type="button" id="btnHandoffStart" class="btn-primary">${esc(tr.handoffStartBtn)}</button>
        <button type="button" id="btnHandoffCopy">${esc(tr.handoffCopyBtn)}</button>
      </div>
    </div>
  `;
}

function renderSessionTab() {
  const panel = els.panels.session;
  const tr = t();
  const r = state.sessionReport;
  hideTooltip();

  const isPinnedHistory = Boolean(state.selectedSessionId && state.selectedSessionId !== hostConversationId);
  const viewingOldBanner = isPinnedHistory
    ? `
      <div class="banner info">
        <span>${esc(tr.viewingHistoryBanner)} (${esc(state.selectedSessionId.slice(0, 8))})</span>
        <button type="button" id="btnBackLive">${esc(tr.backToLive)}</button>
      </div>
    `
    : '';

  if (!r) {
    panel.innerHTML = `${viewingOldBanner}<div class="empty-box">${esc(tr.loading)}</div>`;
    bindSessionEvents(panel);
    return;
  }

  if (r.error === 'no-conversation') {
    panel.innerHTML = `${viewingOldBanner}<div class="empty-box">${esc(tr.noConversation)}</div>`;
    bindSessionEvents(panel);
    return;
  }
  if (r.error) {
    panel.innerHTML = `${viewingOldBanner}<div class="empty-box">${esc(r.message || (r.error === 'no-transcript' ? tr.noTranscript : `${tr.loadError}: ${r.error}`))}</div>`;
    bindSessionEvents(panel);
    return;
  }

  const rate = r.usd_to_vnd || state.settings.usdToVnd;
  const tot = r.totals || {};
  const opt = r.optimum || {};
  const sp = r.speed_stats || {};
  const trd = r.cost_trend || {};

  const scoreColor = opt.state === 'new' ? 'var(--rose)' : opt.state === 'near' ? 'var(--amber)' : opt.state === 'wait' ? 'var(--cyan)' : 'var(--green)';
  const dashArray = 2 * Math.PI * 22;
  const dashOffset = dashArray * (1 - Math.max(0, Math.min(100, Number(opt.score || 0))) / 100);

  const ctxLimit = tot.ctx_crit || 200000;
  const ctxPct = Math.min(100, Math.round(((tot.current_context || 0) / ctxLimit) * 100));
  const ctxFillClass = ctxPct >= 90 ? 'bad' : ctxPct >= 75 ? 'warn' : '';

  let subtabHtml = '';
  if (state.activeSubtab === 'steps') {
    const steps = [...(r.steps || [])].reverse();
    subtabHtml = steps.length === 0
      ? `<div class="empty-box">${esc(tr.noSteps)}</div>`
      : steps.map((s) => {
          const isOpen = state.expandedStep === s.step_index;
          const isHl = state.highlightStep === s.step_index;
          const tools = (s.tool_details || []).map((td) => `<span class="pill">${esc(td.name)}${td.summary ? `: ${esc(td.summary)}` : ''}</span>`).join('');
          const deltaTxt = s.delta_context ? `${s.delta_context > 0 ? '+' : ''}${fmtTok(s.delta_context)}` : '0';
          return `
            <div class="step-item ${isHl ? 'active' : ''}" data-step="${s.step_index}" tabindex="0" role="button" aria-expanded="${isOpen}">
              <div class="step-top">
                <div>
                  <strong class="num">#${s.step_index}</strong>
                  <span class="dim">· ${esc(tr.turnPrefix)} #${s.turn_index || 1}</span>
                  <span class="pill" style="margin-left:4px">${esc(s.model_label || s.model)}</span>
                </div>
                <span class="step-cost num">${fmtMoneyPrimary(s.cost, rate)}</span>
              </div>
              <div class="step-chips num">
                <span class="chip in">${esc(tr.newIn)} ${fmtTok(s.uncached_input_tokens)}</span>
                <span class="chip ca">${esc(tr.cached)} ${fmtTok(s.cached_tokens)} (${s.cache_hit_rate}%)</span>
                <span class="chip out">${esc(tr.output)} ${fmtTok(s.output_tokens)}</span>
              </div>
              <div class="step-meta num">
                <span>${esc(tr.deltaCtx)}: ${deltaTxt}</span>
                ${s.tok_per_sec != null ? `<span>⚡ ${s.tok_per_sec} tok/s</span>` : ''}
                ${s.ttft_sec != null ? `<span>TTFT ${s.ttft_sec}s</span>` : ''}
                ${fmtMoneySecondary(s.cost, rate) ? `<span>${fmtMoneySecondary(s.cost, rate)}</span>` : ''}
              </div>
              ${tools ? `<div class="meta-row" style="margin-top:5px">${tools}</div>` : ''}
              ${isOpen ? `
                <div class="step-detail">
                  ${s.preview ? `<div class="dim" style="margin-bottom:5px">${esc(s.preview)}</div>` : ''}
                  <div class="bill-grid num">
                    <div><span class="dim">${esc(tr.billInput)}:</span><br><strong>${fmtMoney(s.input_cost, rate)}</strong></div>
                    <div><span class="dim">${esc(tr.billCache)}:</span><br><strong>${fmtMoney(s.cache_cost, rate)}</strong></div>
                    <div><span class="dim">${esc(tr.billOutput)}:</span><br><strong>${fmtMoney(s.output_cost, rate)}</strong></div>
                  </div>
                  <div class="step-meta num" style="margin-top:6px">
                    <span>${esc(tr.billSaved)}: ${fmtMoney(s.cache_saved, rate)}</span>
                    <span>${esc(tr.cumCost)}: ${fmtMoney(s.cum_cost, rate)}</span>
                    ${s.thinking_tokens ? `<span>${esc(tr.thinking)}: ${fmtTok(s.thinking_tokens)} · ${esc(tr.reply)}: ${fmtTok(s.response_tokens)}</span>` : ''}
                  </div>
                  ${s.error ? `<div style="color:var(--rose);margin-top:4px">${esc(s.error)}</div>` : ''}
                </div>
              ` : ''}
            </div>
          `;
        }).join('');
  } else if (state.activeSubtab === 'turns') {
    const turns = [...(r.turns || [])].reverse();
    subtabHtml = turns.length === 0
      ? `<div class="empty-box">${esc(tr.noTurns)}</div>`
      : turns.map((turn) => `
          <div class="card" style="margin-bottom:7px;padding:9px 11px">
            <div class="step-top">
              <strong>#${turn.turn_index} · ${fmtTime(turn.timestamp)}</strong>
              <strong class="step-cost num">${fmtMoneyPrimary(turn.cost, rate)}</strong>
            </div>
            <div style="margin-top:4px;font-size:12px">${esc(turn.text || '—')}</div>
            <div class="step-meta num">
              <span>${turn.step_count} ${esc(tr.colSteps.toLowerCase())}</span>
              <span>In ${fmtTok(turn.input_tokens)}</span>
              <span>Cache ${fmtTok(turn.cached_tokens)}</span>
              <span>Out ${fmtTok(turn.output_tokens)}</span>
              ${fmtMoneySecondary(turn.cost, rate) ? `<span>${fmtMoneySecondary(turn.cost, rate)}</span>` : ''}
            </div>
          </div>
        `).join('');
  } else {
    const modelRows = (r.models || []).map((m) => {
      const uncachedIn = m.uncached_input_tokens !== undefined
        ? Number(m.uncached_input_tokens || 0)
        : Math.max(0, Number(m.input_tokens || 0) - Number(m.cached_tokens || 0));
      const showSubId = m.model && m.label && m.model !== m.label;
      const customTag = m.cost_source === 'custom'
        ? ` <span class="pill model" style="font-size:10px;padding:1px 5px">${esc(tr.cpBadgeCustom)}</span>`
        : '';
      return `
      <tr>
        <td data-value="${esc(m.label || m.model)}">
          <strong>${esc(m.label || m.model)}</strong>${customTag}
          ${showSubId ? `<span class="model-id-sub">${esc(m.model)}</span>` : ''}
        </td>
        <td class="num" data-value="${m.steps}">${m.steps}</td>
        <td class="num" data-value="${uncachedIn}">${fmtTok(uncachedIn)}</td>
        <td class="num" data-value="${m.cached_tokens || 0}">${fmtTok(m.cached_tokens || 0)}</td>
        <td class="num" data-value="${m.output_tokens}">${fmtTok(m.output_tokens)}</td>
        <td class="num" data-value="${m.avg_tok_per_sec ?? -1}">${m.avg_tok_per_sec ?? '—'}</td>
        <td class="num" data-value="${m.cost}"><strong>${fmtMoneyPrimary(m.cost, rate)}</strong></td>
      </tr>
    `;
    }).join('');

    const toolChips = (r.tools || []).map((tl) => `<span class="pill">${esc(tl.name)} <strong class="num">×${tl.count}</strong></span>`).join('');
    subtabHtml = `
      <div class="table-scroll" role="region" aria-label="${esc(tr.modelsTableCaption)}" tabindex="0" style="margin-bottom:10px">
        <table class="data-table" data-sortable>
          <caption>${esc(tr.modelsTableCaption)}</caption>
          <thead>
            <tr>
              <th scope="col" data-type="string"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colModel)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colSteps)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colNewInput)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCacheRead)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colOutput)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colSpeed)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number" aria-sort="descending"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCost)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            </tr>
          </thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>
      ${toolChips ? `
        <div class="card">
          <h3 class="section-title" style="margin-bottom:7px">${esc(tr.toolsTitle)} (${r.tool_call_count})</h3>
          <div class="meta-row">${toolChips}</div>
        </div>
      ` : ''}
    `;
  }

  const activeAlerts = Array.isArray(state.quotaReport?.alerts) ? state.quotaReport.alerts : [];
  const topSessionAlert = !viewingOldBanner ? activeAlerts[0] : null;
  const proactiveBanner = topSessionAlert ? `
    <div class="alert-card ${topSessionAlert.severity === 'critical' ? 'critical' : 'warn'}" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <span>⚠ ${esc(topSessionAlert.message)}</span>
      <button type="button" id="btnJumpQuotaAlert" class="btn-pill">${esc(tr.tabs.quota)}</button>
    </div>
  ` : '';

  panel.innerHTML = `
    ${viewingOldBanner}
    ${proactiveBanner}
    <div class="sess-hdr">
      <h2 class="sess-title">${esc(r.title)}</h2>
      <div class="sess-subrow">
        <div class="meta-row">
          <span class="pill model" title="${esc(r.primary_model_label || r.primary_model)}">${esc(r.primary_model_label || r.primary_model)}</span>
          <span class="pill num">${num(r.user_turn_count)} ${esc(tr.turnPrefix)} · ${num(r.model_step_count)} ${esc(tr.colSteps)}</span>
          <span class="pill num">${fmtDuration(r.duration_seconds)}</span>
        </div>
        <div class="export-row">
          <button type="button" id="btnExportCsv">${esc(tr.exportCsv)}</button>
          <button type="button" id="btnExportModelsCsv">${esc(tr.exportModelsCsv)}</button>
          <button type="button" id="btnExportMd">${esc(tr.exportMd)}</button>
        </div>
      </div>
    </div>

    <div class="card opt-card state-${esc(opt.state || 'ok')}">
      <div class="score-ring" aria-label="${esc(tr.optimumTitle)}: ${num(opt.score)}/100">
        <svg viewBox="0 0 54 54" aria-hidden="true">
          <circle cx="27" cy="27" r="22" fill="none" stroke="var(--line)" stroke-width="5" />
          <circle cx="27" cy="27" r="22" fill="none" stroke="${scoreColor}" stroke-width="5" stroke-linecap="round"
            stroke-dasharray="${dashArray.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" />
        </svg>
        <span class="score-num num" style="color:${scoreColor}">${num(opt.score, 100)}</span>
      </div>
      <div class="opt-head">
        <div class="opt-top">
          <span class="opt-label">
            <span>${esc(tr.optimumTitle)}</span>
            <span class="pill" style="color:${scoreColor};border-color:color-mix(in srgb, ${scoreColor} 38%, transparent);background:color-mix(in srgb, ${scoreColor} 12%, transparent)">${esc(opt.label || '')}</span>
          </span>
          <button type="button" class="toggletip-btn" popovertarget="optHelpPop" popovertargetaction="show" aria-label="${esc(tr.optimumHelpBtn)}">?</button>
          <div id="optHelpPop" popover="auto" class="hint-pop">${esc(tr.optimumHelpText)}</div>
        </div>
      </div>
      <div class="opt-body">
        <div class="opt-reason">${esc(opt.reason || '')}</div>
        <div class="opt-actions">
          <button type="button" id="btnOpenHandoff" class="${opt.state === 'near' || opt.state === 'new' ? 'btn-primary' : ''}">${esc(tr.handoffBtn)}</button>
          <button type="button" id="btnCopyTokenSaver">/token-saver</button>
        </div>
      </div>
    </div>

    ${buildHandoffCardHtml(r)}

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-title">${esc(tr.kpiCost)}</div>
        <div class="kpi-val num" style="color:var(--green)">${fmtMoneyPrimary(tot.total_cost, rate)}</div>
        <div class="kpi-sub num">${fmtMoneySecondary(tot.total_cost, rate) ? `${fmtMoneySecondary(tot.total_cost, rate)} · ` : ''}${fmtMoneyPrimary(tot.cost_per_turn, rate)} ${esc(tr.kpiPerTurn)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.kpiSaved)}</div>
        <div class="kpi-val num" style="color:var(--cyan)">${fmtMoneyPrimary(tot.cache_saved, rate)}</div>
        <div class="kpi-sub num">${esc(tr.kpiCacheHit)}: ${num(tot.cache_hit_pct)}% (${fmtTok(tot.cached_tokens)})</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.kpiContext)}</div>
        <div class="kpi-val num">${fmtTok(tot.current_context)}</div>
        <div class="progress-track"><div class="progress-fill ${ctxFillClass}" style="width:${ctxPct}%"></div></div>
        <div class="kpi-sub num">${ctxPct}% / ${fmtTok(ctxLimit)} · ${esc(tr.kpiPeak)}: ${fmtTok(tot.peak_context)}${tot.model_max_context ? ` · ${esc(tr.kpiModelMax)}: ${fmtTok(tot.model_max_context)}` : ''}</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.kpiSpeed)}</div>
        <div class="kpi-val num">${sp.has_live_timing && sp.avg_tok_per_sec != null ? `${num(sp.avg_tok_per_sec)}\u00A0tok/s` : '—'}</div>
        <div class="kpi-sub num">${sp.has_live_timing ? `TTFT ${sp.avg_ttft_sec ?? '—'}s · ${esc(tr.kpiLatest)} ${sp.latest_tok_per_sec ?? '—'}` : esc(tr.kpiOfflineSpeed)}</div>
      </div>
    </div>

    ${buildStepChartSvg(r.steps || [], rate)}

    ${buildContextEfficiencyCard(r, rate)}

    <details class="card" id="trendDetails" style="padding:9px 11px" ${state.trendOpen ? 'open' : ''}>
      <summary style="cursor:pointer;font-weight:700;font-size:12px">
        ${esc(tr.trendTitle)}: <span>${esc(trd.trend_label || '')}</span>
      </summary>
      <div class="dim" style="margin-top:6px;font-size:11.5px;line-height:1.5">${esc(trd.summary || '')}</div>
    </details>

    <div class="subtabs">
      <button type="button" class="subtab" data-subtab="steps" aria-pressed="${state.activeSubtab === 'steps'}">${esc(tr.subtabs.steps)} (${(r.steps || []).length})</button>
      <button type="button" class="subtab" data-subtab="turns" aria-pressed="${state.activeSubtab === 'turns'}">${esc(tr.subtabs.turns)} (${r.user_turn_count})</button>
      <button type="button" class="subtab" data-subtab="models" aria-pressed="${state.activeSubtab === 'models'}">${esc(tr.subtabs.models)}</button>
    </div>

    <div>${subtabHtml}</div>
  `;

  bindSessionEvents(panel, r);
  bindSortableTables(panel);
}

function bindSessionEvents(panel, report = null) {
  panel.querySelector('#btnBackLive')?.addEventListener('click', () => {
    state.selectedSessionId = hostConversationId;
    resetSessionScopedState();
    void loadSession(true);
  });
  panel.querySelector('#btnJumpQuotaAlert')?.addEventListener('click', () => {
    switchTab('quota');
  });

  if (!report) return;
  const rate = report.usd_to_vnd || state.settings.usdToVnd;
  const tr = t();

  panel.querySelector('#trendDetails')?.addEventListener('toggle', (e) => {
    state.trendOpen = Boolean(e.target.open);
  });
  panel.querySelector('#ctxBreakdownDetails')?.addEventListener('toggle', (e) => {
    state.ctxBreakdownOpen = Boolean(e.target.open);
  });

  panel.querySelector('#btnCopyTokenSaver')?.addEventListener('click', () => {
    void copyText('/token-saver ', tr.optCopiedSkill);
  });

  panel.querySelector('#btnOpenHandoff')?.addEventListener('click', async () => {
    state.handoffOpen = !state.handoffOpen;
    if (state.handoffOpen && (!state.handoffData || state.handoffData.session_id !== report.session_id)) {
      state.handoffData = null;
      renderSessionTab();
      try {
        state.handoffData = await apiGet(`/api/handoff?conversationId=${encodeURIComponent(report.session_id)}&fallbackLatest=1`);
      } catch (err) {
        state.handoffData = { session_id: report.session_id, prompt: `Error: ${err.message}`, estimated_tokens: 0, estimated_savings_tokens: 0 };
      }
    }
    renderSessionTab();
  });

  panel.querySelector('#btnCloseHandoff')?.addEventListener('click', () => {
    state.handoffOpen = false;
    renderSessionTab();
  });

  panel.querySelector('#btnHandoffCopy')?.addEventListener('click', () => {
    const val = panel.querySelector('#handoffPromptInput')?.value || state.handoffData?.prompt || '';
    void copyText(val, tr.handoffCopied);
  });

  panel.querySelector('#btnHandoffStart')?.addEventListener('click', async () => {
    const val = panel.querySelector('#handoffPromptInput')?.value || state.handoffData?.prompt || '';
    if (!val.trim()) return;
    if (window.sidecar?.agent?.startConversation) {
      try {
        await window.sidecar.agent.startConversation(val, state.handoffData?.new_title || '');
        showToast(tr.handoffStarted);
        state.handoffOpen = false;
        renderSessionTab();
        return;
      } catch (err) {
        await copyText(val, `${err.message} — ${tr.handoffCopied}`);
        return;
      }
    }
    await copyText(val, tr.handoffStandaloneNote);
  });

  panel.querySelectorAll('[data-jump-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.jumpStep);
      state.activeSubtab = 'steps';
      state.expandedStep = idx;
      state.highlightStep = idx;
      renderSessionTab();
      panel.querySelector(`.step-item[data-step="${idx}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  async function downloadExport(format) {
    try {
      const res = await doFetch(`/api/export?conversationId=${encodeURIComponent(report.session_id)}&format=${encodeURIComponent(format)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const filename = format === 'models-csv'
        ? `pulse-${report.session_id.slice(0, 8)}-models.csv`
        : `pulse-${report.session_id.slice(0, 8)}.${format}`;
      if (window.sidecar?.saveExport) {
        const text = await res.text();
        await window.sidecar.saveExport(filename, text);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      showToast(err.message);
    }
  }

  panel.querySelector('#btnExportCsv')?.addEventListener('click', () => void downloadExport('csv'));
  panel.querySelector('#btnExportModelsCsv')?.addEventListener('click', () => void downloadExport('models-csv'));
  panel.querySelector('#btnExportMd')?.addEventListener('click', () => void downloadExport('md'));

  panel.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSubtab = btn.dataset.subtab;
      renderSessionTab();
    });
  });

  panel.querySelectorAll('.step-item').forEach((el) => {
    const toggle = () => {
      const idx = Number(el.dataset.step);
      state.expandedStep = state.expandedStep === idx ? null : idx;
      state.highlightStep = state.expandedStep;
      renderSessionTab();
    };
    el.addEventListener('click', toggle);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle();
      }
    });
  });

  const stepMap = new Map((report.steps || []).map((s) => [s.step_index, s]));
  const showTip = (el, clientX, clientY) => {
    const s = stepMap.get(Number(el.dataset.step));
    if (!s) return;
    els.tooltip.innerHTML = `
      <div class="num" style="font-weight:700;padding-bottom:4px;margin-bottom:4px;border-bottom:1px solid var(--line)">
        ${esc(tr.stepPrefix)} #${s.step_index} · ${esc(tr.turnPrefix)} #${s.turn_index || 1}
      </div>
      <div class="dim" style="margin-bottom:4px">${esc(s.model_label || s.model)}</div>
      <div class="tt-row"><span>${esc(tr.colCost)}:</span><strong class="num" style="color:var(--green)">${fmtMoney(s.cost, rate)}</strong></div>
      <div class="tt-row"><span>${esc(tr.newIn)} / ${esc(tr.cached)} / ${esc(tr.output)}:</span><span class="num">${fmtTok(s.uncached_input_tokens)} / ${fmtTok(s.cached_tokens)} / ${fmtTok(s.output_tokens)}</span></div>
      <div class="tt-row"><span>${esc(tr.kpiCacheHit)}:</span><span class="num">${s.cache_hit_rate}%</span></div>
      ${s.tok_per_sec != null ? `<div class="tt-row"><span>${esc(tr.colSpeed)} / TTFT:</span><span class="num">${s.tok_per_sec} tok/s · ${s.ttft_sec ?? '—'}s</span></div>` : ''}
      <div class="tt-row"><span>${esc(tr.cumCost)}:</span><strong class="num">${fmtMoney(s.cum_cost, rate)}</strong></div>
      <div class="dim" style="margin-top:4px;font-size:10.5px">${esc(tr.clickToJump)}</div>
    `;
    positionTooltipAt(clientX, clientY);
  };

  panel.querySelectorAll('.chart-hit').forEach((el) => {
    el.addEventListener('mousemove', (e) => showTip(el, e.clientX, e.clientY));
    el.addEventListener('focus', () => {
      const rect = el.getBoundingClientRect();
      showTip(el, rect.left + rect.width / 2, rect.top);
    });
    el.addEventListener('mouseleave', hideTooltip);
    el.addEventListener('blur', hideTooltip);
    const jump = () => {
      hideTooltip();
      const idx = Number(el.dataset.step);
      state.activeSubtab = 'steps';
      state.expandedStep = idx;
      state.highlightStep = idx;
      renderSessionTab();
      panel.querySelector(`.step-item[data-step="${idx}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    el.addEventListener('click', jump);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        jump();
      }
    });
  });
}

/* Render Tab 2: Quota & Speed */
function renderQuotaTab() {
  const panel = els.panels.quota;
  const tr = t();
  const q = state.quotaReport;

  if (!q) {
    panel.innerHTML = `<div class="empty-box">${esc(tr.loading)}</div>`;
    return;
  }

  const notice = !q.connected && q.pools?.length === 0
    ? `<div class="banner">${esc(tr.quotaOffline)}</div>`
    : q.is_stale
      ? `<div class="banner">${esc(tr.quotaStale)}</div>`
      : '';

  const fetchedMs = q.fetched_at ? Date.parse(q.fetched_at) : NaN;
  const updatedStr = Number.isFinite(fetchedMs) ? new Date(fetchedMs).toLocaleTimeString([], { hour12: false }) : '—';
  const availAccounts = Array.isArray(q.available_accounts) ? q.available_accounts : [];
  const maskedCounts = new Map();
  for (const acc of availAccounts) {
    if (acc.email_masked) maskedCounts.set(acc.email_masked, (maskedCounts.get(acc.email_masked) || 0) + 1);
  }
  const hasAccountOverride = Boolean(state.settings?.selectedHubId || state.settings?.selectedAccountEmail);
  const hasUnmatchedOverride = hasAccountOverride && availAccounts.length > 0 && !availAccounts.some((a) => a.active);
  const showAccountSwitcher = availAccounts.length > 1 || hasUnmatchedOverride;
  const singleAcc = availAccounts.length === 1 ? availAccounts[0] : null;
  const singleAccWindows = singleAcc && Number(singleAcc.window_count || 1) > 1
    ? `<span title="${esc((singleAcc.workspace_names || []).join(', '))}">${Number(singleAcc.window_count)} ${esc(tr.windowsCount)} · </span>`
    : '';
  const switcherHtml = showAccountSwitcher ? `
    <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--line)">
      <div class="dim" style="font-size:11px;font-weight:600;margin-bottom:5px">${esc(tr.switchAccount)}</div>
      <div class="hub-switcher" style="margin-top:0;padding-top:0;border-top:none">
        <button type="button" class="hub-pill" data-select-hub="auto" aria-pressed="${!hasAccountOverride}" ${state.quotaRefreshing ? 'disabled' : ''}>${esc(tr.autoHub)}</button>
        ${availAccounts.map((acc) => {
          const isDupMask = acc.email_masked && (maskedCounts.get(acc.email_masked) || 0) > 1;
          const wsFallback = (!acc.email_masked || isDupMask) && acc.workspace_names?.length ? ` · ${acc.workspace_names[0]}` : '';
          const lbl = `${acc.email_masked || acc.hub_id}${acc.tier_name ? ` (${acc.tier_name})` : ''}${wsFallback}`;
          const wsTitle = acc.workspace_names?.length ? acc.workspace_names.join(', ') : '';
          return `<button type="button" class="hub-pill" data-select-hub="${esc(acc.hub_id)}" aria-pressed="${Boolean(acc.active)}"${wsTitle ? ` title="${esc(wsTitle)}"` : ''} ${state.quotaRefreshing ? 'disabled' : ''}>${esc(lbl)}</button>`;
        }).join('')}
      </div>
    </div>
  ` : '';

  const accountBar = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong>${esc(q.account?.tier_name || (q.connected ? 'Antigravity Hub' : tr.hubOffline))}</strong>
          <div class="dim" style="font-size:11.5px">
            ${q.account?.email_masked ? `${esc(q.account.email_masked)} · ` : ''}${singleAccWindows}${esc(tr.quotaUpdatedAt)} <span class="num">${esc(updatedStr)}</span>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <button type="button" id="btnIdeAccount">${esc(tr.ideAccountBtn)}</button>
          <button type="button" id="btnQuotaRefresh" ${state.quotaRefreshing ? 'disabled' : ''}>${esc(state.quotaRefreshing ? tr.quotaRefreshing : tr.refresh)}</button>
        </div>
      </div>
      ${switcherHtml}
    </div>
  `;

  const poolBar = (label, bucket) => {
    if (!bucket) return '';
    const rem = Number(bucket.remaining_pct ?? 0);
    const fillCls = rem <= 10 ? 'bad' : rem <= 25 ? 'warn' : '';
    return `
      <div class="pool-bar-row">
        <div class="pool-bar-label">
          <span>${esc(label)}</span>
          <span class="num"><strong>${rem}%</strong> ${esc(tr.remaining)} · ${esc(tr.resetIn)} ${esc(fmtCountdown(bucket.reset_in_sec))}</span>
        </div>
        <div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${rem}%"></div></div>
      </div>
    `;
  };

  const renderPoolForecast = (p) => {
    const fc = p.forecast;
    if (!fc) return '';
    let cls = '';
    let mainTxt = tr.burnIdle;
    if (fc.status === 'exhausted') {
      cls = 'critical';
      mainTxt = `${tr.burnExhausted}${fc.reset_in_sec > 0 ? ` · ${tr.resetIn} ${fmtCountdown(fc.reset_in_sec)}` : ''}`;
    } else if (fc.burn_rate_pct_per_hour > 0 && fc.eta_exhaust_sec !== null) {
      cls = fc.severity === 'critical' ? 'critical' : fc.will_exhaust_before_reset ? 'warn' : 'safe';
      const etaTxt = `${tr.burnEtaPrefix}${fmtCountdown(fc.eta_exhaust_sec)}`;
      const vsReset = fc.will_exhaust_before_reset && fc.margin_before_reset_sec > 0
        ? ` (${fmtCountdown(fc.margin_before_reset_sec)} ${tr.burnEarlierPrefix})`
        : ` · ${tr.burnSafe}`;
      mainTxt = `${etaTxt}${vsReset}`;
    }
    const rateTxt = fc.burn_rate_pct_per_hour > 0 ? `${fc.burn_rate_pct_per_hour}%/h` : '';
    const tipHtml = fc.switch_hint ? `<div class="switch-tip">💡 ${esc(fc.switch_hint)}</div>` : '';
    return `
      <div class="burn-line ${cls}">
        <span>${esc(mainTxt)}</span>
        ${rateTxt ? `<span class="num">${esc(tr.burnRateLabel)}: <strong>${esc(rateTxt)}</strong></span>` : ''}
      </div>
      ${tipHtml}
    `;
  };

  const alerts = Array.isArray(q.alerts) ? q.alerts : [];
  const alertsHtml = alerts.length > 0 ? `
    <div class="alert-stack" role="region" aria-label="${esc(tr.alertsTitle)}">
      ${alerts.map((al) => `
        <div class="alert-card ${al.severity === 'critical' ? 'critical' : 'warn'}">
          <div><strong>⚠</strong> ${esc(al.message)}</div>
          ${al.switch_hint ? `<div class="alert-tip">💡 ${esc(al.switch_hint)}</div>` : ''}
        </div>
      `).join('')}
    </div>
  ` : '';

  const rate = state.settings.usdToVnd || 25500;
  const budget = q.budget;
  const renderBudgetBox = (label, b) => {
    if (!b || !b.enabled) return '';
    const pct = Math.min(100, Math.max(0, Number(b.used_pct || 0)));
    const rawPct = Math.round(Number(b.used_pct || 0));
    const badgeCls = b.status === 'exceeded' ? 'bad' : b.status === 'warn' ? 'warn' : 'good';
    const badgeTxt = b.status === 'exceeded' ? tr.budgetExceededBadge : b.status === 'warn' ? tr.budgetWarnBadge : tr.budgetOk;
    const fillCls = b.status === 'exceeded' ? 'bad' : b.status === 'warn' ? 'warn' : '';
    return `
      <div class="budget-box">
        <div class="budget-hdr">
          <strong>${esc(label)}</strong>
          <span class="pill ${badgeCls} num">${esc(badgeTxt)} (${rawPct}%)</span>
        </div>
        <div class="num" style="font-size:12px">
          <strong>${fmtMoneyPrimary(b.spent_usd, rate)}</strong> <span class="dim">/ ${fmtMoneyPrimary(b.budget_usd, rate)}</span>
        </div>
        <div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${pct}%"></div></div>
        <div class="budget-meta num">
          <span>${esc(tr.budgetRemaining)}: ${fmtMoneyPrimary(b.remaining_usd, rate)}</span>
          ${b.projected_usd != null ? `<span>${esc(tr.budgetProjected)}: ${fmtMoneyPrimary(b.projected_usd, rate)}</span>` : ''}
        </div>
      </div>
    `;
  };

  const hasAnyBudget = Boolean(budget?.daily?.enabled || budget?.monthly?.enabled);
  const budgetCardHtml = budget ? `
    <div class="card budget-card">
      <div class="pool-hdr" style="margin-bottom:${hasAnyBudget ? 8 : 4}px">
        <strong>${esc(tr.budgetTitle)}</strong>
        <button type="button" id="btnOpenBudgetSettings" class="btn-pill">${esc(tr.budgetConfigureBtn)}</button>
      </div>
      ${hasAnyBudget ? `
        <div class="budget-grid">
          ${renderBudgetBox(tr.budgetDaily, budget.daily)}
          ${renderBudgetBox(tr.budgetMonthly, budget.monthly)}
        </div>
      ` : `<div class="dim" style="font-size:11.5px;line-height:1.45">${esc(tr.budgetNotSet)}</div>`}
    </div>
  ` : '';

  const poolsHtml = (q.pools || []).map((p) => `
    <div class="pool-card">
      <div class="pool-hdr">
        <strong>${esc(p.pool_label)}</strong>
        <span class="pill num">${p.tightest_remaining_pct}% ${esc(tr.remaining)}</span>
      </div>
      ${poolBar(tr.quota5h, p.bucket_5h)}
      ${poolBar(tr.quotaWeekly, p.bucket_weekly)}
      ${renderPoolForecast(p)}
      ${p.models?.length ? `<div class="meta-row" style="margin-top:8px">${p.models.map((m) => `<span class="pill">${esc(m)}</span>`).join('')}</div>` : ''}
    </div>
  `).join('');

  const modelRows = (q.model_quotas || []).map((m) => `
    <tr>
      <td data-value="${esc(m.label)}">
        <strong>${esc(m.label)}</strong>
        ${m.tag_title ? `<span class="pill" style="margin-left:4px">${esc(m.tag_title)}</span>` : ''}
      </td>
      <td data-value="${m.available ? 2 : m.exhausted ? 1 : 0}">
        <span class="pill ${m.available ? 'model' : m.exhausted ? 'bad' : ''}">${esc(m.available ? tr.available : m.exhausted ? tr.burnExhausted : tr.unavailable)}</span>
      </td>
      <td class="num" data-value="${m.remaining_pct ?? -1}">${m.remaining_pct != null ? `${m.remaining_pct}%` : '—'}</td>
      <td class="num" data-value="${m.reset_in_sec || 0}">${m.reset_in_sec ? esc(fmtCountdown(m.reset_in_sec)) : '—'}</td>
    </tr>
  `).join('');

  panel.innerHTML = `
    ${alertsHtml}
    ${notice}
    ${accountBar}
    ${budgetCardHtml}
    <h3 class="section-title" style="margin:4px 0 8px">${esc(tr.quotaTitle)}</h3>
    ${poolsHtml || `<div class="empty-box">${esc(tr.quotaOffline)}</div>`}
    ${modelRows ? `
      <div class="table-scroll" role="region" aria-label="${esc(tr.modelsQuotaTitle)}" tabindex="0" style="margin-top:10px">
        <table class="data-table" data-sortable>
          <caption>${esc(tr.modelsQuotaTitle)}</caption>
          <thead>
            <tr>
              <th scope="col" data-type="string"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colModel)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colStatus)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colRemaining)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colReset)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            </tr>
          </thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>
    ` : ''}
  `;

  panel.querySelector('#btnIdeAccount')?.addEventListener('click', () => {
    if (window.sidecar?.openIdeAccount) {
      void window.sidecar.openIdeAccount().catch((err) => showToast(err?.message || tr.ideAccountHint));
    } else {
      showToast(tr.ideAccountHint);
    }
  });
  panel.querySelector('#btnOpenBudgetSettings')?.addEventListener('click', () => {
    switchTab('settings');
  });
  panel.querySelector('#btnQuotaRefresh')?.addEventListener('click', () => void loadQuota(true, true));
  panel.querySelectorAll('[data-select-hub]').forEach((btn) => {
    btn.addEventListener('click', () => void selectQuotaHub(btn.dataset.selectHub));
  });
  bindSortableTables(panel);
}

/* Render Tab 3: History */
function buildDailyChartSvg(dailySeries, rate) {
  if (!dailySeries || dailySeries.length === 0) return '';
  const slice = dailySeries.slice(-30);
  const W = 560;
  const H = 150;
  const padL = 44;
  const padR = 12;
  const padT = 12;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxCost = Math.max(0.0001, ...slice.map((d) => d.cost_usd || 0));
  const stepW = plotW / slice.length;
  const barW = Math.max(5, Math.min(26, stepW * 0.68));

  const bars = slice.map((d, i) => {
    const cx = padL + i * stepW + stepW / 2;
    const h = ((d.cost_usd || 0) / maxCost) * plotH;
    const y = padT + plotH - h;
    return `
      <g class="hist-bar" data-idx="${i}" tabindex="0" role="button" aria-label="${esc(d.date)}: ${esc(fmtMoney(d.cost_usd, rate))}">
        <rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" fill="var(--accent)" rx="2.5" />
      </g>
    `;
  }).join('');

  return `
    <div class="card">
      <h3 class="section-title" style="margin-bottom:8px">${esc(t().histDailyTitle)}</h3>
      <svg class="svg-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t().histDailyTitle)}">
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--line)" />
        <text x="${padL - 5}" y="${padT + 8}" text-anchor="end" fill="var(--dim)" font-size="9.5">${fmtUsd(maxCost)}</text>
        ${bars}
        <text x="${padL}" y="${H - 6}" fill="var(--dim)" font-size="10">${esc(slice[0].date)}</text>
        <text x="${W - padR}" y="${H - 6}" text-anchor="end" fill="var(--dim)" font-size="10">${esc(slice[slice.length - 1].date)}</text>
      </svg>
    </div>
  `;
}

function renderHistoryTab() {
  const panel = els.panels.history;
  const tr = t();
  const h = state.historyReport;

  const rangeButtons = ['today', '7d', '30d', 'all'].map((rk) => `
    <button type="button" data-range="${rk}" aria-pressed="${state.historyRange === rk}">${esc(tr.ranges[rk])}</button>
  `).join('');

  if (!h) {
    panel.innerHTML = `<div class="range-bar">${rangeButtons}</div><div class="empty-box">${esc(tr.loading)}</div>`;
    return;
  }

  if (h.error) {
    panel.innerHTML = `<div class="empty-box">${esc(tr.loadError)}: ${esc(h.error)}</div><div class="opt-actions"><button type="button" id="btnRetryHistory">${esc(tr.retry)}</button></div>`;
    panel.querySelector('#btnRetryHistory')?.addEventListener('click', () => {
      state.historyReport = null;
      void loadHistory(true);
    });
    return;
  }

  const rate = h.usd_to_vnd || state.settings.usdToVnd;
  const tot = h.totals || {};

  const modelRows = (h.model_rankings || []).map((m) => `
    <tr>
      <td data-value="${esc(m.label || m.model)}"><strong>${esc(m.label || m.model)}</strong></td>
      <td class="num" data-value="${m.sessions}">${m.sessions}</td>
      <td class="num" data-value="${m.calls}">${m.calls}</td>
      <td class="num" data-value="${m.input_tokens + m.output_tokens}">${fmtTok(m.input_tokens + m.output_tokens)}</td>
      <td class="num" data-value="${m.cost_usd}"><strong>${fmtMoneyPrimary(m.cost_usd, rate)}</strong></td>
    </tr>
  `).join('');

  const topIds = new Set((h.top_sessions || []).slice(0, 3).map((s) => s.session_id));
  const recentHtml = (h.recent_sessions || []).map((s) => `
    <button type="button" class="sess-row" data-open-session="${esc(s.session_id)}">
      <div class="sess-row-main">
        <div class="sess-row-title">${esc(s.title)}</div>
        <div class="sess-row-sub num">
          ${esc(s.primary_model_label || s.primary_model)} · ${fmtTime(s.last_timestamp)} · ${s.user_turn_count} ${esc(tr.turnPrefix)} · ${fmtTok(s.total_tokens)} tok
          ${topIds.has(s.session_id) ? `<span class="pill warn" style="margin-left:4px">${esc(tr.histTopBadge)}</span>` : ''}
        </div>
      </div>
      <div class="sess-row-right num">
        <div>${fmtMoneyPrimary(s.cost_usd, rate)}</div>
        ${fmtMoneySecondary(s.cost_usd, rate) ? `<div class="dim" style="font-size:10.5px;font-weight:600">${fmtMoneySecondary(s.cost_usd, rate)}</div>` : ''}
      </div>
    </button>
  `).join('');

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <h3 class="section-title">${esc(tr.historyTitle)}</h3>
      <div class="range-bar" style="margin:0">${rangeButtons}</div>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-title">${esc(tr.histSessions)}</div>
        <div class="kpi-val num">${tot.sessions ?? 0}</div>
        <div class="kpi-sub num">${tot.turns ?? 0} ${esc(tr.histTurns)} · ${tot.calls ?? 0} ${esc(tr.colCalls)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.histTokens)}</div>
        <div class="kpi-val num">${fmtTok(tot.total_tokens)}</div>
        <div class="kpi-sub num">${esc(tr.kpiCacheHit)}: ${tot.cache_hit_pct ?? 0}%</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.histCost)}</div>
        <div class="kpi-val num" style="color:var(--green)">${fmtMoneyPrimary(tot.cost_usd, rate)}</div>
        <div class="kpi-sub num">${fmtMoneySecondary(tot.cost_usd, rate) || 'USD'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">${esc(tr.kpiSaved)}</div>
        <div class="kpi-val num" style="color:var(--cyan)">${fmtMoneyPrimary(tot.cache_saved_usd, rate)}</div>
        <div class="kpi-sub num">${fmtMoneySecondary(tot.cache_saved_usd, rate) || fmtTok(tot.cached_tokens)}</div>
      </div>
    </div>

    ${buildDailyChartSvg(h.daily_series, rate)}

    ${modelRows ? `
      <div class="table-scroll" role="region" aria-label="${esc(tr.histModelsTitle)}" tabindex="0" style="margin-bottom:10px">
        <table class="data-table" data-sortable>
          <caption>${esc(tr.histModelsTitle)}</caption>
          <thead>
            <tr>
              <th scope="col" data-type="string"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colModel)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colSessions)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCalls)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.tokensLabel)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              <th scope="col" class="num" data-type="number" aria-sort="descending"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCost)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            </tr>
          </thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>
    ` : ''}

    <div class="card">
      <h3 class="section-title" style="margin-bottom:8px">${esc(tr.histRecentTitle)}</h3>
      ${recentHtml || `<div class="dim">—</div>`}
    </div>
  `;

  panel.querySelectorAll('[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.historyRange = btn.dataset.range;
      void loadHistory(true);
    });
  });

  panel.querySelectorAll('[data-open-session]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedSessionId = btn.dataset.openSession;
      resetSessionScopedState();
      selectTab('session');
      void loadSession(true);
    });
  });

  const slice = (h.daily_series || []).slice(-30);
  panel.querySelectorAll('.hist-bar').forEach((el) => {
    const show = (clientX, clientY) => {
      const d = slice[Number(el.dataset.idx)];
      if (!d) return;
      els.tooltip.innerHTML = `
        <div style="font-weight:700;margin-bottom:3px">${esc(d.date)}</div>
        <div class="tt-row"><span>${esc(tr.colCost)}:</span><strong class="num" style="color:var(--green)">${fmtMoney(d.cost_usd, rate)}</strong></div>
        <div class="tt-row"><span>Tokens:</span><span class="num">${fmtTok(d.total_tokens)} (${d.calls} ${esc(tr.colCalls)})</span></div>
        <div class="tt-row"><span>${esc(tr.kpiSaved)}:</span><span class="num">${fmtMoney(d.saved_usd, rate)}</span></div>
      `;
      positionTooltipAt(clientX, clientY);
    };
    el.addEventListener('mousemove', (e) => show(e.clientX, e.clientY));
    el.addEventListener('focus', () => {
      const box = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 100, top: 100, width: 10 };
      show(box.left + box.width / 2, box.top);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const box = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 100, top: 100, width: 10 };
        show(box.left + box.width / 2, box.top);
      } else if (e.key === 'Escape') {
        hideTooltip();
      }
    });
    el.addEventListener('blur', hideTooltip);
    el.addEventListener('mouseleave', hideTooltip);
  });

  bindSortableTables(panel);
}

/* Render Tab 4: Settings */
async function loadPricingCatalog() {
  try {
    const data = await apiGet('/api/pricing');
    if (data && !data.error) {
      state.pricingCatalog = data;
      if (data.custom_pricing && typeof data.custom_pricing === 'object') {
        state.settings = { ...state.settings, customPricing: data.custom_pricing };
      }
      if (state.activeTab === 'settings') renderSettingsTab();
    }
  } catch {
    // ignore transient fetch error
  }
}

async function applyCustomPricingUpdate(payload) {
  const res = await apiPost('/api/pricing', payload);
  if (res?.error) throw new Error(String(res.error));
  state.pricingCatalog = res;
  state.settings = { ...state.settings, customPricing: res.custom_pricing || {} };
  state.lastSessionSig = '';
  state.historyReport = null;
  state.optimizeHistoryReport = null;
  await Promise.all([loadSession(true), loadQuota(false)]);
  renderActiveTab();
  showToast(t().cpSavedToast);
}

function renderSettingsTab() {
  const panel = els.panels.settings;
  const tr = t();
  const s = state.settings;
  const customMap = (s.customPricing && typeof s.customPricing === 'object') ? s.customPricing : {};
  const customEntries = Object.entries(customMap).sort((a, b) => a[0].localeCompare(b[0]));

  const catalogModels = Array.isArray(state.pricingCatalog?.models) ? state.pricingCatalog.models : [];
  const suggestionMap = new Map();
  for (const m of state.sessionReport?.models || []) {
    if (m?.model) {
      suggestionMap.set(String(m.model).toLowerCase(), {
        input: m.input_rate ?? '',
        cache: m.cache_rate ?? '',
        output: m.output_rate ?? '',
      });
    }
  }
  for (const m of catalogModels) {
    if (m?.model && !suggestionMap.has(m.model)) {
      suggestionMap.set(m.model, { input: m.input, cache: m.cache, output: m.output });
    }
  }
  const suggestionOptions = Array.from(suggestionMap.keys())
    .sort()
    .map((k) => `<option value="${esc(k)}"></option>`)
    .join('');

  const customRowsHtml = customEntries.length > 0
    ? `
      <div class="table-scroll" role="region" aria-label="${esc(tr.customPricingTitle)}" tabindex="0" style="margin-top:10px">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">${esc(tr.cpModelLabel)}</th>
              <th scope="col" class="num">${esc(tr.colNewInput)}</th>
              <th scope="col" class="num">${esc(tr.colCacheRead)}</th>
              <th scope="col" class="num">${esc(tr.colOutput)}</th>
              <th scope="col"></th>
            </tr>
          </thead>
          <tbody>
            ${customEntries.map(([modelKey, r]) => `
              <tr>
                <td><code style="font-size:11px">${esc(modelKey)}</code></td>
                <td class="num">$${Number(r.input ?? 0)}</td>
                <td class="num">$${Number(r.cache ?? 0)}</td>
                <td class="num">$${Number(r.output ?? 0)}</td>
                <td>
                  <span class="cp-row-actions">
                    <button type="button" data-cp-edit="${esc(modelKey)}">${esc(tr.cpEditBtn)}</button>
                    <button type="button" data-cp-del="${esc(modelKey)}">${esc(tr.cpDeleteBtn)}</button>
                  </span>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `
    : `<div class="dim" style="font-size:11.5px;margin-top:8px">${esc(tr.cpEmpty)}</div>`;

  panel.innerHTML = `
    <div class="card">
      <h3 id="settingsHeading" class="section-title" style="margin-bottom:10px">${esc(tr.settingsTitle)}</h3>
      <form id="settingsForm" class="form-grid" aria-labelledby="settingsHeading">
        <div class="field">
          <label for="setLang">${esc(tr.setLang)}</label>
          <select id="setLang" name="language">
            ${LANG_OPTIONS.map((opt) => `<option value="${esc(opt.code)}" ${s.language === opt.code ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="setCurrency">${esc(tr.setCurrency)}</label>
          <select id="setCurrency" name="currency">
            <option value="USD" ${s.currency === 'USD' ? 'selected' : ''}>${esc(tr.setCurrencyUsd)}</option>
            <option value="BOTH" ${s.currency === 'BOTH' ? 'selected' : ''}>${esc(tr.setCurrencyBoth)}</option>
            <option value="LOCAL" ${s.currency === 'LOCAL' || s.currency === 'VND' ? 'selected' : ''}>${esc(tr.setCurrencyVnd)}</option>
          </select>
        </div>
        <div class="field">
          <label for="setLocalCurrency">${esc(tr.setLocalCurrency)}</label>
          <select id="setLocalCurrency" name="localCurrency">
            ${Object.values(CURRENCY_PRESETS).map((p) => `<option value="${esc(p.code)}" ${(s.currency === 'VND' ? 'VND' : (s.localCurrency || 'EUR')) === p.code ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="setRate">${esc(tr.setRate)}</label>
          <input id="setRate" name="fxRate" type="number" min="0.01" max="200000" step="any" value="${esc(s.localCurrency === 'VND' ? (s.fxRate || s.usdToVnd) : (s.fxRate ?? 0.92))}" />
        </div>
        <div class="field">
          <label for="setCtxMode">${esc(tr.setCtxMode)}</label>
          <select id="setCtxMode" name="ctxCritMode">
            <option value="auto" ${s.ctxCritMode === 'auto' ? 'selected' : ''}>${esc(tr.setCtxAuto)}</option>
            <option value="200k" ${s.ctxCritMode === '200k' ? 'selected' : ''}>${esc(tr.setCtx200k)}</option>
            <option value="model" ${s.ctxCritMode === 'model' ? 'selected' : ''}>${esc(tr.setCtxModel)}</option>
          </select>
        </div>
        <div class="field">
          <label for="setPoll">${esc(tr.setPoll)}</label>
          <select id="setPoll" name="pollIntervalMs">
            <option value="1500" ${s.pollIntervalMs === 1500 ? 'selected' : ''}>1.5s</option>
            <option value="3000" ${s.pollIntervalMs === 3000 ? 'selected' : ''}>3s</option>
            <option value="5000" ${s.pollIntervalMs === 5000 ? 'selected' : ''}>5s</option>
            <option value="10000" ${s.pollIntervalMs === 10000 ? 'selected' : ''}>10s</option>
          </select>
        </div>
        <div class="field" style="padding-top:6px;border-top:1px solid var(--line)">
          <strong style="font-size:12px">${esc(tr.setBudgetSection)}</strong>
        </div>
        <div class="field">
          <label for="setDailyBudget">${esc(tr.setDailyBudget)}</label>
          <input id="setDailyBudget" name="dailyBudgetUsd" type="number" min="0" max="100000" step="0.5" value="${esc(s.dailyBudgetUsd ?? 0)}" />
          <span class="field-sub num" id="dailyBudgetVnd">${Number(s.dailyBudgetUsd) > 0 ? `≈ ${fmtLocal(Number(s.dailyBudgetUsd), s.usdToVnd)}` : ''}</span>
        </div>
        <div class="field">
          <label for="setMonthlyBudget">${esc(tr.setMonthlyBudget)}</label>
          <input id="setMonthlyBudget" name="monthlyBudgetUsd" type="number" min="0" max="1000000" step="1" value="${esc(s.monthlyBudgetUsd ?? 0)}" />
          <span class="field-sub num" id="monthlyBudgetVnd">${Number(s.monthlyBudgetUsd) > 0 ? `≈ ${fmtLocal(Number(s.monthlyBudgetUsd), s.usdToVnd)}` : ''}</span>
        </div>
        <div class="field">
          <label for="setBudgetWarnPct">${esc(tr.setBudgetWarnPct)}</label>
          <input id="setBudgetWarnPct" name="budgetWarnPct" type="number" min="50" max="99" step="1" value="${esc(s.budgetWarnPct ?? 80)}" />
        </div>
        <label class="check-row">
          <input type="checkbox" name="proactiveAlerts" ${s.proactiveAlerts !== false ? 'checked' : ''} />
          <span>${esc(tr.setProactiveAlerts)}</span>
        </label>
        <label class="check-row">
          <input type="checkbox" name="showTokenChartLine" ${s.showTokenChartLine ? 'checked' : ''} />
          <span>${esc(tr.setChartLine)}</span>
        </label>
        <div>
          <button type="submit" class="btn-primary">${esc(tr.saveSettings)}</button>
        </div>
      </form>
    </div>

    <div class="card cp-card">
      <div class="cp-hdr">
        <h3 id="customPricingTitle" class="section-title" style="margin:0">${esc(tr.customPricingTitle)}</h3>
        ${customEntries.length > 0 ? `<span class="pill model num">${customEntries.length} ${esc(tr.cpActiveCount)}</span>` : ''}
      </div>
      <p class="dim" style="margin:0 0 10px;font-size:11.5px;line-height:1.45">${esc(tr.customPricingDesc)}</p>
      <form id="customPricingForm" class="form-grid" aria-labelledby="customPricingTitle" novalidate>
        <div class="field">
          <label for="cpModel">${esc(tr.cpModelLabel)}</label>
          <input id="cpModel" name="model" type="text" list="cpModelList" aria-describedby="cpModelHint" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" maxlength="120" required />
          <datalist id="cpModelList">${suggestionOptions}</datalist>
          <span id="cpModelHint" class="field-hint">${esc(tr.cpModelHint)}</span>
        </div>
        <div class="cp-rate-grid">
          <div class="field">
            <label for="cpInput">${esc(tr.cpInputLabel)}</label>
            <input id="cpInput" name="input" type="number" min="0" max="10000" step="any" inputmode="decimal" required />
          </div>
          <div class="field">
            <label for="cpCache">${esc(tr.cpCacheLabel)}</label>
            <input id="cpCache" name="cache" type="number" min="0" max="10000" step="any" inputmode="decimal" required />
          </div>
          <div class="field">
            <label for="cpOutput">${esc(tr.cpOutputLabel)}</label>
            <input id="cpOutput" name="output" type="number" min="0" max="10000" step="any" inputmode="decimal" required />
          </div>
        </div>
        <p id="cpError" class="cp-err" role="alert" aria-live="polite" hidden></p>
        <div class="cp-actions">
          <button type="submit" class="btn-primary">${esc(tr.cpAddBtn)}</button>
          ${customEntries.length > 0 ? `<button type="button" id="btnCpReset">${esc(tr.cpResetBtn)}</button>` : ''}
        </div>
      </form>
      ${customRowsHtml}
      <details class="cp-json-box">
        <summary>${esc(tr.cpJsonTitle)}</summary>
        <textarea id="cpJsonInput" class="cp-json-ta" spellcheck="false" placeholder="${esc(tr.cpJsonPlaceholder)}">${esc(customEntries.length > 0 ? JSON.stringify(customMap, null, 2) : '')}</textarea>
        <input id="cpJsonFile" type="file" accept=".json,application/json" class="sr-only" />
        <div class="cp-actions">
          <button type="button" id="btnCpLoadFile">${esc(tr.cpLoadFileBtn)}</button>
          <button type="button" id="btnCpImportMerge" class="btn-primary">${esc(tr.cpImportMergeBtn)}</button>
          <button type="button" id="btnCpImportReplace">${esc(tr.cpImportReplaceBtn)}</button>
          <button type="button" id="btnCpExportJson">${esc(tr.cpExportJsonBtn)}</button>
        </div>
      </details>
    </div>

    <div class="card support-card">
      <h3 class="section-title" style="margin-bottom:5px">${esc(tr.supportTitle)}</h3>
      <p class="dim" style="margin:0 0 10px;font-size:11.5px;line-height:1.45">${esc(tr.supportDesc)}</p>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <button type="button" id="btnSupportSettings" class="btn-support">☕ ${esc(tr.supportBtn)}</button>
        <span class="dim" style="font-size:11px;word-break:break-all">${esc(resolveSupportUrl())}</span>
      </div>
    </div>

    <div class="card">
      <h3 class="section-title" style="margin-bottom:5px">${esc(tr.standaloneHintTitle)}</h3>
      <p class="dim" style="margin:0 0 8px;font-size:11.5px">${esc(tr.standaloneHintDesc)}</p>
      <div class="code-box">node ~/.gemini/config/plugins/antigravity-pulse/sidecars/pulse/standalone.mjs --port 8787</div>
    </div>
  `;

  panel.querySelector('#btnSupportSettings')?.addEventListener('click', () => {
    void openExternalUrl(resolveSupportUrl());
  });

  const updateBudgetPreview = () => {
    const codeNow = String(panel.querySelector('#setLocalCurrency')?.value || s.localCurrency || 'EUR');
    const rateNow = Number(panel.querySelector('#setRate')?.value || CURRENCY_PRESETS[codeNow]?.defaultRate || 1);
    const dVal = Number(panel.querySelector('#setDailyBudget')?.value || 0);
    const mVal = Number(panel.querySelector('#setMonthlyBudget')?.value || 0);
    const dEl = panel.querySelector('#dailyBudgetVnd');
    const mEl = panel.querySelector('#monthlyBudgetVnd');
    if (dEl) dEl.textContent = dVal > 0 ? `≈ ${fmtLocal(dVal, s.usdToVnd, codeNow, rateNow)}` : '';
    if (mEl) mEl.textContent = mVal > 0 ? `≈ ${fmtLocal(mVal, s.usdToVnd, codeNow, rateNow)}` : '';
  };
  panel.querySelector('#setLocalCurrency')?.addEventListener('change', (e) => {
    const code = String(e.target.value || 'EUR').toUpperCase();
    const preset = CURRENCY_PRESETS[code];
    const rateInput = panel.querySelector('#setRate');
    if (preset && rateInput) {
      rateInput.value = String(code === 'VND' ? (s.usdToVnd || preset.defaultRate) : preset.defaultRate);
    }
    updateBudgetPreview();
  });
  panel.querySelector('#setDailyBudget')?.addEventListener('input', updateBudgetPreview);
  panel.querySelector('#setMonthlyBudget')?.addEventListener('input', updateBudgetPreview);
  panel.querySelector('#setRate')?.addEventListener('input', updateBudgetPreview);

  panel.querySelector('#settingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const localCurrency = String(fd.get('localCurrency') || s.localCurrency || 'EUR').toUpperCase();
    const fxRate = Number(fd.get('fxRate'));
    const payload = {
      language: fd.get('language'),
      currency: fd.get('currency'),
      localCurrency,
      fxRate,
      ...(localCurrency === 'VND' && Number.isFinite(fxRate) ? { usdToVnd: Math.round(fxRate) } : {}),
      ctxCritMode: fd.get('ctxCritMode'),
      pollIntervalMs: Number(fd.get('pollIntervalMs')),
      dailyBudgetUsd: Number(fd.get('dailyBudgetUsd') || 0),
      monthlyBudgetUsd: Number(fd.get('monthlyBudgetUsd') || 0),
      budgetWarnPct: Number(fd.get('budgetWarnPct') || 80),
      proactiveAlerts: fd.get('proactiveAlerts') === 'on',
      showTokenChartLine: fd.get('showTokenChartLine') === 'on',
    };
    try {
      const saved = await apiPost('/api/settings', payload);
      if (saved?.error) throw new Error(String(saved.error));
      state.settings = { ...state.settings, ...saved };
      state.seenAlertKeys.clear();
      restartPollTimer();
      renderChrome();
      await Promise.all([loadSession(true), loadQuota(false)]);
      renderActiveTab();
      showToast(t().savedToast);
    } catch (err) {
      showToast(err?.message || 'Error');
    }
  });

  const cpForm = panel.querySelector('#customPricingForm');
  const cpModelEl = panel.querySelector('#cpModel');
  const cpInputEl = panel.querySelector('#cpInput');
  const cpCacheEl = panel.querySelector('#cpCache');
  const cpOutputEl = panel.querySelector('#cpOutput');
  const cpErrorEl = panel.querySelector('#cpError');
  const setCpError = (msg, focusEl = null) => {
    if (!cpErrorEl) return;
    cpErrorEl.textContent = msg || '';
    cpErrorEl.hidden = !msg;
    if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
  };

  const prefillRatesForModel = (rawKey) => {
    const key = String(rawKey || '').trim().toLowerCase();
    if (!key) return;
    const hit = customMap[key] || suggestionMap.get(key);
    if (!hit) return;
    if (cpInputEl && cpInputEl.value === '' && hit.input !== '' && hit.input !== undefined) cpInputEl.value = String(hit.input);
    if (cpCacheEl && cpCacheEl.value === '' && hit.cache !== '' && hit.cache !== undefined) cpCacheEl.value = String(hit.cache);
    if (cpOutputEl && cpOutputEl.value === '' && hit.output !== '' && hit.output !== undefined) cpOutputEl.value = String(hit.output);
  };

  cpModelEl?.addEventListener('change', () => prefillRatesForModel(cpModelEl.value));
  [cpModelEl, cpInputEl, cpCacheEl, cpOutputEl].forEach((inp) => {
    inp?.addEventListener('input', () => {
      inp.removeAttribute('aria-invalid');
      setCpError('');
    });
  });

  cpForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const modelKey = String(cpModelEl?.value || '').trim().toLowerCase();
    if (!modelKey || modelKey === '__proto__' || modelKey === 'constructor' || modelKey === 'prototype') {
      cpModelEl?.setAttribute('aria-invalid', 'true');
      setCpError(tr.cpInvalidModel, cpModelEl);
      return;
    }
    const inVal = Number(cpInputEl?.value);
    const cacheVal = Number(cpCacheEl?.value);
    const outVal = Number(cpOutputEl?.value);
    const invalidRate = (v, raw) => raw === '' || !Number.isFinite(v) || v < 0 || v > 10000;
    if (invalidRate(inVal, cpInputEl?.value)) {
      cpInputEl?.setAttribute('aria-invalid', 'true');
      setCpError(tr.cpInvalidRate, cpInputEl);
      return;
    }
    if (invalidRate(cacheVal, cpCacheEl?.value)) {
      cpCacheEl?.setAttribute('aria-invalid', 'true');
      setCpError(tr.cpInvalidRate, cpCacheEl);
      return;
    }
    if (invalidRate(outVal, cpOutputEl?.value)) {
      cpOutputEl?.setAttribute('aria-invalid', 'true');
      setCpError(tr.cpInvalidRate, cpOutputEl);
      return;
    }
    try {
      await applyCustomPricingUpdate({
        mode: 'merge',
        customPricing: { [modelKey]: { input: inVal, cache: cacheVal, output: outVal } },
      });
    } catch (err) {
      setCpError(err?.message || 'Error');
    }
  });

  panel.querySelectorAll('[data-cp-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.cpEdit;
      const r = customMap[key];
      if (!key || !r) return;
      if (cpModelEl) cpModelEl.value = key;
      if (cpInputEl) cpInputEl.value = String(r.input ?? 0);
      if (cpCacheEl) cpCacheEl.value = String(r.cache ?? 0);
      if (cpOutputEl) cpOutputEl.value = String(r.output ?? 0);
      setCpError('');
      cpInputEl?.focus();
    });
  });

  panel.querySelectorAll('[data-cp-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.cpDel;
      if (!key) return;
      btn.disabled = true;
      try {
        await applyCustomPricingUpdate({ mode: 'delete', model: key });
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Error');
      }
    });
  });

  panel.querySelector('#btnCpReset')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      await applyCustomPricingUpdate({ mode: 'reset' });
    } catch (err) {
      e.currentTarget.disabled = false;
      showToast(err?.message || 'Error');
    }
  });

  const cpJsonTa = panel.querySelector('#cpJsonInput');
  const cpJsonFile = panel.querySelector('#cpJsonFile');
  panel.querySelector('#btnCpLoadFile')?.addEventListener('click', () => cpJsonFile?.click());
  cpJsonFile?.addEventListener('change', () => {
    const file = cpJsonFile.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (cpJsonTa) cpJsonTa.value = String(reader.result || '');
    };
    reader.readAsText(file);
  });

  const runJsonImport = async (mode) => {
    const rawText = String(cpJsonTa?.value || '').trim();
    if (!rawText) {
      setCpError(tr.cpInvalidJson, cpJsonTa);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      setCpError(tr.cpInvalidJson, cpJsonTa);
      return;
    }
    const targetObj = parsed && typeof parsed === 'object' && parsed.pricing && typeof parsed.pricing === 'object'
      ? parsed.pricing
      : parsed;
    if (!targetObj || typeof targetObj !== 'object' || Array.isArray(targetObj) || Object.keys(targetObj).length === 0) {
      setCpError(tr.cpInvalidJson, cpJsonTa);
      return;
    }
    try {
      setCpError('');
      await applyCustomPricingUpdate({ mode, customPricing: targetObj });
    } catch (err) {
      setCpError(err?.message || tr.cpInvalidJson);
    }
  };

  panel.querySelector('#btnCpImportMerge')?.addEventListener('click', () => void runJsonImport('merge'));
  panel.querySelector('#btnCpImportReplace')?.addEventListener('click', () => void runJsonImport('replace'));
  panel.querySelector('#btnCpExportJson')?.addEventListener('click', async () => {
    const exportObj = customEntries.length > 0
      ? customMap
      : Object.fromEntries(catalogModels.slice(0, 20).map((m) => [m.model, { input: m.input, cache: m.cache, output: m.output }]));
    const jsonText = JSON.stringify({ pricing: exportObj }, null, 2);
    const filename = 'antigravity-pulse-pricing.json';
    try {
      if (window.sidecar?.saveExport) {
        await window.sidecar.saveExport(filename, jsonText);
        return;
      }
      const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      await copyText(jsonText, tr.cpExportJsonBtn);
    }
  });
}

/* Render Tab 4: Optimize & Audit */
function renderOptimizeTab() {
  const panel = els.panels.optimize;
  if (!panel) return;
  const tr = t();
  const a = state.auditReport?.error ? null : state.auditReport;
  const auditError = state.auditReport?.error || '';
  const h = state.optimizeHistoryReport || (state.historyRange === '30d' ? state.historyReport : null);
  const rate = h?.usd_to_vnd || state.settings.usdToVnd;

  const skillCard = `
    <div class="card" style="margin-bottom:10px">
      <div class="opt-top">
        <strong style="font-size:12.5px">${esc(tr.optSkillTitle)}</strong>
        <span class="pill ${a?.token_saver_skill_ready ? 'model' : 'warn'}">${esc(a ? (a.token_saver_skill_ready ? tr.optSkillReady : tr.optSkillMissing) : tr.loading)}</span>
      </div>
      <div class="dim" style="font-size:11.5px;margin-top:6px;line-height:1.45">${esc(tr.optSkillDesc)}</div>
      <div class="opt-actions">
        <button type="button" id="btnCopyTokenSaverTab" class="btn-primary">${esc(tr.optCopySkillBtn)}</button>
      </div>
    </div>
  `;

  let auditBody = auditError
    ? `<div class="empty-box">${esc(tr.loadError)}: ${esc(auditError)}</div>`
    : `<div class="empty-box">${esc(tr.loading)}</div>`;
  if (a) {
    const b = a.breakdown || {};
    const liveGroupsSub = (a.live_groups || [])
      .filter((g) => g.type !== 'Chat Messages' && g.tokens > 0)
      .slice(0, 4)
      .map((g) => `${g.type} ${fmtTok(g.tokens)}`)
      .join(' · ');

    const recsHtml = (a.recommendations || []).length ? `
      <div class="hint-list" style="margin-bottom:10px">
        ${a.recommendations.map((rec) => `<div class="hint-item ${rec.severity === 'warn' ? 'warn' : ''}">${esc(rec.text)}</div>`).join('')}
      </div>
    ` : '';

    const mcpList = Array.isArray(b.global_mcp_servers) && b.global_mcp_servers.length
      ? b.global_mcp_servers
      : (b.global_mcp_names || []).map((name) => ({ name, enabled: true }));

    const mcpChips = mcpList.length
      ? mcpList.map((srv) => `
          <button type="button" class="toggle-chip" data-toggle-mcp="${esc(srv.name)}" data-next-enabled="${srv.enabled ? '0' : '1'}" aria-pressed="${Boolean(srv.enabled)}" title="${esc(srv.enabled ? tr.optToggleOff : tr.optToggleOn)}">
            <span class="toggle-dot" aria-hidden="true"></span>
            <span class="chip-name">${esc(srv.name)}</span>
          </button>
        `).join('')
      : `<span class="dim">—</span>`;

    const rulesRows = (b.global_rules_files || []).length
      ? b.global_rules_files.map((f) => `<span class="pill">${esc(f.name)} (~${fmtTok(f.tokens)})</span>`).join('')
      : `<span class="dim">—</span>`;

    const pluginRows = [...(a.plugins || [])]
      .sort((x, y) => (y.estimated_tokens || 0) - (x.estimated_tokens || 0))
      .map((p) => {
        const compCount = (p.skills_count || 0) + (p.rules_count || 0) + (p.agents_count || 0) + (p.mcp_count || 0);
        const toggleCtrl = p.is_self
          ? `<span class="pill model" style="margin-left:4px">${esc(tr.optSelfProtected)}</span>`
          : `<button type="button" class="toggle-btn" data-toggle-plugin="${esc(p.dir || p.name)}" data-next-enabled="${p.enabled ? '0' : '1'}" aria-pressed="${Boolean(p.enabled)}" title="${esc(p.enabled ? tr.optToggleOff : tr.optToggleOn)}" style="margin-left:5px">${esc(p.enabled ? tr.enabled : tr.disabled)}</button>`;
        return `
          <tr>
            <td data-value="${esc(p.display_name || p.name)}">
              <strong>${esc(p.display_name || p.name)}</strong>${toggleCtrl}
            </td>
            <td class="num" data-value="${compCount}">${p.skills_count}S · ${p.rules_count}R · ${p.agents_count}A · ${p.mcp_count}MCP</td>
            <td class="num" data-value="${p.estimated_tokens || 0}"><strong>~${fmtTok(p.estimated_tokens || 0)}</strong></td>
          </tr>
        `;
      })
      .join('');

    const shortcutsCard = `
      <div class="card" style="margin-bottom:10px">
        <div style="font-size:11.5px;font-weight:700;margin-bottom:4px">${esc(tr.optShortcutsTitle)}</div>
        <div class="dim" style="font-size:11px;line-height:1.4;margin-bottom:8px">${esc(tr.optToggleHint)}</div>
        <div class="shortcut-grid">
          <button type="button" class="shortcut-btn" data-open-shortcut="plugins">🔌 ${esc(tr.optShortcutPlugins)}</button>
          <button type="button" class="shortcut-btn" data-open-shortcut="mcp">🛠 ${esc(tr.optShortcutMcp)}</button>
          <button type="button" class="shortcut-btn" data-open-shortcut="skills">📁 ${esc(tr.optShortcutSkills)}</button>
          <button type="button" class="shortcut-btn" data-open-shortcut="rules">📜 ${esc(tr.optShortcutRules)}</button>
        </div>
      </div>
    `;

    auditBody = `
      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-title">${esc(tr.optLiveStatic)}</div>
          <div class="kpi-val num">${a.live_static_tokens != null ? fmtTok(a.live_static_tokens) : '—'}</div>
          <div class="kpi-sub num">${esc(liveGroupsSub || tr.noData)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-title">${esc(tr.optDiskStatic)}</div>
          <div class="kpi-val num">~${fmtTok(a.disk_estimated_tokens || 0)}</div>
          <div class="kpi-sub num">${esc(tr.pluginsPrefix)} ~${fmtTok(b.enabled_plugins_tokens || 0)} · Rules ~${fmtTok(b.global_rules_tokens || 0)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-title">${esc(tr.optMcpTitle)}</div>
          <div class="kpi-val num">${b.active_global_mcp_count ?? 0}</div>
          <div class="kpi-sub num">~${fmtTok(b.global_mcp_tokens || 0)} tok</div>
        </div>
        <div class="kpi">
          <div class="kpi-title">${esc(tr.optRulesTitle)}</div>
          <div class="kpi-val num">~${fmtTok((b.global_rules_tokens || 0) + (b.standalone_skills_tokens || 0))}</div>
          <div class="kpi-sub num">${num((b.global_rules_files || []).length)} ${esc(tr.rulesUnit)} · ${num(b.standalone_skills_count)} ${esc(tr.skillsUnit)}</div>
        </div>
      </div>

      ${recsHtml}

      ${shortcutsCard}

      <div class="card" style="margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px">
          <span style="font-size:11.5px;font-weight:700">${esc(tr.optMcpTitle)}</span>
          <button type="button" class="btn-pill" data-open-shortcut="mcp">⚙ ${esc(tr.optShortcutMcp)}</button>
        </div>
        <div class="meta-row">${mcpChips}</div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin:9px 0 5px">
          <span style="font-size:11.5px;font-weight:700">${esc(tr.optRulesTitle)}</span>
          <button type="button" class="btn-pill" data-open-shortcut="rules">📜 ${esc(tr.optShortcutRules)}</button>
        </div>
        <div class="meta-row">${rulesRows}</div>
      </div>

      ${pluginRows ? `
        <div class="table-scroll" role="region" aria-label="${esc(tr.optPluginsTitle)}" tabindex="0" style="margin-bottom:10px">
          <table class="data-table" data-sortable>
            <caption>${esc(tr.optPluginsTitle)}</caption>
            <thead>
              <tr>
                <th scope="col" data-type="string"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.pluginCol)}<span class="sort-ind" aria-hidden="true"></span></button></th>
                <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colComponents)}<span class="sort-ind" aria-hidden="true"></span></button></th>
                <th scope="col" class="num" data-type="number" aria-sort="descending"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colEstTok)}<span class="sort-ind" aria-hidden="true"></span></button></th>
              </tr>
            </thead>
            <tbody>${pluginRows}</tbody>
          </table>
        </div>
      ` : ''}
    `;
  }

  const rankings = h?.model_rankings || [];
  const modelEffRows = rankings.map((m) => `
    <tr>
      <td data-value="${esc(m.label || m.model)}"><strong>${esc(m.label || m.model)}</strong></td>
      <td class="num" data-value="${m.calls}">${m.calls}</td>
      <td class="num" data-value="${m.cache_hit_pct ?? 0}">${m.cache_hit_pct ?? 0}%</td>
      <td class="num" data-value="${m.avg_cost_per_call ?? 0}">${fmtMoneyPrimary(m.avg_cost_per_call ?? 0, rate)}</td>
      <td class="num" data-value="${m.cost_usd}"><strong>${fmtMoneyPrimary(m.cost_usd, rate)}</strong></td>
    </tr>
  `).join('');

  const modelEffSection = modelEffRows ? `
    <div class="table-scroll" role="region" aria-label="${esc(tr.optModelCostTitle)}" tabindex="0">
      <table class="data-table" data-sortable>
        <caption>${esc(tr.optModelCostTitle)}</caption>
        <thead>
          <tr>
            <th scope="col" data-type="string"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colModel)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCalls)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.kpiCacheHit)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            <th scope="col" class="num" data-type="number"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colAvgCall)}<span class="sort-ind" aria-hidden="true"></span></button></th>
            <th scope="col" class="num" data-type="number" aria-sort="descending"><button type="button" class="sort-btn" aria-description="${esc(tr.sortableDesc)}">${esc(tr.colCost)}<span class="sort-ind" aria-hidden="true"></span></button></th>
          </tr>
        </thead>
        <tbody>${modelEffRows}</tbody>
      </table>
    </div>
  ` : `<div class="empty-box">${esc(h ? tr.noData : tr.loading)}</div>`;

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <h3 class="section-title">${esc(tr.optStaticTitle)}</h3>
      <button type="button" id="btnRefreshAudit" style="padding:4px 9px;font-size:11.5px">${esc(tr.refresh)}</button>
    </div>
    ${skillCard}
    ${auditBody}
    ${modelEffSection}
  `;

  panel.querySelector('#btnCopyTokenSaverTab')?.addEventListener('click', () => {
    void copyText('/token-saver', tr.optCopiedSkill);
  });
  panel.querySelector('#btnRefreshAudit')?.addEventListener('click', () => {
    void loadAudit(true);
  });
  panel.querySelectorAll('[data-open-shortcut]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.openShortcut;
      if (!target) return;
      btn.disabled = true;
      try {
        if (window.sidecar?.openConfigShortcut) {
          const res = await window.sidecar.openConfigShortcut(target);
          if (res?.error) throw new Error(String(res.error));
        } else {
          const res = await apiPost('/api/audit/open-shortcut', { target });
          if (res?.error) throw new Error(String(res.error));
        }
        showToast(`${tr.optShortcutOpened}: ${target}`);
      } catch (err) {
        showToast(err?.message || tr.loadError);
      } finally {
        btn.disabled = false;
      }
    });
  });
  panel.querySelectorAll('[data-toggle-plugin]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const plugin = btn.dataset.togglePlugin;
      const enabled = btn.dataset.nextEnabled === '1';
      if (!plugin) return;
      btn.disabled = true;
      try {
        const res = await apiPost('/api/audit/toggle-plugin', { plugin, enabled });
        if (res?.error) throw new Error(String(res.error));
        if (res?.audit) state.auditReport = res.audit;
        renderOptimizeTab();
        showToast(tr.optToggledNote);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || tr.loadError);
      }
    });
  });
  panel.querySelectorAll('[data-toggle-mcp]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const server = btn.dataset.toggleMcp;
      const enabled = btn.dataset.nextEnabled === '1';
      if (!server) return;
      btn.disabled = true;
      try {
        const res = await apiPost('/api/audit/toggle-mcp', { server, enabled });
        if (res?.error) throw new Error(String(res.error));
        if (res?.audit) state.auditReport = res.audit;
        renderOptimizeTab();
        showToast(tr.optToggledNote);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || tr.loadError);
      }
    });
  });
  bindSortableTables(panel);
}

/* Render Tab 5: Settings */
function renderActiveTab() {
  if (state.activeTab === 'session') renderSessionTab();
  else if (state.activeTab === 'quota') renderQuotaTab();
  else if (state.activeTab === 'history') renderHistoryTab();
  else if (state.activeTab === 'optimize') renderOptimizeTab();
  else renderSettingsTab();
}

/* Data Loaders — each guarded against stale responses (request counter + account epoch). */
function sessionSignature(data) {
  if (!data) return '';
  const tot = data.totals || {};
  const steps = data.steps || [];
  const last = steps[steps.length - 1] || {};
  return [
    data.session_id, data.error || '', tot.total_cost, tot.total_tokens, steps.length,
    last.cost, data.optimum?.score, data.speed_stats?.latest_tok_per_sec,
    data.efficiency_stats?.cache_miss_steps, data.title,
  ].join('|');
}

async function loadSession(forceRender = false) {
  const seq = ++state.seq.session;
  const epoch = state.accountEpoch;
  try {
    const queryId = state.selectedSessionId || '';
    const refreshParam = forceRender ? '&refresh=1' : '';
    const data = await apiGet(`/api/session?conversationId=${encodeURIComponent(queryId)}&fallbackLatest=1${refreshParam}`);
    if (seq !== state.seq.session || epoch !== state.accountEpoch) return;
    // Do not wipe a handoff prompt the user is editing on a background poll.
    const editingHandoff = document.activeElement?.id === 'handoffPromptInput';
    if (editingHandoff && !forceRender) {
      state.lastSessionSig = '';
      return;
    }
    const prevSessionId = state.sessionReport?.session_id || '';
    const sessionSwitched = Boolean(prevSessionId && data?.session_id && data.session_id !== prevSessionId);
    if (sessionSwitched) {
      resetSessionScopedState();
    }
    const sig = sessionSignature(data);
    const changed = sig !== state.lastSessionSig;
    state.sessionReport = data;
    state.lastSessionSig = sig;
    if ((state.activeTab === 'session' && changed) || forceRender || sessionSwitched) renderSessionTab();
  } catch (err) {
    if (seq !== state.seq.session) return;
    if (!state.sessionReport) {
      state.sessionReport = { error: 'failed', message: err.message };
      if (state.activeTab === 'session') renderSessionTab();
    }
  }
}

function notifyProactiveAlerts(alerts) {
  if (state.settings.proactiveAlerts === false) return;
  const list = Array.isArray(alerts) ? alerts : [];
  let popped = false;
  for (const al of list) {
    if (!al?.alert_key || (al.severity !== 'critical' && al.severity !== 'warn')) continue;
    if (state.seenAlertKeys.has(al.alert_key)) continue;
    state.seenAlertKeys.add(al.alert_key);
    if (!popped) {
      showToast(`⚠ ${al.message}`);
      popped = true;
    }
  }
}

async function loadQuota(forceRefresh = false, manual = false) {
  const tr = t();
  const seq = ++state.seq.quota;
  const epoch = state.accountEpoch;
  if (manual) {
    state.quotaRefreshing = true;
    if (state.activeTab === 'quota') renderQuotaTab();
  }
  try {
    const data = await apiGet(`/api/quota?refresh=${forceRefresh ? '1' : '0'}`);
    if (seq !== state.seq.quota || epoch !== state.accountEpoch) return;
    if (data?.error) throw new Error(String(data.error));
    const sig = JSON.stringify({
      connected: data.connected,
      is_stale: data.is_stale,
      active_hub_id: data.active_hub_id,
      account: data.account,
      available_accounts: (data.available_accounts || []).map((a) => [a.hub_id, a.active, a.email_masked, a.window_count || 1]),
      pools: (data.pools || []).map((p) => ({
        k: p.pool_key,
        r: p.tightest_remaining_pct,
        b5: p.bucket_5h?.remaining_pct,
        bw: p.bucket_weekly?.remaining_pct,
        fc: p.forecast ? [p.forecast.status, p.forecast.burn_rate_pct_per_hour, p.forecast.eta_exhaust_sec] : null,
      })),
      budget: data.budget ? [data.budget.overall_status, data.budget.daily?.spent_usd, data.budget.monthly?.spent_usd] : null,
      alerts: (data.alerts || []).map((a) => a.alert_key),
      mq: (data.model_quotas || []).map((m) => [m.model_id, m.available, m.exhausted, m.remaining_pct, m.reset_in_sec]),
    });
    const changed = sig !== state.lastQuotaSig;
    state.lastQuotaSig = manual ? '' : sig;
    state.quotaReport = data;
    notifyProactiveAlerts(data.alerts);
    renderChrome();
    if (manual) {
      const msg = data.connected && data.account?.email_masked
        ? `${tr.quotaRefreshed} (${data.account.email_masked})`
        : (data.connected ? tr.quotaRefreshed : tr.quotaOffline);
      showToast(msg);
    }
    if (state.activeTab === 'quota' && (changed || forceRefresh || manual)) renderQuotaTab();
    else if (state.activeTab === 'session' && changed && data.alerts?.length) renderSessionTab();
  } catch (err) {
    if (manual) showToast(err.message || tr.quotaOffline);
  } finally {
    if (manual) {
      state.quotaRefreshing = false;
      if (state.activeTab === 'quota') renderQuotaTab();
    }
  }
}

async function selectQuotaHub(hubId) {
  const tr = t();
  state.quotaRefreshing = true;
  if (state.activeTab === 'quota') renderQuotaTab();
  try {
    const data = await apiPost('/api/quota/select', { hubId: hubId || 'auto' });
    if (data?.error) throw new Error(String(data.error));
    resetAccountScopedState();
    state.settings = {
      ...state.settings,
      selectedHubId: hubId === 'auto' ? '' : (data.active_hub_id || hubId),
      ...(hubId === 'auto' ? { selectedAccountEmail: '' } : {}),
    };
    state.quotaReport = data;
    state.identityKey = null; // re-learn identity on next poll without triggering a second reload
    renderChrome();
    showToast(`${tr.switchedTo}: ${data.account?.email_masked || tr.autoHub}`);
    await loadSession(true);
    void checkAccountIdentity();
  } catch (err) {
    showToast(err.message || tr.quotaOffline);
  } finally {
    state.quotaRefreshing = false;
    if (state.activeTab === 'quota') renderQuotaTab();
  }
}

async function loadHistory(forceRender = false) {
  const seq = ++state.seq.history;
  const epoch = state.accountEpoch;
  try {
    const data = await apiGet(`/api/history?range=${encodeURIComponent(state.historyRange)}`);
    if (seq !== state.seq.history || epoch !== state.accountEpoch) return;
    state.historyReport = data;
  } catch (err) {
    if (seq !== state.seq.history) return;
    if (!state.historyReport) state.historyReport = { error: err.message || 'failed' };
  }
  if (state.activeTab === 'history' || forceRender) renderHistoryTab();
  if (state.activeTab === 'optimize') renderOptimizeTab();
}

async function loadAudit(forceRender = false) {
  const seq = ++state.seq.audit;
  const epoch = state.accountEpoch;
  try {
    const queryId = state.selectedSessionId || state.sessionReport?.session_id || '';
    const need30d = !state.optimizeHistoryReport || forceRender;
    const [auditData, hist30] = await Promise.all([
      apiGet(`/api/audit?conversationId=${encodeURIComponent(queryId)}`),
      need30d ? apiGet('/api/history?range=30d').catch(() => null) : Promise.resolve(null),
    ]);
    if (seq !== state.seq.audit || epoch !== state.accountEpoch) return;
    state.auditReport = auditData;
    if (hist30 && !hist30.error) state.optimizeHistoryReport = hist30;
  } catch (err) {
    if (seq !== state.seq.audit) return;
    if (!state.auditReport) state.auditReport = { error: err.message || 'failed' };
  }
  if (state.activeTab === 'optimize' || forceRender) renderOptimizeTab();
}

async function refreshAll(force = false) {
  const [health, settings] = await Promise.all([
    apiGet(`/api/health${force ? '?refresh=1' : ''}`).catch(() => null),
    apiGet('/api/settings').catch(() => null),
  ]);
  if (health && !health.error) {
    state.health = health;
    if (!state.selectedSessionId && health.active_conversation_id) {
      state.selectedSessionId = health.active_conversation_id;
    }
  }
  if (settings && !settings.error) state.settings = { ...state.settings, ...settings };
  renderChrome();

  await loadSession(force);
  if (state.activeTab === 'quota' || force) await loadQuota(force, force && state.activeTab === 'quota');
  if (state.activeTab === 'history') await loadHistory(false);
  if (state.activeTab === 'optimize' || force) await loadAudit(state.activeTab === 'optimize');
}

/** Everything derived from the signed-in account / hub must be dropped when it changes. */
function resetAccountScopedState() {
  state.accountEpoch += 1;
  state.quotaReport = null;
  state.historyReport = null;
  state.optimizeHistoryReport = null;
  state.auditReport = null;
  state.quotaRefreshing = false;
  state.lastQuotaSig = '';
  state.seenAlertKeys.clear();
  resetSessionScopedState();
}

function resetSessionScopedState() {
  state.handoffData = null;
  state.handoffOpen = false;
  state.expandedStep = null;
  state.highlightStep = null;
  state.lastSessionSig = '';
  state.auditReport = null;
}

/** Polls the cheap identity endpoint; on account/hub change reloads all data automatically. */
async function checkAccountIdentity() {
  let id;
  try {
    id = await apiGet('/api/identity');
  } catch {
    return false;
  }
  if (!id || id.error || id.identity_key === 'error') return false;
  const prev = state.identityKey;
  state.identityKey = id.identity_key;
  if (prev === null || prev === id.identity_key) return false;
  resetAccountScopedState();
  showToast(`${t().accountChanged}: ${id.email_masked || '—'}`);
  await refreshAll(true);
  return true;
}

async function pollTick() {
  if (state.polling || document.hidden) return;
  state.polling = true;
  state.pollCount += 1;
  try {
    if (await checkAccountIdentity()) return;
    if (state.activeTab === 'session') {
      await loadSession(false);
      if (state.settings.proactiveAlerts !== false && state.pollCount % 3 === 0) {
        await loadQuota(false);
      }
    } else if (state.activeTab === 'quota') {
      await loadQuota(false);
    }
  } finally {
    state.polling = false;
  }
}

/** Self-rescheduling timer: a slow response can never cause overlapping polls. */
function restartPollTimer() {
  clearTimeout(state.pollTimer);
  const delay = Math.max(1500, Number(state.settings.pollIntervalMs) || 3000);
  const loop = async () => {
    await pollTick().catch(() => {});
    state.pollTimer = setTimeout(loop, delay);
  };
  state.pollTimer = setTimeout(loop, delay);
}

els.btnRefresh.addEventListener('click', () => void refreshAll(true));
els.btnSupport?.addEventListener('click', () => void openExternalUrl(resolveSupportUrl()));
els.langSelect?.addEventListener('change', async (e) => {
  const nextLang = String(e.target.value || 'en');
  try {
    const saved = await apiPost('/api/settings', { language: nextLang });
    if (!saved?.error) state.settings = { ...state.settings, ...saved };
  } catch {
    state.settings = { ...state.settings, language: nextLang };
  }
  renderChrome();
  await loadSession(true);
  if (state.activeTab === 'optimize') await loadAudit(true);
  renderActiveTab();
});

syncHostTheme();
renderChrome();
renderActiveTab();
void checkAccountIdentity();
void refreshAll(true).then(() => {
  restartPollTimer();
  renderActiveTab();
});
})();
