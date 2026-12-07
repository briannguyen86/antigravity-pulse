#!/usr/bin/env node
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRuntimePaths, loadSettings, parseLocaleToLanguage } from './backend/config.mjs';
import { ensureHubConnection } from './backend/ls-client.mjs';
import { handleApiRoute, readWebAsset } from './backend/router.mjs';

const AUTH_COOKIE = 'ag_pulse_token';
const MAX_BODY_BYTES = 256 * 1024;
const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

export function isLoopbackBindHost(host) {
  const clean = String(host || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean || clean === 'localhost' || clean === '::1' || clean === '0:0:0:0:0:0:0:1') return true;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(clean);
}

function parseCliArgs(argv = []) {
  const out = {
    host: '127.0.0.1',
    port: Number(process.env.ANTIGRAVITY_PULSE_PORT || 8787) || 8787,
    token: String(process.env.ANTIGRAVITY_PULSE_TOKEN || ''),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] || '');
    const eq = raw.indexOf('=');
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const readVal = () => (eq > 0 ? raw.slice(eq + 1).trim() : String(argv[++i] || '').trim());
    if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag === '--host') out.host = readVal() || '127.0.0.1';
    else if (flag === '--port') out.port = Number(readVal()) || 8787;
    else if (flag === '--token') out.token = readVal();
    else if (flag === '--gemini-dir') process.env.ANTIGRAVITY_GEMINI_DIR = readVal();
    else if (flag === '--data-dir') process.env.ANTIGRAVITY_PULSE_DATA_DIR = readVal();
  }
  return out;
}

function sha256Buf(v) {
  return createHash('sha256').update(String(v ?? ''), 'utf8').digest();
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function cookieSignature(secret) {
  return createHmac('sha256', 'antigravity-pulse-cookie-v1').update(secret, 'utf8').digest('hex');
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    let v = raw;
    try {
      v = decodeURIComponent(raw);
    } catch {
      // keep raw value for malformed percent-encoding
    }
    if (k) out[k] = v;
  }
  return out;
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limitBytes) {
        done = true;
        const err = new Error('payload-too-large');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function isLoopbackHostHeader(hostHeader) {
  try {
    return isLoopbackBindHost(new URL(`http://${hostHeader || ''}`).hostname);
  } catch {
    return false;
  }
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    const reqHost = String(req.headers.host || '').split(':')[0].toLowerCase();
    return o.hostname.toLowerCase() === reqHost;
  } catch {
    return false;
  }
}

const PRELOAD_STUB = `
window.sidecar = {
  isStandalone: true,
  conversationId: new URLSearchParams(window.location.search).get('conversationId') || '',
  fetch: window.fetch.bind(window),
  getWorkspaceUris: async () => [],
  onWorkspaceChange: () => () => {}
};
`;

const AUTH_TEXT = {
  en: {
    desc: 'Enter the access token (--token) to unlock the analytics dashboard.',
    err: 'Invalid access token. Please try again.',
    placeholder: 'Access token',
    submit: 'Continue',
  },
  vi: {
    desc: 'Nhập access token (--token) để mở bảng phân tích.',
    err: 'Token không đúng, vui lòng thử lại.',
    placeholder: 'Access token',
    submit: 'Xác nhận',
  },
  zh: {
    desc: '请输入访问令牌 (--token) 以打开分析面板。',
    err: '访问令牌无效，请重试。',
    placeholder: '访问令牌',
    submit: '确认',
  },
  ja: {
    desc: 'アクセストークン (--token) を入力してダッシュボードを開きます。',
    err: 'トークンが正しくありません。もう一度お試しください。',
    placeholder: 'アクセストークン',
    submit: '確認',
  },
  ko: {
    desc: '분석 대시보드를 열려면 액세스 토큰(--token)을 입력하세요.',
    err: '토큰이 올바르지 않습니다. 다시 시도하세요.',
    placeholder: '액세스 토큰',
    submit: '확인',
  },
  es: {
    desc: 'Introduce el token de acceso (--token) para abrir el panel de análisis.',
    err: 'Token incorrecto, inténtalo de nuevo.',
    placeholder: 'Token de acceso',
    submit: 'Continuar',
  },
};

function resolveAuthLang(req, paths) {
  const fromHeader = parseLocaleToLanguage(req?.headers?.['accept-language']);
  if (fromHeader && AUTH_TEXT[fromHeader]) return fromHeader;
  const saved = loadSettings(paths)?.language;
  return AUTH_TEXT[saved] ? saved : 'en';
}

function renderAuthHtml(hasError = false, lang = 'en') {
  const code = AUTH_TEXT[lang] ? lang : 'en';
  const L = AUTH_TEXT[code];
  return `<!doctype html>
<html lang="${code}">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Antigravity Pulse · Access</title>
<style>
  body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100dvh; margin: 0; background: #0f172a; color: #f1f5f9; }
  form { width: min(360px, 90vw); padding: 24px; border-radius: 14px; background: #1e293b; border: 1px solid #334155; display: grid; gap: 12px; }
  h1 { margin: 0; font-size: 18px; }
  p { margin: 0; font-size: 13px; color: #94a3b8; }
  input, button { padding: 10px 12px; border-radius: 8px; font-size: 14px; }
  input { border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
  button { border: 0; background: #0ea5e9; color: #fff; font-weight: 600; cursor: pointer; }
  .err { color: #fb7185; font-size: 13px; }
</style>
</head>
<body>
  <form method="POST" action="/_auth">
    <h1>Antigravity Pulse</h1>
    <p>${L.desc}</p>
    ${hasError ? `<div class="err">${L.err}</div>` : ''}
    <input type="password" name="token" placeholder="${L.placeholder}" required autofocus>
    <button type="submit">${L.submit}</button>
  </form>
</body>
</html>`;
}

