import { Response, SidecarApp } from 'sidecar_sdk';
import { getRuntimePaths } from './backend/config.mjs';
import { handleApiRoute, readWebAsset } from './backend/router.mjs';

const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

const app = new SidecarApp();
const paths = getRuntimePaths();

for (const assetPath of ['/', '/styles.css', '/app.js', '/i18n.js']) {
  app.page(assetPath, () => {
    const asset = readWebAsset(assetPath);
    if (!asset) {
      return new Response('Not found', { status: 404, contentType: 'text/plain' });
    }
    return new Response(asset.body, {
      status: 200,
      contentType: asset.contentType,
      headers: NO_STORE,
    });
  });
}

function toSidecarResponse(result) {
  if (!result) {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      contentType: 'application/json; charset=utf-8',
    });
  }
  if (result.rawBody !== undefined) {
    return new Response(result.rawBody, {
      status: result.status || 200,
      contentType: result.contentType || 'text/plain; charset=utf-8',
      headers: result.headers || NO_STORE,
    });
  }
  return result.body;
}

for (const getRoute of [
  '/api/health',
  '/api/session',
  '/api/quota',
  '/api/history',
  '/api/settings',
  '/api/export',
  '/api/handoff',
  '/api/audit',
  '/api/identity',
  '/api/digest',
]) {
  app.api(getRoute, async (data) => {
    const res = await handleApiRoute(getRoute, 'GET', data, {
      paths,
      mode: 'sidecar',
      conversationId: app.config?.conversationId || '',
    });
    return toSidecarResponse(res);
  }, 'GET');
}

app.api('/api/settings', async (data) => {
  const res = await handleApiRoute('/api/settings', 'POST', data, {
    paths,
    mode: 'sidecar',
    conversationId: app.config?.conversationId || '',
  });
  return toSidecarResponse(res);
}, 'POST');

app.api('/api/quota/select', async (data) => {
  const res = await handleApiRoute('/api/quota/select', 'POST', data, {
    paths,
    mode: 'sidecar',
    conversationId: app.config?.conversationId || '',
  });
  return toSidecarResponse(res);
}, 'POST');

app.run();
