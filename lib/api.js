// Logique de l'API commune au serveur Node et au Worker Cloudflare.
import { ApiError } from './cozytouch.js';
import { samplesFrom, summarize } from './history.js';

// Overkiz limite les appels : un seul relevé partagé par tous les téléphones,
// au plus toutes les 30 s (8 s juste après une commande), et une pause en cas de 429.
const DEVICE_TTL_MS = 30_000;
const MIN_FETCH_MS = 8_000;
const BACKOFF_MS = [2, 4, 8, 15].map((m) => m * 60_000);
const REFRESH_MIN_MS = 2 * 60_000;
const PLACES_CACHE_MS = 10 * 60_000;
const MAX_COMMANDS_PER_DEVICE = 3;
export const MAX_BODY = 16 * 1024;

// APP_TOKENS=nom:code,nom:code — un code par personne, révocable séparément.
export function parseUsers(value = '') {
  const users = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const i = entry.indexOf(':');
      return { name: entry.slice(0, i).trim(), token: entry.slice(i + 1).trim() };
    });
  if (users.length === 0 || users.some((u) => !u.name || u.token.length < 16)) {
    throw new Error('APP_TOKENS invalide : nom:code séparés par des virgules, codes de 16 caractères minimum');
  }
  return users;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// Comparaison à temps constant des empreintes (même longueur).
