// Serveur Node : sert la PWA et l'API sur la même origine (usage local ou via Tailscale).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, CozytouchClient } from './lib/cozytouch.js';
import { MockClient, mockHistory } from './lib/mock.js';
import { createApi, MAX_BODY, parseUsers } from './lib/api.js';
import { MemoryHistory, SAMPLE_EVERY_MS } from './lib/history.js';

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

let users;
try {
  users = parseUsers(process.env.APP_TOKENS);
} catch (e) {
  console.error(`${e.message} (fichier .env)`);
  process.exit(1);
}
if (!mock && (!COZYTOUCH_USERNAME || !COZYTOUCH_PASSWORD)) {
  console.error('COZYTOUCH_USERNAME / COZYTOUCH_PASSWORD manquants dans .env (ou MOCK=1)');
  process.exit(1);
}

const client = mock
  ? new MockClient()
  : new CozytouchClient({ username: COZYTOUCH_USERNAME, password: COZYTOUCH_PASSWORD });
const history = new MemoryHistory();
const api = createApi({ client, users, mock, history });
if (mock) await history.add(mockHistory(await client.getDevices()));
const sample = () => api.sample().catch((e) => console.error(`[history] relevé impossible : ${e.message}`));
sample();
setInterval(sample, SAMPLE_EVERY_MS).unref();

const PUBLIC_DIR = path.join(ROOT, 'public');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

async function readText(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(413, 'Requête trop grosse');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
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
  const { pathname, search } = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (pathname.startsWith('/api/')) {
      const { status, body } = await api({
        method: req.method,
        pathname,
        search,
        authorization: req.headers.authorization,
        readText: () => readText(req),
        remote: req.socket.remoteAddress,
      });
      return sendJson(res, status, body);
    }
    if (req.method !== 'GET') throw new ApiError(405, 'Méthode non autorisée');
    await serveStatic(res, pathname);
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 500;
    if (status >= 500) console.error(`[http] ${req.method} ${pathname} : ${e.message}`);
    if (!res.headersSent) sendJson(res, status, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.info(`Radiateurs ${mock ? '(simulation) ' : ''}sur http://${HOST}:${PORT}`);
});
