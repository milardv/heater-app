// Worker Cloudflare : relais entre la PWA (GitHub Pages) et le cloud Cozytouch.
// Un Durable Object unique garde la session Overkiz : une seule connexion pour tous les appels.
import { DurableObject } from 'cloudflare:workers';
import { CozytouchClient } from '../lib/cozytouch.js';
import { MockClient } from '../lib/mock.js';
import { createApi, createAuthenticator, parseUsers } from '../lib/api.js';
import { KEEP_MS, SAMPLE_EVERY_MS } from '../lib/history.js';

// Relevés conservés dans le SQLite du Durable Object.
class SqlHistory {
  #sql;

  constructor(sql) {
    this.#sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS samples (
      ts INTEGER NOT NULL, url TEXT NOT NULL, temp REAL, target REAL, rate REAL, energy REAL)`);
    sql.exec('CREATE INDEX IF NOT EXISTS samples_ts ON samples (ts)');
  }

  async add(rows) {
    for (const r of rows) {
      this.#sql.exec('INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?)', r.ts, r.url, r.temp, r.target, r.rate, r.energy);
    }
    this.#sql.exec('DELETE FROM samples WHERE ts < ?', Date.now() - KEEP_MS);
  }

  async since(ts) {
    return this.#sql.exec('SELECT ts, url, temp, target, rate, energy FROM samples WHERE ts >= ? ORDER BY ts', ts).toArray();
  }
}

export class Gateway extends DurableObject {
  #api = null;

  #getApi() {
    if (!this.#api) {
      const { env, ctx } = this;
      const mock = env.MOCK === '1';
      if (!mock && (!env.COZYTOUCH_USERNAME || !env.COZYTOUCH_PASSWORD)) {
        throw new Error('Secrets COZYTOUCH_USERNAME / COZYTOUCH_PASSWORD manquants');
      }
      const client = mock
        ? new MockClient()
        : new CozytouchClient({
            username: env.COZYTOUCH_USERNAME,
            password: env.COZYTOUCH_PASSWORD,
            session: {
              load: () => ctx.storage.get('cookie'),
              save: (cookie) => ctx.storage.put('cookie', cookie),
            },
          });
      this.#api = createApi({ client, users: parseUsers(env.APP_TOKENS), mock, history: new SqlHistory(ctx.storage.sql) });
    }
    return this.#api;
  }

  // Relevé toutes les 15 min, même quand personne n'ouvre l'app.
  async alarm() {
    try {
      await this.#getApi().sample();
    } catch (e) {
      console.error(`[history] relevé impossible : ${e.message}`);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + SAMPLE_EVERY_MS);
    }
  }

  async fetch(request) {
    let result;
    try {
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 5_000);
      const { pathname, search } = new URL(request.url);
      result = await this.#getApi()({
        method: request.method,
        pathname,
        search,
        authorization: request.headers.get('Authorization'),
        readText: () => request.text(),
        remote: request.headers.get('CF-Connecting-IP'),
      });
    } catch (e) {
      console.error(`[worker] configuration : ${e.message}`);
      result = { status: 500, body: { error: 'Serveur mal configuré' } };
    }
    return Response.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim());
  if (!origin || !allowed.includes(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

let authCache = { tokens: null, authenticate: null };
function authenticator(env) {
  if (authCache.tokens !== env.APP_TOKENS) {
    authCache = { tokens: env.APP_TOKENS, authenticate: createAuthenticator(parseUsers(env.APP_TOKENS)) };
  }
  return authCache.authenticate;
}

function reject(status, error, cors) {
  return Response.json({ error }, { status, headers: { ...cors, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) {
      return new Response('Not found', { status: 404, headers: cors });
    }

    // Filtrage avant le Durable Object : débit limité par IP, code vérifié ici puis à nouveau dans l'API.
    const ip = request.headers.get('CF-Connecting-IP') ?? 'inconnue';
    if (env.API_LIMITER && !(await env.API_LIMITER.limit({ key: ip })).success) {
      return reject(429, 'Trop de requêtes, réessaie dans une minute', cors);
    }
    let user;
    try {
      user = await authenticator(env)(request.headers.get('Authorization'));
    } catch (e) {
      console.error(`[worker] configuration : ${e.message}`);
      return reject(500, 'Serveur mal configuré', cors);
    }
    if (!user) {
      const limited = env.AUTH_LIMITER && !(await env.AUTH_LIMITER.limit({ key: ip })).success;
      console.warn(`[auth] code refusé pour ${request.method} ${pathname} depuis ${ip}${limited ? ' (bloquée)' : ''}`);
      return limited ? reject(429, 'Trop d’essais, réessaie dans une minute', cors) : reject(401, 'Code d’accès invalide', cors);
    }

    const stub = env.GATEWAY.get(env.GATEWAY.idFromName('main'));
    const response = await stub.fetch(request);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(cors)) headers.set(key, value);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  },
};