export function createStandaloneServer(options = {}) {
  const host = String(options.host || '127.0.0.1');
  const port = Number(options.port ?? 8787);
  const token = String(options.token || '');
  const paths = options.paths || getRuntimePaths();

  if (!isLoopbackBindHost(host) && !token) {
    throw new Error('Non-loopback host binding requires --token <secret> or ANTIGRAVITY_PULSE_TOKEN');
  }

  const expectedCookie = token ? cookieSignature(token) : '';

  function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
    res.end(JSON.stringify(body));
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      sendJson(res, 400, { error: 'bad-request' });
      return;
    }

    // DNS-rebinding guard: a loopback-only server must only answer loopback Host headers.
    if (isLoopbackBindHost(host) && !isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'forbidden-host' });
      return;
    }
    if (!isOriginAllowed(req)) {
      sendJson(res, 403, { error: 'forbidden-origin' });
      return;
    }

    if (token) {
      if (url.pathname === '/_auth' && req.method === 'POST') {
        let body = '';
        try {
          body = await readBody(req, 4096);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
          return;
        }
        const candidate = new URLSearchParams(body).get('token') || '';
        if (safeEqual(candidate, token)) {
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': `${AUTH_COOKIE}=${encodeURIComponent(expectedCookie)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
            ...NO_STORE,
          });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
          res.end(renderAuthHtml(true, resolveAuthLang(req, paths)));
        }
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
      const cookies = parseCookies(req.headers.cookie);
      const authed =
        safeEqual(bearer, token) ||
        (cookies[AUTH_COOKIE] && safeEqual(cookies[AUTH_COOKIE], expectedCookie));

      if (!authed) {
        if (url.pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'unauthorized' });
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
          res.end(renderAuthHtml(false, resolveAuthLang(req, paths)));
        }
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
      res.end(PRELOAD_STUB);
      return;
    }

    if (req.method === 'GET') {
      const asset = readWebAsset(url.pathname);
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset.contentType, ...NO_STORE });
        res.end(asset.body);
        return;
      }
    }

    if (url.pathname.startsWith('/api/')) {
      const data = {};
      for (const [k, v] of url.searchParams.entries()) data[k] = v;

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // CSRF guard: cross-site forms cannot send application/json without a (rejected) CORS preflight.
        const ctype = String(req.headers['content-type'] || '').toLowerCase();
        if (!ctype.includes('application/json')) {
          sendJson(res, 415, { error: 'json-required' });
          return;
        }
        let rawBody = '';
        try {
          rawBody = await readBody(req, MAX_BODY_BYTES);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
          return;
        }
        if (rawBody) {
          let parsed;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            sendJson(res, 400, { error: 'invalid-json' });
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { error: 'json-object-required' });
            return;
          }
          Object.assign(data, parsed);
        }
      }

      const result = await handleApiRoute(url.pathname, req.method, data, { paths, mode: 'standalone' });
      if (!result) {
        sendJson(res, 404, { error: 'not-found' });
        return;
      }
      if (result.rawBody !== undefined) {
        res.writeHead(result.status || 200, {
          'Content-Type': result.contentType || 'text/plain; charset=utf-8',
          ...NO_STORE,
          ...(result.headers || {}),
        });
        res.end(result.rawBody);
        return;
      }
      sendJson(res, result.status || 200, result.body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain', ...NO_STORE });
    res.end('Not found');
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        }
        res.end(JSON.stringify({ error: err?.message || 'internal-error' }));
      } catch {
        // socket already closed
      }
    });
  });

  return {
    server,
    start: () =>
      new Promise((resolveStart, rejectStart) => {
        server.once('error', rejectStart);
        server.listen(port, host, () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
          resolveStart({ host, port: actualPort, url: `http://${displayHost}:${actualPort}` });
        });
      }),
    stop: () => new Promise((resolveStop) => server.close(() => resolveStop())),
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node standalone.mjs [--host 127.0.0.1] [--port 8787] [--token <secret>] [--gemini-dir <path>]');
    process.exit(0);
  }
  const ctrl = createStandaloneServer(args);
  ctrl.start().then(async (info) => {
    const ep = await ensureHubConnection({ force: false }).catch(() => null);
    console.log(`[antigravity-pulse] Web UI: ${info.url}`);
    console.log(`[antigravity-pulse] Language Server: ${ep?.baseUrl ? `connected (${ep.baseUrl})` : 'offline fallback (reading local transcripts)'}`);
  }).catch((err) => {
    console.error(`[antigravity-pulse] Failed to start: ${err.message}`);
    process.exit(1);
  });
}
