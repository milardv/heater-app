import { API_BASE } from './config.js';

const TOKEN_KEY = 'radiateurs.token';
const CACHE_KEY = 'radiateurs.devices';
const TARGET_DEBOUNCE_MS = 1200;
const STEP = 0.5;

const HEATER_COMMANDS = ['setTargetTemperature', 'setHeatingLevel', 'setOperatingMode', 'setTowelDryerOperatingMode'];
const MODE_STATE = 'core:OperatingModeState';
const LEVEL_STATE = 'io:TargetHeatingLevelState';
const TARGET_STATE = 'core:TargetTemperatureState';

const MODE_LABELS = {
  basic: 'Manuel',
  internal: 'Prog.',
  auto: 'Auto',
  external: 'Externe',
  standby: 'Arrêt',
  off: 'Arrêt',
};
const LEVEL_LABELS = {
  comfort: 'Confort',
  'comfort-1': 'Confort −1',
  'comfort-2': 'Confort −2',
  eco: 'Éco',
  frostprotection: 'Hors-gel',
  boost: 'Boost',
  off: 'Arrêt',
};
const CHIP_CLASS = { eco: 'eco', frostprotection: 'frost', off: 'off', standby: 'off' };
const DEFAULT_MODES = ['basic', 'internal', 'standby'];
const DEFAULT_LEVELS = ['comfort', 'eco', 'frostprotection', 'off'];

const $ = (id) => document.getElementById(id);
const store = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* stockage indisponible */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* stockage indisponible */ }
  },
};

