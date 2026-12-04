'use strict';

const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let runtimePromise = null;
let browserServerCtrl = null;
let statusBarItem = null;
let statusPollTimer = null;
let editorPanel = null;
const activeWebviews = new Set();

function resolvePulseRoot(extensionPath) {
  const bundled = path.join(extensionPath, 'pulse');
  if (fs.existsSync(path.join(bundled, 'backend', 'router.mjs'))) {
    return bundled;
  }
  const installedPlugin = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'antigravity-pulse',
    'sidecars',
    'pulse'
  );
  if (fs.existsSync(path.join(installedPlugin, 'backend', 'router.mjs'))) {
    return installedPlugin;
  }
  throw new Error('Cannot locate Antigravity Pulse backend modules.');
}

async function loadRuntime(extensionPath) {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const pulseRoot = resolvePulseRoot(extensionPath);
      const [configMod, routerMod, lsMod, standaloneMod] = await Promise.all([
        import(pathToFileURL(path.join(pulseRoot, 'backend', 'config.mjs')).href),
        import(pathToFileURL(path.join(pulseRoot, 'backend', 'router.mjs')).href),
        import(pathToFileURL(path.join(pulseRoot, 'backend', 'ls-client.mjs')).href),
        import(pathToFileURL(path.join(pulseRoot, 'standalone.mjs')).href),
      ]);
      const paths = configMod.getRuntimePaths();
      return {
        pulseRoot,
        paths,
        handleApiRoute: routerMod.handleApiRoute,
        loadSettings: configMod.loadSettings,
        ensureHubConnection: lsMod.ensureHubConnection,
        createStandaloneServer: standaloneMod.createStandaloneServer,
      };
    })().catch((err) => {
      runtimePromise = null; // allow a retry after a transient import failure
      throw err;
    });
  }
  return runtimePromise;
}

