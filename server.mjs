// Caché de solo lectura delante de la API de Forgejo.
// Para qué: Cloudflare desafía a las IP de datacenter (GitHub Actions, Vercel) y la API de Forgejo da 403. Este servicio
// corre en una IP que no se desafía, lee con un token de solo lectura (que nunca sale de acá) y entrega la misma respuesta
// a quien la pida. Sin dependencias: Node 22.
//   FORGEJO_BASE        https://git.xcl.st
//   FORGEJO_TOKEN       token de solo lectura (o FORGEJO_TOKEN_FILE con la ruta de un archivo que lo contiene)
//   TTL_MS              cuánto dura una respuesta fresca (300000 = 5 min)
//   STALE_MS            cuánto se sirve lo último bueno si Forgejo no responde (86400000 = 24 h)
//   PORT                3000
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const REPO_PATH = /^\/api\/v1\/repos\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})(\/(?:issues|commits|pulls))?$/;
const SEARCH_PATH = /^\/api\/v1\/repos\/search$/;
// Solo estos parámetros llegan a Forgejo; cualquier otro se descarta.
const PARAMS = new Set(['state', 'type', 'created_by', 'limit', 'page', 'since', 'until']);
const MAX_LIMIT = 50;
const MAX_PAGE = 50;
const MAX_ENTRIES = 300;

export function normalizar(url) {
  const u = new URL(url, 'http://x');
  if (url.length > 400) return null;
  let kind = null;
  let repo = null;
  if (SEARCH_PATH.test(u.pathname)) kind = 'search';
  else {
    const m = REPO_PATH.exec(u.pathname);
    if (m) { kind = 'repo'; repo = `${m[1]}/${m[2]}`; }
  }
  if (!kind) return null;
  const q = [];
  for (const [k, v] of [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!PARAMS.has(k)) continue;
    if (v.length > 80) return null;
    if (k === 'limit' && !(Number(v) >= 1 && Number(v) <= MAX_LIMIT)) return null;
    if (k === 'page' && !(Number(v) >= 1 && Number(v) <= MAX_PAGE)) return null;
    q.push([k, v]);
  }
  // en la búsqueda solo se piden repos públicos, sin importar lo que mande el cliente
  if (kind === 'search') q.push(['private', 'false']);
  const qs = new URLSearchParams(q.sort(([a], [b]) => a.localeCompare(b))).toString();
  return { kind, repo, key: `${u.pathname}${qs ? `?${qs}` : ''}` };
}

function tokenValido(header, token) {
  const m = /^(?:token|bearer)\s+(\S+)$/i.exec(String(header || ''));
  if (!m || !token) return false;
  const a = crypto.createHash('sha256').update(m[1]).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createHandler({ base, token, ttlMs = 300000, staleMs = 86400000, fetchImpl = fetch, now = Date.now, log = console.log } = {}) {
  const origin = String(base).replace(/\/+$/, '');
  const cache = new Map();
  const enVuelo = new Map();

  async function traer(key) {
    const prev = cache.get(key);
    if (prev && now() - prev.at < ttlMs) return { ...prev, estado: 'HIT' };
    if (enVuelo.has(key)) return enVuelo.get(key);
    const p = (async () => {
      try {
        const res = await fetchImpl(`${origin}${key}`, {
          headers: { accept: 'application/json', authorization: `token ${token}`, 'user-agent': 'forgejo-cache' },
          signal: AbortSignal.timeout(10000)
        });
        const desafio = res.headers.get('cf-mitigated') === 'challenge' || (res.status === 403 && /text\/html/i.test(res.headers.get('content-type') || ''));
        if (res.ok && !desafio) {
          const entry = { status: 200, body: Buffer.from(await res.arrayBuffer()), total: res.headers.get('x-total-count'), at: now() };
          cache.delete(key);
          cache.set(key, entry);
          while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
          return { ...entry, estado: 'MISS' };
        }
        if (res.status === 404) return { status: 404, body: Buffer.from('{"message":"not found"}'), estado: 'MISS' };
        throw new Error(`HTTP ${res.status}${desafio ? ' (desafío)' : ''}`);
      } catch (e) {
        log(`[forgejo-cache] ${key.split('?')[0]}: ${e.message}`);
        if (prev && now() - prev.at < staleMs) return { ...prev, estado: 'STALE' };
        return { status: 502, body: Buffer.from('{"message":"upstream unavailable"}'), estado: 'ERROR' };
      } finally {
        enVuelo.delete(key);
      }
    })();
    enVuelo.set(key, p);
    return p;
  }

  return async function handler(req, res) {
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.url === '/healthz') return send(200, '{"ok":true}');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, '{"message":"solo lectura"}', { allow: 'GET, HEAD' });
    // La instancia exige sesión para todo (y los commits traen emails): este caché no es más abierto que ella.
    // Quien consulta manda el mismo token de Forgejo que ya tiene en su Action (`Authorization: token …`).
    if (!tokenValido(req.headers?.authorization, token)) return send(401, '{"message":"token requerido"}', { 'www-authenticate': 'token' });
    const n = normalizar(req.url || '/');
    if (!n) return send(404, '{"message":"ruta no permitida"}');
    if (n.kind === 'repo') {
      // solo repos públicos: el token podría ver privados y eso no sale de acá
      const meta = await traer(`/api/v1/repos/${n.repo}`);
      if (meta.status !== 200) return send(meta.status === 404 ? 404 : 502, meta.body);
      let privado = true;
      try { privado = JSON.parse(meta.body.toString()).private !== false; } catch { /* queda como privado */ }
      if (privado) return send(404, '{"message":"not found"}');
    }
    const r = await traer(n.key);
    const headers = { 'x-cache': r.estado, 'cache-control': r.status === 200 ? 'public, max-age=60' : 'no-store' };
    if (r.total) headers['x-total-count'] = r.total;
    return send(r.status, r.body, headers);
  };
}

export function leerToken(env = process.env) {
  if (env.FORGEJO_TOKEN) return env.FORGEJO_TOKEN.trim();
  if (env.FORGEJO_TOKEN_FILE) return fs.readFileSync(env.FORGEJO_TOKEN_FILE, 'utf8').trim();
  return '';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = leerToken();
  if (!token) { console.error('falta FORGEJO_TOKEN o FORGEJO_TOKEN_FILE'); process.exit(1); }
  const handler = createHandler({
    base: process.env.FORGEJO_BASE || 'https://git.xcl.st',
    token,
    ttlMs: Number(process.env.TTL_MS) || 300000,
    staleMs: Number(process.env.STALE_MS) || 86400000
  });
  http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); })).listen(Number(process.env.PORT) || 3000); // sin host: escucha en IPv4 e IPv6 (el healthcheck usa localhost)
  console.log('[forgejo-cache] escuchando');
}
