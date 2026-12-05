import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, CozytouchClient } from './lib/cozytouch.js';
import { MockClient } from './lib/mock.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // pas de .env : variables d'environnement uniquement
}

const { COZYTOUCH_USERNAME, COZYTOUCH_PASSWORD, MOCK } = process.env;
const PORT = Number(process.env.PORT ?? 8787);
// Par défaut, seul `tailscale serve` (local) atteint le serveur.
const HOST = process.env.HOST ?? '127.0.0.1';
const mock = MOCK === '1';

// APP_TOKENS=nom:code,nom:code — un code par personne, révocable séparément.
const users = (process.env.APP_TOKENS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const i = entry.indexOf(':');
    return { name: entry.slice(0, i).trim(), token: entry.slice(i + 1).trim() };
  });
if (users.length === 0 || users.some((u) => !u.name || u.token.length < 16)) {
  console.error('APP_TOKENS invalide dans .env : nom:code séparés par des virgules, codes de 16 caractères minimum');
  process.exit(1);
}
if (!mock && (!COZYTOUCH_USERNAME || !COZYTOUCH_PASSWORD)) {
  console.error('COZYTOUCH_USERNAME / COZYTOUCH_PASSWORD manquants dans .env (ou MOCK=1)');
  process.exit(1);
}

const client = mock
  ? new MockClient()
  : new CozytouchClient({ username: COZYTOUCH_USERNAME, password: COZYTOUCH_PASSWORD });

const PUBLIC_DIR = path.join(ROOT, 'public');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const MAX_BODY = 16 * 1024;
const DEVICE_CACHE_MS = 5_000;

let deviceCache = { at: 0, devices: null };

async function loadDevices(force = false) {
  if (!force && deviceCache.devices && Date.now() - deviceCache.at < DEVICE_CACHE_MS) {
    return deviceCache.devices;
  }
  const raw = await client.getDevices();
  deviceCache = { at: Date.now(), devices: raw.map(simplify) };
  return deviceCache.devices;
}

function simplify(d) {
  const def = d.definition ?? {};
  return {
    url: d.deviceURL,
    label: d.label,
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

function hash(value) {
  return createHash('sha256').update(value).digest();
}
const userHashes = users.map((u) => ({ name: u.name, hash: hash(u.token) }));

function authenticate(req) {
  const header = req.headers.authorization ?? '';
  const given = hash(header.startsWith('Bearer ') ? header.slice(7) : '');
  let found = null;
  for (const u of userHashes) {
    if (timingSafeEqual(given, u.hash)) found = u.name;
  }
  return found;
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(413, 'Requête trop grosse');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new ApiError(400, 'JSON invalide');
  }
}

function isParam(p) {
  return (typeof p === 'number' && Number.isFinite(p)) || (typeof p === 'string' && p.length <= 64);
}

// N'accepte que des commandes déclarées par l'appareil : le serveur n'est pas un proxy ouvert.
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

async function handleApi(req, res, pathname) {
  const user = authenticate(req);
  if (!user) {
    console.warn(`[auth] code refusé pour ${req.method} ${pathname} depuis ${req.socket.remoteAddress}`);
    throw new ApiError(401, 'Code d’accès invalide');
  }

  if (req.method === 'GET' && pathname === '/api/devices') {
    const devices = await loadDevices(true);
    return sendJson(res, 200, { devices, mock, at: new Date().toISOString() });
  }
  if (req.method === 'POST' && pathname === '/api/refresh') {
    await client.refreshStates();
    return sendJson(res, 202, { ok: true });
  }
  if (req.method === 'POST' && pathname === '/api/exec') {
    const actions = await validateActions(await readJson(req));
    const execId = await client.execute(actions);
    deviceCache.at = 0;
    console.info(
      `[exec] ${user} ${execId} ${actions.map((a) => `${a.deviceURL} ${a.commands[0].name}(${a.commands[0].parameters.join(',')})`).join(' | ')}`,
    );
    return sendJson(res, 200, { execId });
  }
  throw new ApiError(404, 'Route inconnue');
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new ApiError(404, 'Introuvable');
  let content;
  try {
    content = await readFile(file);
  } catch {
    throw new ApiError(404, 'Introuvable');
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': ext === '.png' ? 'public, max-age=604800' : 'no-cache',
  });
  res.end(content);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
    else if (req.method === 'GET') await serveStatic(res, pathname);
    else throw new ApiError(405, 'Méthode non autorisée');
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 500;
    if (status >= 500) console.error(`[http] ${req.method} ${pathname} : ${e.message}`);
    if (!res.headersSent) sendJson(res, status, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.info(`Radiateurs ${mock ? '(simulation) ' : ''}sur http://${HOST}:${PORT}`);
});