function safePost(webview, message) {
  try {
    const p = webview.postMessage(message);
    if (p && typeof p.then === 'function') p.then(undefined, () => {});
  } catch {
    // webview disposed
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildWebviewBridgeScript(nonce) {
  return `<script nonce="${nonce}">
(function () {
  var vscode = acquireVsCodeApi();
  var pending = new Map();
  var seq = 0;

  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'api-reply' && pending.has(msg.id)) {
      var entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(msg);
    } else if (msg.type === 'pulse-refresh') {
      document.getElementById('btnRefresh')?.click();
    }
  });

  function sendRpc(type, payload) {
    var id = ++seq;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Extension host timeout'));
        }
      }, 20000);
      pending.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); }
      });
      vscode.postMessage(Object.assign({ type: type, id: id }, payload || {}));
    });
  }

  window.sidecar = {
    isStandalone: true,
    isIdeWebview: true,
    conversationId: '',
    fetch: async function (url, init) {
      var res = await sendRpc('api', {
        url: String(url || '/'),
        method: (init && init.method) || 'GET',
        body: (init && init.body) || ''
      });
      var text = String(res.bodyText || '');
      return {
        ok: Boolean(res.ok),
        status: Number(res.status || 200),
        headers: {
          get: function (k) {
            return String(k || '').toLowerCase() === 'content-type' ? (res.contentType || 'application/json') : null;
          }
        },
        text: async function () { return text; },
        json: async function () { return JSON.parse(text || 'null'); },
        blob: async function () { return new Blob([text], { type: res.contentType || 'text/plain;charset=utf-8' }); }
      };
    },
    copyText: function (text) {
      return sendRpc('copy', { text: String(text || '') });
    },
    saveExport: function (filename, text) {
      return sendRpc('saveExport', { filename: String(filename || 'pulse-export.txt'), text: String(text || '') });
    },
    openExternal: function (url) {
      return sendRpc('openExternal', { url: String(url || '') });
    },
    openIdeAccount: function () {
      return sendRpc('openIdeAccount', {});
    },
    agent: {
      startConversation: function (prompt, title) {
        return sendRpc('startConversation', { prompt: String(prompt || ''), title: String(title || '') });
      }
    }
  };
})();
</script>`;
}

function buildWebviewHtml(pulseRoot) {
  const indexPath = path.join(pulseRoot, 'web', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  const nonce = crypto.randomBytes(16).toString('hex');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'none'; font-src 'none';" />`;
  const vscodeThemeVars = `<style>:root{--background:var(--vscode-sideBar-background,var(--vscode-editor-background));--foreground:var(--vscode-foreground);--dropdown-bg:var(--vscode-dropdown-background);--dropdown-fg:var(--vscode-dropdown-foreground);}</style>`;

  const replaceOnce = (source, needle, replacement, label) => {
    if (!source.includes(needle)) {
      throw new Error(`Pulse web bundle is missing expected marker: ${label}. Run build-web.mjs.`);
    }
    return source.replace(needle, () => replacement); // function replacer: no "$" pattern expansion
  };

  html = replaceOnce(
    html,
    '<title>Antigravity Pulse</title>',
    `${cspMeta}\n  <title>Antigravity Pulse</title>\n  ${vscodeThemeVars}`,
    'title'
  );
  html = replaceOnce(html, '<script src="/preload.js"></script>', buildWebviewBridgeScript(nonce), 'preload');
  html = html.replace(/<script>(?!\s*\(function\s*\(\)\s*\{\s*var\s+vscode)/g, () => `<script nonce="${nonce}">`);
  return html;
}

function formatCompactTok(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return String(Math.round(num));
}

function formatMoneyBadge(usd, settings) {
  const rate = Number(settings?.usdToVnd || 25500);
  const v = Number(usd || 0);
  if (settings?.currency === 'VND') {
    return `${Math.round(v * rate).toLocaleString('vi-VN')}₫`;
  }
  return `$${v.toFixed(v >= 1 ? 2 : 3)}`;
}

function getWorkspaceUris() {
  return (vscode.workspace.workspaceFolders || [])
    .map((f) => (f && f.uri ? f.uri.toString() : ''))
    .filter(Boolean);
}

let statusUpdating = false;

const STATUS_TEXT = {
  vi: { cost: 'Chi phí', ctx: 'Ngữ cảnh', peak: 'Đỉnh', score: 'Điểm tối ưu', open: 'Nhấn để mở Antigravity Pulse Dashboard', account: 'Tài khoản' },
  en: { cost: 'Cost', ctx: 'Context', peak: 'Peak', score: 'Optimum score', open: 'Click to open Antigravity Pulse Dashboard', account: 'Account' },
  zh: { cost: '费用', ctx: '上下文', peak: '峰值', score: '优化评分', open: '点击打开 Antigravity Pulse 控制台', account: '账号' },
  ja: { cost: 'コスト', ctx: 'コンテキスト', peak: '最大', score: '最適スコア', open: 'クリックして Antigravity Pulse を開く', account: 'アカウント' },
  ko: { cost: '비용', ctx: '컨텍스트', peak: '최고', score: '최적화 점수', open: '클릭하여 Antigravity Pulse 열기', account: '계정' },
  es: { cost: 'Costo', ctx: 'Contexto', peak: 'Pico', score: 'Puntaje óptimo', open: 'Clic para abrir Antigravity Pulse', account: 'Cuenta' },
};

async function updateStatusBar(context) {
  if (!statusBarItem || statusUpdating) return;
  statusUpdating = true;
  try {
    const rt = await loadRuntime(context.extensionPath);
    const settings = rt.loadSettings(rt.paths);
    const L = STATUS_TEXT[settings.language] || STATUS_TEXT.vi;
    const ctx = { paths: rt.paths, mode: 'ide-webview', workspaceUris: getWorkspaceUris() };
    // Identity probe first: detects account/hub switches and invalidates stale quota caches.
    const idRes = await rt.handleApiRoute('/api/identity', 'GET', {}, ctx).catch(() => null);
    const account = idRes?.body?.email_masked || '';
    const res = await rt.handleApiRoute('/api/session', 'GET', { fallbackLatest: '1' }, ctx);
    const report = res?.body;
    if (!report || report.error) {
      statusBarItem.text = '$(pulse) Pulse';
      statusBarItem.tooltip = `Antigravity Pulse${account ? ` — ${account}` : ''}\n${L.open}`;
      return;
    }
    const tot = report.totals || {};
    const opt = report.optimum || {};
    const costTxt = formatMoneyBadge(tot.total_cost || 0, settings);
    const ctxTxt = formatCompactTok(tot.current_context || 0);
    statusBarItem.text = `$(pulse) ${costTxt} · ${ctxTxt} ctx · ${opt.score ?? 100}%`;

    const rate = Number(report.usd_to_vnd || settings.usdToVnd || 25500);
    const vndTxt = `${Math.round((tot.total_cost || 0) * rate).toLocaleString('vi-VN')} ₫`;
    statusBarItem.tooltip = [
      `Antigravity Pulse: ${report.title || String(report.session_id || '').slice(0, 8)}`,
      ...(account ? [`${L.account}: ${account}`] : []),
      `Model: ${report.primary_model_label || report.primary_model || '-'}`,
      `${L.cost}: $${Number(tot.total_cost || 0).toFixed(4)} (${vndTxt})`,
      `${L.ctx}: ${formatCompactTok(tot.current_context)} (${L.peak}: ${formatCompactTok(tot.peak_context)})`,
      `Cache Hit: ${tot.cache_hit_pct ?? 0}% · ${L.score}: ${opt.score ?? 100}/100`,
      L.open,
    ].join('\n');
  } catch {
    statusBarItem.text = '$(pulse) Pulse';
  } finally {
    statusUpdating = false;
  }
}

const IDE_ACCOUNT_TEXT = {
  vi: {
    placeholder: 'Chọn thao tác Tài khoản chính thức của Antigravity IDE',
    statusMenu: '$(account) Mở Menu Antigravity chính thức',
    statusMenuDesc: 'Trạng thái & Tài khoản (antigravity.statusMenu)',
    switchSignIn: '$(sync) Đăng xuất & Đăng nhập tài khoản khác',
    switchSignInDesc: 'Luồng đổi tài khoản chính thức (Sign Out → Sign In)',
    signIn: '$(sign-in) Đăng nhập Antigravity',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) Đăng xuất tài khoản hiện tại',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) Chuyển Hồ sơ cửa sổ IDE (Profiles)',
    switchProfileDesc: 'Mỗi hồ sơ giữ phiên làm việc riêng',
    vscodeAccounts: '$(settings-gear) Quản lý Tài khoản IDE',
    vscodeAccountsDesc: 'Menu Accounts chuẩn của IDE',
    unavailable: 'Antigravity Pulse: Không tìm thấy lệnh Account trên phiên bản IDE này.',
  },
  en: {
    placeholder: 'Select official Antigravity IDE Account action',
    statusMenu: '$(account) Open Official Antigravity Menu',
    statusMenuDesc: 'Status & Account (antigravity.statusMenu)',
    switchSignIn: '$(sync) Sign Out & Sign In with Another Account',
    switchSignInDesc: 'Official account switch flow (Sign Out → Sign In)',
    signIn: '$(sign-in) Sign In to Antigravity',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) Sign Out Current Account',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) Switch IDE Profile',
    switchProfileDesc: 'Manage isolated IDE profiles',
    vscodeAccounts: '$(settings-gear) Manage IDE Accounts',
    vscodeAccountsDesc: 'Built-in IDE Accounts menu',
    unavailable: 'Antigravity Pulse: No official Account command found in this IDE.',
  },
  zh: {
    placeholder: '选择 Antigravity IDE 官方账号操作',
    statusMenu: '$(account) 打开 Antigravity 官方菜单',
    statusMenuDesc: '状态与账号 (antigravity.statusMenu)',
    switchSignIn: '$(sync) 退出并登录其他账号',
    switchSignInDesc: '官方账号切换流程 (Sign Out → Sign In)',
    signIn: '$(sign-in) 登录 Antigravity',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) 退出当前账号',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) 切换 IDE 配置文件 (Profiles)',
    switchProfileDesc: '管理独立的 IDE 配置文件',
    vscodeAccounts: '$(settings-gear) 管理 IDE 账号',
    vscodeAccountsDesc: '内置 IDE 账号菜单',
    unavailable: 'Antigravity Pulse: 当前 IDE 未找到官方账号命令。',
  },
  ja: {
    placeholder: 'Antigravity IDE 公式アカウント操作を選択',
    statusMenu: '$(account) Antigravity 公式メニューを開く',
    statusMenuDesc: 'ステータスとアカウント (antigravity.statusMenu)',
    switchSignIn: '$(sync) サインアウトして別アカウントでログイン',
    switchSignInDesc: '公式アカウント切替フロー (Sign Out → Sign In)',
    signIn: '$(sign-in) Antigravity にサインイン',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) 現在のアカウントからサインアウト',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) IDE プロファイルを切替',
    switchProfileDesc: '独立したプロファイルを管理',
    vscodeAccounts: '$(settings-gear) IDE アカウント管理',
    vscodeAccountsDesc: '標準アカウントメニュー',
    unavailable: 'Antigravity Pulse: この IDE で公式アカウントコマンドが見つかりません。',
  },
  ko: {
    placeholder: 'Antigravity IDE 공식 계정 작업 선택',
    statusMenu: '$(account) Antigravity 공식 메뉴 열기',
    statusMenuDesc: '상태 및 계정 (antigravity.statusMenu)',
    switchSignIn: '$(sync) 로그아웃 후 다른 계정으로 로그인',
    switchSignInDesc: '공식 계정 전환 흐름 (Sign Out → Sign In)',
    signIn: '$(sign-in) Antigravity 로그인',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) 현재 계정 로그아웃',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) IDE 프로필 전환',
    switchProfileDesc: '독립된 IDE 프로필 관리',
    vscodeAccounts: '$(settings-gear) IDE 계정 관리',
    vscodeAccountsDesc: '기본 IDE 계정 메뉴',
    unavailable: 'Antigravity Pulse: 이 IDE에서 공식 계정 명령을 찾을 수 없습니다.',
  },
  es: {
    placeholder: 'Selecciona acción oficial de Cuenta en Antigravity IDE',
    statusMenu: '$(account) Abrir menú oficial de Antigravity',
    statusMenuDesc: 'Estado y Cuenta (antigravity.statusMenu)',
    switchSignIn: '$(sync) Cerrar sesión e iniciar con otra cuenta',
    switchSignInDesc: 'Flujo oficial de cambio de cuenta (Sign Out → Sign In)',
    signIn: '$(sign-in) Iniciar sesión en Antigravity',
    signInDesc: 'antigravity.signIn',
    signOut: '$(sign-out) Cerrar sesión actual',
    signOutDesc: 'antigravity.signOut',
    switchProfile: '$(organization) Cambiar perfil del IDE',
    switchProfileDesc: 'Gestionar perfiles aislados del IDE',
    vscodeAccounts: '$(settings-gear) Gestionar cuentas del IDE',
    vscodeAccountsDesc: 'Menú integrado de cuentas del IDE',
    unavailable: 'Antigravity Pulse: No se encontró comando oficial de Cuenta en este IDE.',
  },
};

