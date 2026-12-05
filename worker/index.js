// Worker Cloudflare : relais entre la PWA (GitHub Pages) et le cloud Cozytouch.
// Un Durable Object unique garde la session Overkiz : une seule connexion pour tous les appels.
import { DurableObject } from 'cloudflare:workers';
import { CozytouchClient } from '../lib/cozytouch.js';
import { MockClient } from '../lib/mock.js';
import { createApi, parseUsers } from '../lib/api.js';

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
      this.#api = createApi({ client, users: parseUsers(env.APP_TOKENS), mock });
    }
    return this.#api;
  }

  async fetch(request) {
    let result;
    try {
      const { pathname } = new URL(request.url);
      result = await this.#getApi()({
        method: request.method,
        pathname,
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

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) {
      return new Response('Not found', { status: 404, headers: cors });
    }
    const stub = env.GATEWAY.get(env.GATEWAY.idFromName('main'));
    const response = await stub.fetch(request);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(cors)) headers.set(key, value);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  },
};
