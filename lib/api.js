// Logique de l'API commune au serveur Node et au Worker Cloudflare.
import { ApiError } from './cozytouch.js';

const DEVICE_CACHE_MS = 5_000;
const PLACES_CACHE_MS = 10 * 60_000;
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

function isParam(p) {
  return (typeof p === 'number' && Number.isFinite(p)) || (typeof p === 'string' && p.length <= 64);
}

/**
 * @param client CozytouchClient ou MockClient
 * @param users  résultat de parseUsers
 * @returns handle({ method, pathname, authorization, readText, remote }) -> { status, body }
 */
export function createApi({ client, users, mock = false }) {
  const hashedUsers = Promise.all(users.map(async (u) => ({ name: u.name, hash: await sha256(u.token) })));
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

  async function loadDevices(force = false) {
    if (!force && cache.devices && Date.now() - cache.at < DEVICE_CACHE_MS) return cache.devices;
    const [raw, places] = await Promise.all([client.getDevices(), loadPlaces()]);
    cache = { at: Date.now(), devices: raw.map((d) => simplify(d, places)) };
    return cache.devices;
  }

  async function authenticate(authorization) {
    const given = await sha256(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
    let found = null;
    for (const u of await hashedUsers) {
      if (sameBytes(given, u.hash)) found = u.name;
    }
    return found;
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
  async function validateActions(body) {
    const actions = body?.actions;
    if (!Array.isArray(actions) || actions.length === 0 || actions.length > 20) {
      throw new ApiError(400, 'actions attendues (1 à 20)');
    }
    const devices = await loadDevices();
    const seen = new Set();
    return actions.map(({ url, command, parameters = [] }) => {
      const device = devices.find((d) => d.url === url);
      if (!device) throw new ApiError(400, `Appareil inconnu : ${url}`);
      if (seen.has(url)) throw new ApiError(400, `Une seule commande par appareil : ${device.label}`);
      seen.add(url);
      if (!device.commands.includes(command)) {
        throw new ApiError(400, `Commande ${command} non supportée par ${device.label}`);
      }
      if (!Array.isArray(parameters) || parameters.length > 5 || !parameters.every(isParam)) {
        throw new ApiError(400, 'Paramètres invalides');
      }
      return { deviceURL: url, commands: [{ name: command, parameters }] };
    });
  }

  async function route({ method, pathname, authorization, readText, remote }) {
    const user = await authenticate(authorization);
    if (!user) {
      console.warn(`[auth] code refusé pour ${method} ${pathname} depuis ${remote ?? '?'}`);
      throw new ApiError(401, 'Code d’accès invalide');
    }
    if (method === 'GET' && pathname === '/api/devices') {
      const devices = await loadDevices(true);
      return { status: 200, body: { devices, mock, at: new Date().toISOString() } };
    }
    if (method === 'POST' && pathname === '/api/refresh') {
      await client.refreshStates();
      return { status: 202, body: { ok: true } };
    }
    if (method === 'POST' && pathname === '/api/exec') {
      const actions = await validateActions(await readJson(readText));
      const execId = await client.execute(actions);
      cache.at = 0;
      const detail = actions
        .map((a) => `${a.deviceURL} ${a.commands[0].name}(${a.commands[0].parameters.join(',')})`)
        .join(' | ');
      console.info(`[exec] ${user} ${execId} ${detail}`);
      return { status: 200, body: { execId } };
    }
    throw new ApiError(404, 'Route inconnue');
  }

  return async function handle(request) {
    try {
      return await route(request);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status >= 500) console.error(`[api] ${request.method} ${request.pathname} : ${e.message}`);
      return { status, body: { error: e.message } };
    }
  };
}