async function openIdeAccountMenu(context) {
  let lang = 'vi';
  try {
    const rt = await loadRuntime(context.extensionPath);
    lang = rt.loadSettings(rt.paths)?.language || 'vi';
  } catch {
    // fallback to default language
  }
  const T = IDE_ACCOUNT_TEXT[lang] || IDE_ACCOUNT_TEXT.vi;
  const allCmds = new Set(await vscode.commands.getCommands(true));
  const items = [];

  if (allCmds.has('antigravity.statusMenu')) {
    items.push({ label: T.statusMenu, description: T.statusMenuDesc, action: 'cmd', cmd: 'antigravity.statusMenu' });
  }
  if (allCmds.has('antigravity.signOut') && allCmds.has('antigravity.signIn')) {
    items.push({ label: T.switchSignIn, description: T.switchSignInDesc, action: 'relogin' });
  }
  if (allCmds.has('antigravity.signIn')) {
    items.push({ label: T.signIn, description: T.signInDesc, action: 'cmd', cmd: 'antigravity.signIn' });
  }
  if (allCmds.has('antigravity.signOut')) {
    items.push({ label: T.signOut, description: T.signOutDesc, action: 'cmd', cmd: 'antigravity.signOut' });
  }
  if (allCmds.has('workbench.profiles.actions.switchProfile')) {
    items.push({ label: T.switchProfile, description: T.switchProfileDesc, action: 'cmd', cmd: 'workbench.profiles.actions.switchProfile' });
  }
  if (allCmds.has('workbench.actions.accounts')) {
    items.push({ label: T.vscodeAccounts, description: T.vscodeAccountsDesc, action: 'cmd', cmd: 'workbench.actions.accounts' });
  }

  if (items.length === 0) {
    void vscode.window.showInformationMessage(T.unavailable);
    return false;
  }

  const picked = await vscode.window.showQuickPick(items, { placeHolder: T.placeholder });
  if (!picked) return false;

  if (picked.action === 'relogin') {
    await vscode.commands.executeCommand('antigravity.signOut');
    setTimeout(() => {
      void vscode.commands.executeCommand('antigravity.signIn').then(undefined, () => {});
    }, 600);
  } else if (picked.cmd) {
    await vscode.commands.executeCommand(picked.cmd);
  }

  setTimeout(() => {
    void updateStatusBar(context);
    for (const wv of activeWebviews) {
      safePost(wv, { type: 'pulse-refresh' });
    }
  }, 2000);
  return true;
}

