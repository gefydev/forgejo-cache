import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, normalizar } from '../server.mjs';

function fakeRes() {
  const r = { status: null, headers: {}, body: '' };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; };
  r.end = (b) => { r.body = b ? b.toString() : ''; };
  return r;
}
const upstream = (routes, calls = []) => async (url) => {
  calls.push(url);
  const path = url.replace('https://git.test', '');
  const hit = routes[path];
  if (hit === 'down') throw new Error('red');
  if (!hit) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(hit.body), { status: hit.status || 200, headers: { 'content-type': 'application/json', ...(hit.headers || {}) } });
};
const pedir = async (h, url, method = 'GET', authorization = 'token t') => { const r = fakeRes(); await h({ url, method, headers: { authorization } }, r); return r; };

test('normalizar: solo rutas permitidas y parámetros conocidos', () => {
  assert.equal(normalizar('/api/v1/user'), null);
  assert.equal(normalizar('/api/v1/repos/xcl/xcl/contents/x'), null);
  assert.equal(normalizar('/api/v1/repos/xcl/xcl/issues?limit=99'), null);
  assert.equal(normalizar('/api/v1/repos/xcl/xcl/issues?page=0'), null);
  assert.equal(normalizar('/api/v1/repos/xcl/xcl/issues?z=1&state=all').key, '/api/v1/repos/xcl/xcl/issues?state=all');
  assert.equal(normalizar('/api/v1/repos/search?private=true&limit=50').key, '/api/v1/repos/search?limit=50&private=false');
});

test('repo público: responde, cachea y pasa x-total-count', async () => {
  const calls = [];
  const h = createHandler({ base: 'https://git.test', token: 't', fetchImpl: upstream({
    '/api/v1/repos/xcl/xcl': { body: { private: false, stars_count: 3 } },
    '/api/v1/repos/xcl/xcl/issues?state=all': { body: [{ number: 1 }], headers: { 'x-total-count': '1' } }
  }, calls) });
  const a = await pedir(h, '/api/v1/repos/xcl/xcl/issues?state=all');
  assert.equal(a.status, 200); assert.equal(a.headers['x-cache'], 'MISS'); assert.equal(a.headers['x-total-count'], '1');
  const b = await pedir(h, '/api/v1/repos/xcl/xcl/issues?state=all');
  assert.equal(b.headers['x-cache'], 'HIT');
  assert.equal(calls.length, 2);
});

test('repo privado: 404 y no filtra nada', async () => {
  const h = createHandler({ base: 'https://git.test', token: 't', fetchImpl: upstream({
    '/api/v1/repos/xcl/secreto': { body: { private: true } },
    '/api/v1/repos/xcl/secreto/commits': { body: [{ sha: 'x' }] }
  }) });
  assert.equal((await pedir(h, '/api/v1/repos/xcl/secreto/commits')).status, 404);
});

test('no es solo lectura ni rutas ajenas', async () => {
  const h = createHandler({ base: 'https://git.test', token: 't', fetchImpl: upstream({}) });
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl', 'POST')).status, 405);
  assert.equal((await pedir(h, '/api/v1/user')).status, 404);
  assert.equal((await pedir(h, '/healthz')).status, 200);
});

test('Forgejo caído: sirve lo último bueno (STALE) y 502 si no hay nada', async () => {
  let t = 0;
  const routes = { '/api/v1/repos/xcl/xcl': { body: { private: false } }, '/api/v1/repos/xcl/xcl/commits': { body: [1] } };
  const h = createHandler({ base: 'https://git.test', token: 't', ttlMs: 1000, now: () => t, log: () => {}, fetchImpl: async (u) => upstream(routes)(u) });
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl/commits')).headers['x-cache'], 'MISS');
  t = 5000;
  routes['/api/v1/repos/xcl/xcl/commits'] = 'down'; routes['/api/v1/repos/xcl/xcl'] = { body: { private: false } };
  const r = await pedir(h, '/api/v1/repos/xcl/xcl/commits');
  assert.equal(r.status, 200); assert.equal(r.headers['x-cache'], 'STALE');
  const h2 = createHandler({ base: 'https://git.test', token: 't', log: () => {}, fetchImpl: async () => { throw new Error('red'); } });
  assert.equal((await pedir(h2, '/api/v1/repos/xcl/xcl/commits')).status, 502);
});

test('un desafío de Cloudflare no se cachea como dato', async () => {
  const h = createHandler({ base: 'https://git.test', token: 't', log: () => {}, fetchImpl: async () => new Response('<html>Just a moment</html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }) });
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl')).status, 502);
});

test('sin token, o con uno distinto, no entra (401), salvo /healthz', async () => {
  const h = createHandler({ base: 'https://git.test', token: 't', fetchImpl: upstream({ '/api/v1/repos/xcl/xcl': { body: { private: false } } }) });
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl', 'GET', null)).status, 401);
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl', 'GET', 'token otro')).status, 401);
  assert.equal((await pedir(h, '/api/v1/repos/xcl/xcl', 'GET', 'Bearer t')).status, 200);
  assert.equal((await pedir(h, '/healthz', 'GET', null)).status, 200);
});
