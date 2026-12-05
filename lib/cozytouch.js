// Client du cloud Overkiz utilisé par Cozytouch (Atlantic / Thermor / Sauter).
// Flux d'authentification repris de pyoverkiz : token Atlantic -> JWT -> session Overkiz.

const ATLANTIC_API = 'https://apis.groupe-atlantic.com';
const CLIENT_ID = 'Q3RfMUpWeVRtSUxYOEllZkE3YVVOQmpGblpVYToyRWNORHpfZHkzNDJVSnFvMlo3cFNKTnZVdjBh';
const OVERKIZ_API = 'https://ha110-1.overkiz.com/enduser-mobile-web/enduserAPI/';
const LOGIN_COOLDOWN_MS = 60_000;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class CozytouchClient {
  #username;
  #password;
  #cookie = null;
  #loginPromise = null;
  #lastLoginFailure = 0;
  #session;

  // session : stockage facultatif du cookie Overkiz ({ load, save }) pour éviter
  // une reconnexion à chaque redémarrage (Durable Object côté Cloudflare).
  constructor({ username, password, session }) {
    this.#username = username;
    this.#password = password;
    this.#session = session;
  }

  async getDevices() {
    return this.#request('GET', 'setup/devices');
  }

  async getPlaces() {
    return this.#request('GET', 'setup/places');
  }

  async refreshStates() {
    await this.#request('POST', 'setup/devices/states/refresh');
  }

  async execute(actions, label = 'PWA radiateurs') {
    const result = await this.#request('POST', 'exec/apply', { label, actions });
    return result?.execId;
  }

  async #request(method, path, body, retry = true) {
    if (!this.#cookie) this.#cookie = (await this.#session?.load()) ?? null;
    if (!this.#cookie) await this.#ensureLogin();
    const res = await fetch(OVERKIZ_API + path, {
      method,
      headers: {
        Cookie: this.#cookie,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && retry) {
      // Session expirée : on l'oublie aussi dans le stockage, sinon elle serait rechargée telle quelle.
      this.#cookie = null;
      await this.#session?.save(null);
      return this.#request(method, path, body, false);
    }
    const data = await readBody(res);
    if (!res.ok) {
      const error = new ApiError(res.status === 429 ? 503 : 502, `Overkiz ${res.status} sur ${path} : ${data?.error ?? data ?? 'erreur'}`);
      error.upstream = res.status;
      throw error;
    }
    return data;
  }

  #ensureLogin() {
    if (!this.#loginPromise) {
      this.#loginPromise = this.#login().finally(() => {
        this.#loginPromise = null;
      });
    }
    return this.#loginPromise;
  }

  async #login() {
    const wait = this.#lastLoginFailure + LOGIN_COOLDOWN_MS - Date.now();
    if (wait > 0) {
      throw new ApiError(503, `Connexion Cozytouch en échec, nouvel essai dans ${Math.ceil(wait / 1000)} s`);
    }
    try {
      const tokenRes = await fetch(`${ATLANTIC_API}/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${CLIENT_ID}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'password',
          username: `GA-PRIVATEPERSON/${this.#username}`,
          password: this.#password,
        }),
      });
      const token = (await readBody(tokenRes)) ?? {};
      if (token.error === 'invalid_grant') throw new ApiError(502, 'Identifiants Cozytouch refusés');
      if (!token.access_token) throw new ApiError(502, `Pas de token Atlantic (HTTP ${tokenRes.status})`);

      const jwtRes = await fetch(`${ATLANTIC_API}/magellan/accounts/jwt`, {
        headers: { Authorization: `Bearer ${token.access_token}` },
      });
      const jwt = (await jwtRes.text()).trim().replace(/^"|"$/g, '');
      if (!jwtRes.ok || !jwt) throw new ApiError(502, `Pas de JWT Atlantic (HTTP ${jwtRes.status})`);

      const loginRes = await fetch(`${OVERKIZ_API}login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ jwt }),
      });
      if (!loginRes.ok) {
        const data = await readBody(loginRes);
        throw new ApiError(502, `Connexion Overkiz refusée (HTTP ${loginRes.status}) : ${data?.error ?? ''}`);
      }
      const cookie = loginRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      if (!cookie) throw new ApiError(502, 'Pas de cookie de session Overkiz');
      this.#cookie = cookie;
      await this.#session?.save(cookie);
      console.info(`[cozytouch] session ouverte pour ${this.#username}`);
    } catch (e) {
      this.#lastLoginFailure = Date.now();
      console.error(`[cozytouch] échec de connexion : ${e.message}`);
      throw e instanceof ApiError ? e : new ApiError(502, `Cozytouch injoignable : ${e.message}`);
    }
  }
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