async function handleWebviewMessage(webview, msg, context) {
  if (!msg || typeof msg !== 'object') return;
  const reply = (payload) => {
    safePost(webview, { type: 'api-reply', id: msg.id, ...payload });
  };

  try {
    if (msg.type === 'api') {
      const rt = await loadRuntime(context.extensionPath);
      const parsedUrl = new URL(String(msg.url || '/'), 'http://localhost');
      const data = {};
      for (const [k, v] of parsedUrl.searchParams.entries()) data[k] = v;
      if (msg.body) {
        try {
          Object.assign(data, JSON.parse(String(msg.body)));
        } catch {
          // ignore non-json body
        }
      }
      const result = await rt.handleApiRoute(
        parsedUrl.pathname,
        String(msg.method || 'GET').toUpperCase(),
        data,
        { paths: rt.paths, mode: 'ide-webview', workspaceUris: getWorkspaceUris() }
      );
      if (!result) {
        reply({ ok: false, status: 404, bodyText: JSON.stringify({ error: 'not-found' }) });
        return;
      }
      if (parsedUrl.pathname === '/api/session' || parsedUrl.pathname === '/api/settings' || parsedUrl.pathname === '/api/quota/select') {
        void updateStatusBar(context);
      }
      if (result.rawBody !== undefined) {
        reply({
          ok: (result.status || 200) < 400,
          status: result.status || 200,
          contentType: result.contentType || 'text/plain; charset=utf-8',
          bodyText: String(result.rawBody),
        });
        return;
      }
      reply({
        ok: (result.status || 200) < 400,
        status: result.status || 200,
        contentType: 'application/json; charset=utf-8',
        bodyText: JSON.stringify(result.body),
      });
      return;
    }

    if (msg.type === 'copy') {
      await vscode.env.clipboard.writeText(String(msg.text || ''));
      reply({ ok: true });
      return;
    }

    if (msg.type === 'openExternal') {
      const rawUrl = String(msg.url || '').trim();
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        reply({ error: 'invalid-url' });
        return;
      }
      if (parsed.protocol !== 'https:') {
        reply({ error: 'only-https-allowed' });
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
      reply({ ok: true });
      return;
    }

    if (msg.type === 'saveExport') {
      const filename = path.basename(String(msg.filename || 'pulse-export.txt'));
      const defaultUri = vscode.Uri.file(path.join(os.homedir(), 'Downloads', filename));
      const target = await vscode.window.showSaveDialog({
        defaultUri,
        filters: filename.endsWith('.csv') ? { CSV: ['csv'] } : { Markdown: ['md'] },
      });
      if (target) {
        await vscode.workspace.fs.writeFile(target, Buffer.from(String(msg.text || ''), 'utf8'));
        void vscode.window.showInformationMessage(`Antigravity Pulse: Đã lưu ${path.basename(target.fsPath)}`);
      }
      reply({ ok: true });
      return;
    }

    if (msg.type === 'startConversation') {
      const prompt = String(msg.prompt || '');
      await vscode.env.clipboard.writeText(prompt);
      try {
        await vscode.commands.executeCommand('antigravity.startNewConversation');
      } catch {
        // Fallback when host command is unavailable
      }
      void vscode.window.showInformationMessage(
        'Antigravity Pulse: Đã mở phiên mới và copy prompt bàn giao — nhấn Ctrl+V để dán và gửi.'
      );
      reply({ ok: true });
      return;
    }

    if (msg.type === 'openIdeAccount') {
      const opened = await openIdeAccountMenu(context);
      reply({ ok: true, opened });
      return;
    }

    reply({ ok: true });
  } catch (err) {
    reply({ error: err?.message || 'Unknown extension error' });
  }
}