let devices = [];
let lastLoad = 0;
let loading = false;
const pendingTargets = new Map();
const followUps = [];

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function formatTemp(value) {
  if (typeof value !== 'number') return '–';
  return value.toLocaleString('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 2000);
}

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

class UnauthorizedError extends Error {}

async function api(path, body) {
  const res = await fetch(API_BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${store.get(TOKEN_KEY) ?? ''}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new UnauthorizedError(data.error ?? 'Code d’accès invalide');
  if (!res.ok) throw new Error(data.error ?? `Erreur ${res.status}`);
  return data;
}

function showLogin(message) {
  store.remove(TOKEN_KEY);
  $('login').hidden = false;
  $('rooms').hidden = true;
  setStatus(message ?? 'Code d’accès requis', Boolean(message));
  $('token').focus();
}

async function load() {
  if (loading || !store.get(TOKEN_KEY)) return;
  loading = true;
  $('refresh').classList.add('spin');
  try {
    const data = await api('/api/devices');
    devices = data.devices;
    lastLoad = Date.now();
    store.set(CACHE_KEY, JSON.stringify(devices));
    const time = new Date(data.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    setStatus(`À jour à ${time}${data.mock ? ' · simulation' : ''}`);
    render();
  } catch (e) {
    if (e instanceof UnauthorizedError) showLogin(e.message);
    else setStatus(navigator.onLine ? e.message : 'Hors ligne · dernier état connu', true);
  } finally {
    loading = false;
    $('refresh').classList.remove('spin');
  }
}

function isHeater(d) {
  return d.uiClass === 'HeatingSystem' || d.commands.some((c) => HEATER_COMMANDS.includes(c));
}

function rooms() {
  const groups = new Map();
  for (const d of devices) {
    const base = d.url.split('#')[0];
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(d);
  }
  const result = [];
  for (const related of groups.values()) {
    const sensor = related.find((d) => d.uiClass === 'TemperatureSensor');
    for (const heater of related.filter(isHeater)) result.push({ heater, sensor, related, name: heater.room ?? heater.label });
  }
  result.sort((a, b) => a.name.localeCompare(b.name, 'fr') || a.heater.url.localeCompare(b.heater.url));
  // Plusieurs radiateurs sans pièce et de même nom : on les numérote.
  const counts = new Map();
  for (const r of result) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
  const seen = new Map();
  for (const r of result) {
    if (counts.get(r.name) < 2) continue;
    const n = (seen.get(r.name) ?? 0) + 1;
    seen.set(r.name, n);
    r.name = `${r.name} ${n}`;
  }
  return result;
}

function options(device, stateName, labels, defaults) {
  const declared = device.values[stateName];
  const values = declared?.length ? declared : defaults;
  const current = device.states[stateName];
  const list = values.includes(current) || current === undefined ? values : [...values, current];
  // Un seul bouton par libellé (ex. off et standby donnent tous deux « Arrêt »).
  const seen = new Set();
  return list.filter((v) => {
    const label = labels[v] ?? v;
    if (seen.has(label) && v !== current) return false;
    seen.add(label);
    return true;
  });
}

function chips(device, command, stateName, labels, defaults) {
  const current = device.states[stateName];
  return h('div', { class: 'chips', role: 'group' },
    options(device, stateName, labels, defaults).map((value) => h('button', {
      type: 'button',
      class: `chip ${CHIP_CLASS[value] ?? ''}`,
      'aria-pressed': String(value === current),
      disabled: !device.available,
      onclick: () => value !== current && send(device, command, [value], stateName),
    }, labels[value] ?? value)),
  );
}

function targetOf(heater) {
  return pendingTargets.get(heater.url)?.value ?? heater.states[TARGET_STATE];
}

function changeTarget(heater, delta) {
  const min = heater.states['core:MinimumHeatingTargetTemperatureState'] ?? 7;
  const max = heater.states['core:MaximumHeatingTargetTemperatureState'] ?? 28;
  const base = targetOf(heater) ?? 19;
  const value = Math.min(max, Math.max(min, Math.round((base + delta) / STEP) * STEP));
  const pending = pendingTargets.get(heater.url);
  clearTimeout(pending?.timer);
  const timer = setTimeout(() => {
    pendingTargets.delete(heater.url);
    if (value !== heater.states[TARGET_STATE]) send(heater, 'setTargetTemperature', [value], TARGET_STATE);
    else render();
  }, TARGET_DEBOUNCE_MS);
  pendingTargets.set(heater.url, { value, timer });
  render();
}

function summary(heater) {
  if (!heater.available) return 'Injoignable';
  const parts = [];
  const mode = heater.states[MODE_STATE];
  const level = heater.states[LEVEL_STATE];
  if (mode !== undefined) parts.push(MODE_LABELS[mode] ?? mode);
  if (level !== undefined && !(mode === 'standby' && level === 'off')) parts.push(LEVEL_LABELS[level] ?? level);
  return parts.join(' · ');
}

function roomCard({ heater, sensor, related, name }) {
  const current = sensor?.states['core:TemperatureState'] ?? heater.states['core:TemperatureState'];
  const hasTarget = heater.commands.includes('setTargetTemperature');
  const target = targetOf(heater);

  return h('article', { class: `room${heater.available ? '' : ' unavailable'}` },
    h('div', { class: 'room-head' },
      h('div', {},
        h('h2', { class: 'room-name' }, name),
        h('p', { class: 'room-sub' }, summary(heater))),
      h('button', { class: 'more', type: 'button', 'aria-label': `Détails ${name}`, onclick: () => showDetails(name, related) }, '⋯')),
    (current !== undefined || hasTarget) && h('div', { class: 'temps' },
      h('div', { class: 'current' }, formatTemp(current), h('small', {}, ' °C')),
      hasTarget && h('div', { class: 'stepper' },
        h('button', { type: 'button', 'aria-label': 'Baisser la consigne', disabled: !heater.available, onclick: () => changeTarget(heater, -STEP) }, '−'),
        h('div', { class: `target${pendingTargets.has(heater.url) ? ' pending' : ''}` },
          h('strong', {}, `${formatTemp(target)}°`),
          h('span', {}, 'consigne')),
        h('button', { type: 'button', 'aria-label': 'Monter la consigne', disabled: !heater.available, onclick: () => changeTarget(heater, STEP) }, '+'))),
    heater.commands.includes('setOperatingMode') && h('div', {},
      h('p', { class: 'group-label' }, 'Mode'),
      chips(heater, 'setOperatingMode', MODE_STATE, MODE_LABELS, DEFAULT_MODES)),
    heater.commands.includes('setHeatingLevel') && h('div', {},
      h('p', { class: 'group-label' }, 'Allure'),
      chips(heater, 'setHeatingLevel', LEVEL_STATE, LEVEL_LABELS, DEFAULT_LEVELS)),
  );
}

function render() {
  const list = rooms();
  $('rooms').replaceChildren(
    ...(list.length ? list.map(roomCard) : [h('p', { class: 'empty' }, devices.length ? 'Aucun radiateur trouvé.' : 'Chargement…')]),
  );
}

async function send(device, command, parameters, stateName) {
  const previous = device.states[stateName];
  device.states[stateName] = parameters[0];
  render();
  try {
    await api('/api/exec', { actions: [{ url: device.url, command, parameters }] });
    toast(`${device.room ?? device.label} : envoyé`);
    scheduleFollowUps();
  } catch (e) {
    device.states[stateName] = previous;
    render();
    if (e instanceof UnauthorizedError) showLogin(e.message);
    else toast(e.message, true);
  }
}

// Le radiateur met quelques secondes à confirmer : on relit l'état ensuite.
function scheduleFollowUps() {
  followUps.splice(0).forEach(clearTimeout);
  followUps.push(setTimeout(load, 5000), setTimeout(load, 20000));
}

function showDetails(name, related) {
  $('details-title').textContent = name;
  $('details-body').replaceChildren(...related.map((d) => h('section', {},
    h('h3', {}, `${d.label} · ${d.widget ?? d.uiClass ?? ''}`),
    h('p', { class: 'mono' }, d.url),
    h('dl', { class: 'kv' }, Object.entries(d.states).sort().flatMap(([k, v]) => [
      h('dt', {}, k),
      h('dd', {}, typeof v === 'object' ? JSON.stringify(v) : String(v)),
    ])),
    d.commands.length > 0 && h('p', { class: 'mono' }, `Commandes : ${d.commands.join(', ')}`),
  )));
  $('details').showModal();
}

$('refresh').addEventListener('click', async () => {
  if (!store.get(TOKEN_KEY)) return;
  try {
    await api('/api/refresh', {});
  } catch {
    // l'état en cache reste lisible même si le rafraîchissement échoue
  }
  await load();
  setTimeout(load, 4000);
});

$('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  store.set(TOKEN_KEY, $('token').value.trim());
  $('token').value = '';
  $('login').hidden = true;
  $('rooms').hidden = false;
  setStatus('Connexion…');
  load();
});

$('details').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastLoad > 30_000) load();
});

try {
  devices = JSON.parse(store.get(CACHE_KEY) ?? '[]');
} catch {
  devices = [];
}
if (store.get(TOKEN_KEY)) {
  render();
  load();
} else {
  showLogin();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