function sameBytes(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Pièces définies dans Cozytouch (oid -> nom), sans la racine (le logement).
function placeNames(root) {
  const names = new Map();
  const walk = (place) => {
    for (const sub of place?.subPlaces ?? []) {
      if (sub.label) names.set(sub.oid, sub.label);
      walk(sub);
    }
  };
  walk(root);
  return names;
}

function simplify(d, places) {
  const def = d.definition ?? {};
  return {
    url: d.deviceURL,
    label: d.label,
    room: places.get(d.placeOID) ?? null,
    uiClass: d.uiClass ?? def.uiClass,
    widget: d.widget ?? def.widgetName,
    controllableName: d.controllableName,
    available: d.available !== false,
    states: Object.fromEntries((d.states ?? []).map((s) => [s.name, s.value])),
    commands: (def.commands ?? []).map((c) => c.commandName),
    values: Object.fromEntries(
      (def.states ?? []).filter((s) => Array.isArray(s.values)).map((s) => [s.qualifiedName, s.values]),
    ),
  };
}

// Seules les commandes utilisées par l'app passent, avec des valeurs attendues :
// un code d'accès ne permet ni de renommer, ni de désappairer, ni de reprogrammer un radiateur.
const oneOf = (values) => (p) => p.length === 1 && values.includes(p[0]);
const ALLOWED_COMMANDS = {
  setTargetTemperature: (p) => p.length === 1 && typeof p[0] === 'number' && p[0] >= 5 && p[0] <= 30,
  setOperatingMode: oneOf(['basic', 'internal', 'auto', 'standby']),
  setHeatingLevel: oneOf(['comfort', 'comfort-1', 'comfort-2', 'eco', 'frostprotection', 'off', 'boost']),
};

// Vérifie un en-tête « Bearer <code> » et renvoie le nom de la personne, ou null.
export function createAuthenticator(users) {
  const hashedUsers = Promise.all(users.map(async (u) => ({ name: u.name, hash: await sha256(u.token) })));
  return async function authenticate(authorization) {
    const given = await sha256(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
    let found = null;
    for (const u of await hashedUsers) {
      if (sameBytes(given, u.hash)) found = u.name;
    }
    return found;
  };
}

/**
 * @param client CozytouchClient ou MockClient
 * @param users  résultat de parseUsers
 * @param history stockage facultatif des relevés ({ add(rows), since(ts) })
 * @returns handle({ method, pathname, search, authorization, readText, remote }) -> { status, body },
 *          avec handle.sample() pour enregistrer un relevé
 */
export function createApi({ client, users, mock = false, history = null }) {
  const authenticate = createAuthenticator(users);
  let cache = { at: 0, devices: null };
  let placesCache = { at: 0, names: new Map() };

  // Les pièces changent rarement ; en cas d'échec on garde les noms connus.
  async function loadPlaces() {
    if (Date.now() - placesCache.at < PLACES_CACHE_MS) return placesCache.names;
    try {
      placesCache = { at: Date.now(), names: placeNames(await client.getPlaces()) };
    } catch (e) {
      console.warn(`[api] pièces indisponibles : ${e.message}`);
    }
    return placesCache.names;
  }

  let dirty = false;
  let inFlight = null;
  let blockedUntil = 0;
  let strikes = 0;
  let lastRefresh = 0;

  const minutesLeft = () => Math.ceil((blockedUntil - Date.now()) / 60_000);

  async function fetchDevices() {
    try {
      const [raw, places] = await Promise.all([client.getDevices(), loadPlaces()]);
      cache = { at: Date.now(), devices: raw.map((d) => simplify(d, places)) };
      dirty = false;
      strikes = 0;
    } catch (e) {
      if (e.upstream === 429) {
        blockedUntil = Date.now() + BACKOFF_MS[Math.min(strikes, BACKOFF_MS.length - 1)];
        strikes += 1;
        console.warn(`[api] Overkiz sature, pause de ${minutesLeft()} min`);
      }
      throw e;
    }
  }

  // Renvoie { devices, at, stale } : l'état en cache si Overkiz est en pause ou si le relevé est récent.
  async function loadDevices() {
    const age = Date.now() - cache.at;
    const fresh = cache.devices && (dirty ? age < MIN_FETCH_MS : age < DEVICE_TTL_MS);
    if (!fresh && Date.now() >= blockedUntil) {
      inFlight ??= fetchDevices().finally(() => { inFlight = null; });
      try {
        await inFlight;
      } catch (e) {
        if (!cache.devices && e.upstream !== 429) throw e;
      }
    }
    if (!cache.devices) {
      throw new ApiError(503, `Cozytouch limite les appels, réessaie dans ${minutesLeft()} min`);
    }
    return { devices: cache.devices, at: cache.at, stale: Date.now() - cache.at > DEVICE_TTL_MS * 2 };
  }

  async function readJson(readText) {
    const text = await readText();
    if (text.length > MAX_BODY) throw new ApiError(413, 'Requête trop grosse');
    try {
      return JSON.parse(text || '{}');
    } catch {
      throw new ApiError(400, 'JSON invalide');
    }
  }

  // N'accepte que des commandes déclarées par l'appareil : l'API n'est pas un proxy ouvert.
  // Les commandes d'un même appareil sont regroupées et envoyées dans l'ordre.
  async function validateActions(body) {
    const actions = body?.actions;
    if (!Array.isArray(actions) || actions.length === 0 || actions.length > 40) {
      throw new ApiError(400, 'actions attendues (1 à 40)');
    }
    const { devices } = await loadDevices();
    const grouped = new Map();
    for (const { url, command, parameters = [] } of actions) {
      const device = devices.find((d) => d.url === url);
      if (!device) throw new ApiError(400, `Appareil inconnu : ${url}`);
      if (!ALLOWED_COMMANDS[command] || !device.commands.includes(command)) {
        throw new ApiError(400, `Commande ${command} non autorisée pour ${device.label}`);
      }
      if (!Array.isArray(parameters) || !ALLOWED_COMMANDS[command](parameters)) {
        throw new ApiError(400, `Paramètres invalides pour ${command}`);
      }
      if (!grouped.has(url)) grouped.set(url, { deviceURL: url, commands: [] });
      const action = grouped.get(url);
      if (action.commands.length >= MAX_COMMANDS_PER_DEVICE) {
        throw new ApiError(400, `Trop de commandes pour ${device.label}`);
      }
      action.commands.push({ name: command, parameters });
    }
    return [...grouped.values()];
  }

  async function sample() {
    if (!history) return;
    const { devices, at } = await loadDevices();
    if (Date.now() - at < DEVICE_TTL_MS * 2) await history.add(samplesFrom(devices, at));
  }

  async function readHistory(search) {
    if (!history) return { series: {} };
    const days = Math.min(30, Math.max(1, Number(new URLSearchParams(search).get('days')) || 1));
    const bucketMs = days <= 1 ? 15 * 60_000 : days <= 7 ? 3600_000 : 3 * 3600_000;
    const from = Date.now() - days * 24 * 3600_000;
    // Une journée de plus pour calculer la consommation du premier jour.
    const rows = await history.since(from - 24 * 3600_000);
    const series = summarize(rows, bucketMs);
    for (const s of Object.values(series)) s.points = s.points.filter(([ts]) => ts >= from - bucketMs);
    return { series, from, bucketMs };
  }

  async function route({ method, pathname, search = '', authorization, readText, remote }) {
    const user = await authenticate(authorization);
    if (!user) {
      console.warn(`[auth] code refusé pour ${method} ${pathname} depuis ${remote ?? '?'}`);
      throw new ApiError(401, 'Code d’accès invalide');
    }
    if (method === 'GET' && pathname === '/api/devices') {
      const { devices, at, stale } = await loadDevices();
      return { status: 200, body: { devices, mock, stale, at: new Date(at).toISOString() } };
    }
    if (method === 'GET' && pathname === '/api/history') {
      return { status: 200, body: await readHistory(search) };
    }
    if (method === 'POST' && pathname === '/api/refresh') {
      // Demande aux radiateurs de renvoyer leur état : coûteux, donc au plus toutes les 2 min.
      if (Date.now() - lastRefresh > REFRESH_MIN_MS && Date.now() >= blockedUntil) {
        lastRefresh = Date.now();
        await client.refreshStates();
        dirty = true;
      }
      return { status: 202, body: { ok: true } };
    }
    if (method === 'POST' && pathname === '/api/exec') {
      const actions = await validateActions(await readJson(readText));
      const execId = await client.execute(actions);
      dirty = true;
      const detail = actions
        .map((a) => `${a.deviceURL} ${a.commands.map((c) => `${c.name}(${c.parameters.join(',')})`).join(' ')}`)
        .join(' | ');
      console.info(`[exec] ${user} ${execId} ${detail}`);
      return { status: 200, body: { execId } };
    }
    throw new ApiError(404, 'Route inconnue');
  }

  async function handle(request) {
    try {
      return await route(request);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status >= 500) console.error(`[api] ${request.method} ${request.pathname} : ${e.message}`);
      return { status, body: { error: e.message } };
    }
  }
  handle.sample = sample;
  return handle;
}