function attachWebview(webview, context) {
  activeWebviews.add(webview);
  webview.options = {
    enableScripts: true,
    localResourceRoots: [],
  };
  loadRuntime(context.extensionPath)
    .then((rt) => {
      webview.html = buildWebviewHtml(rt.pulseRoot);
    })
    .catch((err) => {
      try {
        webview.html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"></head><body style="font-family:sans-serif;padding:16px">Failed to load Antigravity Pulse: ${escapeHtml(err?.message)}</body></html>`;
      } catch {
        // webview already disposed
      }
    });

  const sub = webview.onDidReceiveMessage((msg) => {
    void handleWebviewMessage(webview, msg, context).catch(() => {});
  });
  context.subscriptions.push(sub);
  return sub;
}

function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'antigravityPulse.openPanel';
  statusBarItem.text = '$(pulse) Pulse';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  const sidebarProvider = {
    resolveWebviewView(webviewView) {
      const msgSub = attachWebview(webviewView.webview, context);
      webviewView.onDidDispose(() => {
        activeWebviews.delete(webviewView.webview);
        msgSub.dispose();
      });
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('antigravityPulse.sidebarView', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityPulse.openPanel', () => {
      if (editorPanel) {
        editorPanel.reveal(vscode.ViewColumn.Beside);
        return;
      }
      editorPanel = vscode.window.createWebviewPanel(
        'antigravityPulse.panel',
        'Antigravity Pulse',
        vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      const msgSub = attachWebview(editorPanel.webview, context);
      editorPanel.onDidDispose(() => {
        activeWebviews.delete(editorPanel.webview);
        msgSub.dispose();
        editorPanel = null;
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityPulse.openBrowser', async () => {
      try {
        const rt = await loadRuntime(context.extensionPath);
        if (!browserServerCtrl) {
          const ctrl = rt.createStandaloneServer({ host: '127.0.0.1', port: 0, paths: rt.paths });
          // Cache the start() promise so concurrent invocations share one server; reset on failure.
          ctrl._starting = ctrl.start().then(
            (info) => {
              ctrl._url = info.url;
              return info;
            },
            (err) => {
              if (browserServerCtrl === ctrl) browserServerCtrl = null;
              throw err;
            }
          );
          browserServerCtrl = ctrl;
          void rt.ensureHubConnection({ force: false, paths: rt.paths }).catch(() => null);
        }
        await browserServerCtrl._starting;
        await vscode.env.openExternal(vscode.Uri.parse(browserServerCtrl._url));
      } catch (err) {
        void vscode.window.showErrorMessage(`Antigravity Pulse: ${err.message}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityPulse.refresh', () => {
      void updateStatusBar(context);
      for (const wv of activeWebviews) {
        safePost(wv, { type: 'pulse-refresh' });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityPulse.accountMenu', () => {
      void openIdeAccountMenu(context).catch(() => {});
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveColorTheme(() => {
      for (const wv of activeWebviews) {
        safePost(wv, { type: 'theme-change' });
      }
    })
  );

  void updateStatusBar(context);
  statusPollTimer = setInterval(() => void updateStatusBar(context), 15000);
  context.subscriptions.push({
    dispose: () => {
      if (statusPollTimer) clearInterval(statusPollTimer);
      if (browserServerCtrl) {
        const ctrl = browserServerCtrl;
        browserServerCtrl = null;
        void ctrl.stop().catch(() => null);
      }
    },
  });
}

function deactivate() {
  if (statusPollTimer) clearInterval(statusPollTimer);
  if (browserServerCtrl) {
    const ctrl = browserServerCtrl;
    browserServerCtrl = null;
    return ctrl.stop().catch(() => null);
  }
  return undefined;
}

module.exports = {
  activate,
  deactivate,
  resolvePulseRoot,
  buildWebviewHtml,
};
