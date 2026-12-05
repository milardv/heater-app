import { API_BASE } from './config.js';

const TOKEN_KEY = 'radiateurs.token';
const CACHE_KEY = 'radiateurs.devices';
const HISTORY_KEY = 'radiateurs.history';
const TARGET_DEBOUNCE_MS = 1200;
const OVERRIDE_MS = 45_000;
const POLL_MS = 60_000;
const HISTORY_TTL_MS = 10 * 60_000;
const STEP = 0.5;

const HEATER_COMMANDS = ['setTargetTemperature', 'setHeatingLevel', 'setOperatingMode', 'setTowelDryerOperatingMode'];
const MODE_STATE = 'core:OperatingModeState';
const LEVEL_STATE = 'io:TargetHeatingLevelState';
const TARGET_STATE = 'core:TargetTemperatureState';
const RATE_STATE = 'io:CurrentWorkingRateState';

// Les radiateurs déclarent une longue liste générique : seuls ces modes ont un effet.
const MODES = [
  { value: 'basic', label: 'Manuel' },
  { value: 'internal', label: 'Prog.' },
  { value: 'standby', label: 'Arrêt' },
];
const MODE_LABELS = { basic: 'Manuel', internal: 'Programme', auto: 'Auto', external: 'Externe', standby: 'Arrêt', off: 'Arrêt' };
const LEVELS = [
  { value: 'comfort', label: 'Confort' },
  { value: 'eco', label: 'Éco' },
  { value: 'frostprotection', label: 'Hors-gel' },
];
const LEVEL_LABELS = {
  comfort: 'Confort',
  'comfort-1': 'Confort −1',
  'comfort-2': 'Confort −2',
  eco: 'Éco',
  frostprotection: 'Hors-gel',
  boost: 'Boost',
  off: 'Arrêt',
  secured: 'Sécurité',
};
const LEVEL_TONE = { comfort: 'comfort', 'comfort-1': 'comfort', 'comfort-2': 'comfort', boost: 'comfort', eco: 'eco', frostprotection: 'frost', off: 'off' };
const OFF_MODES = ['standby', 'off'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_SHORT = { monday: 'Lu', tuesday: 'Ma', wednesday: 'Me', thursday: 'Je', friday: 'Ve', saturday: 'Sa', sunday: 'Di' };
const parisDay = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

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
const readJson = (key, fallback) => {
  try { return JSON.parse(store.get(key)) ?? fallback; } catch { return fallback; }
};

let devices = readJson(CACHE_KEY, []);
let history = readJson(HISTORY_KEY, { at: 0, series: {} });
let lastLoad = 0;
let loading = false;
let firstRender = true;
const overrides = new Map(); // url -> { état: { value, at } } : affichage optimiste en attendant le radiateur
const pendingTargets = new Map();
const cards = new Map();
const followUps = [];

/* ---------- DOM ---------- */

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

const SVG_NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== undefined && value !== null) el.setAttribute(key, value);
  el.append(...children.flat().filter(Boolean));
  return el;
}

const ICONS = {
  flame: 'M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.2 1-3.6 2.2-4.7.2 1.6.9 2.7 2 3.2C11 9 11.2 6 12 3Z',
  window: 'M5 4h14v16H5zM12 4v16M5 12h14',
  minus: 'M6 12h12',
  plus: 'M12 6v12M6 12h12',
  sun: 'M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10ZM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  leaf: 'M5 19c0-8 5-13 14-14-1 9-6 14-14 14ZM5 19l7-7',
  snow: 'M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5',
  clock: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18ZM12 7v5l3 2',
  power: 'M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0',
};
function icon(name, size = 14, filled = false) {
  return s('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' },
    s('path', {
      d: ICONS[name],
      fill: filled ? 'currentColor' : 'none',
      stroke: filled ? 'none' : 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
}

function formatTemp(value, digits = 1) {
  if (typeof value !== 'number') return '–';
  return value.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
const formatKwh = (wh) => (wh / 1000).toLocaleString('fr-FR', { maximumFractionDigits: wh < 10_000 ? 1 : 0 });
const tick = () => {
  try { navigator.vibrate?.(8); } catch { /* pas de vibreur */ }
};

/* ---------- Toast ---------- */

function toast(message, { error = false, action } = {}) {
  const el = $('toast');
  const button = $('toast-action');
  $('toast-text').textContent = message;
  el.classList.toggle('error', error);
  button.hidden = !action;
  button.textContent = action?.label ?? '';
  button.onclick = action ? () => { hideToast(); action.run(); } : null;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(hideToast, action || error ? 6000 : 2200);
}
function hideToast() {
  $('toast').classList.remove('show');
}

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

/* ---------- API ---------- */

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
  $('house').hidden = true;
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
    settleOverrides();
    const time = new Date(data.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    if (data.stale) setStatus(`État de ${time} · Cozytouch limite les appels`, true);
    else setStatus(`À jour · ${time}${data.mock ? ' · simulation' : ''}`);
    render();
    if (Date.now() - history.at > HISTORY_TTL_MS) loadHistory();
  } catch (e) {
    if (e instanceof UnauthorizedError) showLogin(e.message);
    else setStatus(navigator.onLine ? e.message : 'Hors ligne · dernier état connu', true);
  } finally {
    loading = false;
    $('refresh').classList.remove('spin');
  }
}

async function loadHistory() {
  try {
    const data = await api('/api/history?days=1');
    history = { at: Date.now(), series: data.series };
    store.set(HISTORY_KEY, JSON.stringify(history));
    render();
  } catch {
    // les graphiques restent sur la dernière version connue
  }
}

/* ---------- Données ---------- */

function stateOf(device, name) {
  const o = overrides.get(device.url)?.[name];
  return o ? o.value : device.states[name];
}

// Retire l'affichage optimiste quand le radiateur a confirmé (ou après un délai).
function settleOverrides() {
  for (const [url, states] of overrides) {
    const device = devices.find((d) => d.url === url);
    for (const [name, o] of Object.entries(states)) {
      if (!device || device.states[name] === o.value || Date.now() - o.at > OVERRIDE_MS) delete states[name];
    }
    if (Object.keys(states).length === 0) overrides.delete(url);
  }
}

function setOverride(url, values) {
  const current = overrides.get(url) ?? {};
  for (const [name, value] of Object.entries(values)) current[name] = { value, at: Date.now() };
  overrides.set(url, current);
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
    const contact = related.find((d) => d.states['core:ContactState'] !== undefined);
    const meter = related.find((d) => d.states['core:ElectricEnergyConsumptionState'] !== undefined);
    for (const heater of related.filter(isHeater)) {
      result.push({ heater, sensor, contact, meter, related, name: heater.room ?? heater.label });
    }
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

const currentTemp = (r) => r.sensor?.states['core:TemperatureState'] ?? r.heater.states['core:TemperatureState'];
const targetOf = (heater) => pendingTargets.get(heater.url)?.value ?? stateOf(heater, TARGET_STATE);
const isOff = (heater) => OFF_MODES.includes(stateOf(heater, MODE_STATE)) || (!heater.commands.includes('setOperatingMode') && stateOf(heater, LEVEL_STATE) === 'off');
const windowOpen = (r) => r.contact?.states['core:ContactState'] === 'open';
const heating = (heater) => !isOff(heater) && (heater.states[RATE_STATE] ?? 0) > 0;
const isSyncing = (heater) => overrides.has(heater.url) || pendingTargets.has(heater.url);

function levelOptions(heater) {
  const list = heater.commands.includes('setOperatingMode') ? LEVELS : [...LEVELS, { value: 'off', label: 'Arrêt' }];
  const current = stateOf(heater, LEVEL_STATE);
  if (current && !list.some((o) => o.value === current) && current !== 'off') {
    return [...list, { value: current, label: LEVEL_LABELS[current] ?? current }];
  }
  return list;
}

function modeOptions(heater) {
  const current = stateOf(heater, MODE_STATE);
  if (current && !MODES.some((o) => o.value === current) && !OFF_MODES.includes(current)) {
    return [...MODES, { value: current, label: MODE_LABELS[current] ?? current }];
  }
  return MODES;
}

// Périodes de confort du jour, d'après le programme interne du radiateur.
function programFor(heater, day) {
  const program = heater.states['core:TimeProgramState'];
  if (!Array.isArray(program)) return null;
  const entry = program.find((p) => p[day]);
  if (!entry) return null;
  return entry[day].filter((p) => p.start !== p.end).map((p) => ({ start: p.start, end: p.end }));
}
const minutes = (hhmm) => {
  const [hh, mm] = hhmm.split(':').map(Number);
  return hh * 60 + mm;
};

function programSummary(heater) {
  const now = new Date();
  const periods = programFor(heater, WEEKDAYS[now.getDay()]);
  if (!periods) return null;
  const m = now.getHours() * 60 + now.getMinutes();
  const active = periods.find((p) => minutes(p.start) <= m && m < minutes(p.end));
  if (active) return `confort jusqu’à ${active.end === '24:00' ? 'minuit' : active.end}`;
  const next = periods.filter((p) => minutes(p.start) > m).sort((a, b) => minutes(a.start) - minutes(b.start))[0];
  return next ? `confort à ${next.start}` : 'éco jusqu’à demain';
}

function subtitle(r) {
  const { heater } = r;
  if (!heater.available) return 'Injoignable';
  if (isOff(heater)) return 'Éteint';
  const mode = stateOf(heater, MODE_STATE);
  const level = stateOf(heater, LEVEL_STATE);
  if (mode === 'internal') return ['Programme', LEVEL_LABELS[level], programSummary(heater)].filter(Boolean).join(' · ');
  const parts = [];
  if (mode !== undefined) parts.push(MODE_LABELS[mode] ?? mode);
  if (level !== undefined) parts.push(LEVEL_LABELS[level] ?? level);
  return parts.join(' · ');
}

function trend(r) {
  const points = history.series[r.heater.url]?.points;
  const now = currentTemp(r);
  if (!points?.length || typeof now !== 'number') return null;
  const hourAgo = Date.now() - 3600_000;
  const past = points.filter(([ts, t]) => ts <= hourAgo && t !== null).at(-1);
  if (!past || Date.now() - past[0] > 2 * 3600_000) return null;
  const delta = now - past[1];
  if (Math.abs(delta) < 0.2) return 'stable';
  return `${delta > 0 ? '↗ +' : '↘ −'}${formatTemp(Math.abs(delta))}° en 1 h`;
}

const todayKey = () => parisDay.format(Date.now());
function energyToday(url) {
  return history.series[url]?.energy?.find(([day]) => day === todayKey())?.[1] ?? null;
}

/* ---------- Commandes ---------- */

async function send(actions, optimistic, message, { undo } = {}) {
  for (const [url, values] of Object.entries(optimistic)) setOverride(url, values);
  render();
  try {
    await api('/api/exec', { actions });
    toast(message, undo ? { action: { label: 'Annuler', run: undo } } : {});
    scheduleFollowUps();
  } catch (e) {
    for (const url of Object.keys(optimistic)) overrides.delete(url);
    render();
    if (e instanceof UnauthorizedError) showLogin(e.message);
    else toast(e.message, { error: true });
  }
}

function heaterActions(heater, { mode, level }) {
  const actions = [];
  const values = {};
  const hasMode = heater.commands.includes('setOperatingMode');
  if (mode && hasMode) {
    actions.push({ url: heater.url, command: 'setOperatingMode', parameters: [mode] });
    values[MODE_STATE] = mode;
  }
  if (level && heater.commands.includes('setHeatingLevel')) {
    // Un radiateur éteint repasse en manuel pour appliquer l'allure.
    if (!mode && hasMode && OFF_MODES.includes(stateOf(heater, MODE_STATE))) {
      actions.push({ url: heater.url, command: 'setOperatingMode', parameters: ['basic'] });
      values[MODE_STATE] = 'basic';
    }
    actions.push({ url: heater.url, command: 'setHeatingLevel', parameters: [level] });
    values[LEVEL_STATE] = level;
  }
  return { actions, values };
}

function selectMode(r, mode) {
  if (mode === stateOf(r.heater, MODE_STATE)) return;
  tick();
  const { actions, values } = heaterActions(r.heater, { mode });
  send(actions, { [r.heater.url]: values }, `${r.name} : ${MODE_LABELS[mode] ?? mode}`);
}

function selectLevel(r, level) {
  if (level === stateOf(r.heater, LEVEL_STATE) && !isOff(r.heater)) return;
  tick();
  const { actions, values } = heaterActions(r.heater, { level });
  send(actions, { [r.heater.url]: values }, `${r.name} : ${LEVEL_LABELS[level] ?? level}`);
}

function changeTarget(url, delta) {
  const r = rooms().find((x) => x.heater.url === url);
  if (!r || !r.heater.available) return;
  const { heater } = r;
  const min = heater.states['core:MinimumHeatingTargetTemperatureState'] ?? 7;
  const max = heater.states['core:MaximumHeatingTargetTemperatureState'] ?? 28;
  const base = targetOf(heater) ?? 19;
  const value = Math.min(max, Math.max(min, Math.round((base + delta) / STEP) * STEP));
  if (value === base) return;
  tick();
  clearTimeout(pendingTargets.get(url)?.timer);
  const timer = setTimeout(() => {
    pendingTargets.delete(url);
    if (value !== stateOf(heater, TARGET_STATE)) {
      send([{ url, command: 'setTargetTemperature', parameters: [value] }], { [url]: { [TARGET_STATE]: value } },
        `${r.name} : consigne ${formatTemp(value)}°`);
    } else {
      render();
    }
  }, TARGET_DEBOUNCE_MS);
  pendingTargets.set(url, { value, timer });
  render();
}

const HOUSE_ACTIONS = [
  { tone: 'comfort', icon: 'sun', title: 'Confort', hint: 'Tout le monde est là', apply: { level: 'comfort' } },
  { tone: 'eco', icon: 'leaf', title: 'Éco', hint: 'Nuit ou courte absence', apply: { level: 'eco' } },
  { tone: 'frost', icon: 'snow', title: 'Hors-gel', hint: 'Absence de plusieurs jours', apply: { level: 'frostprotection' } },
  { tone: 'prog', icon: 'clock', title: 'Programme', hint: 'Suivre les horaires', apply: { mode: 'internal' } },
  { tone: 'off', icon: 'power', title: 'Tout éteindre', hint: 'Arrêt de chaque radiateur', apply: { mode: 'standby' }, wide: true },
];

function houseAction(action) {
  const list = rooms().filter((r) => r.heater.available);
  const previous = list.map((r) => ({ r, mode: stateOf(r.heater, MODE_STATE), level: stateOf(r.heater, LEVEL_STATE) }));
  const actions = [];
  const optimistic = {};
  for (const { heater } of list) {
    const hasMode = heater.commands.includes('setOperatingMode');
    // Fil pilote sans mode : l'arrêt passe par l'allure.
    const apply = action.apply.mode === 'standby' && !hasMode ? { level: 'off' } : action.apply;
    const { actions: a, values } = heaterActions(heater, apply);
    actions.push(...a);
    optimistic[heater.url] = values;
  }
  if (!actions.length) return;
  tick();
  closeSheet();
  const undo = () => {
    const back = [];
    const backValues = {};
    for (const { r, mode, level } of previous) {
      const { heater } = r;
      const values = {};
      if (level && !OFF_MODES.includes(mode) && heater.commands.includes('setHeatingLevel')) {
        back.push({ url: heater.url, command: 'setHeatingLevel', parameters: [level] });
        values[LEVEL_STATE] = level;
      }
      if (mode && heater.commands.includes('setOperatingMode')) {
        back.push({ url: heater.url, command: 'setOperatingMode', parameters: [mode] });
        values[MODE_STATE] = mode;
      }
      backValues[heater.url] = values;
    }
    if (back.length) send(back, backValues, 'Réglages précédents rétablis');
  };
  send(actions, optimistic, `Toute la maison : ${action.title}`, { undo });
}

// Le radiateur met quelques secondes à confirmer : on relit l'état ensuite.
function scheduleFollowUps() {
  followUps.splice(0).forEach(clearTimeout);
  followUps.push(setTimeout(load, 5000), setTimeout(load, 20000));
}

/* ---------- Composants ---------- */

function segmented(label, onSelect) {
  const thumb = h('span', { class: 'seg-thumb', 'aria-hidden': 'true' });
  const bar = h('div', { class: 'seg', role: 'group', 'aria-label': label }, thumb);
  const title = h('p', { class: 'group-label' }, label);
  const el = h('div', { class: 'seg-group' }, title, bar);
  let key = '';
  let buttons = [];
  return {
    el,
    title,
    set(options, current, { tone = '', disabled = false } = {}) {
      const nextKey = options.map((o) => `${o.value}:${o.label}`).join('|');
      if (nextKey !== key) {
        key = nextKey;
        buttons = options.map((o) => h('button', { type: 'button', onclick: () => onSelect(o.value) }, o.label));
        bar.replaceChildren(thumb, ...buttons);
      }
      const index = options.findIndex((o) => o.value === current);
      bar.style.setProperty('--n', options.length);
      bar.style.setProperty('--i', Math.max(0, index));
      thumb.classList.toggle('none', index < 0);
      bar.dataset.tone = tone;
      buttons.forEach((b, i) => {
        b.setAttribute('aria-pressed', String(i === index));
        b.disabled = disabled;
      });
    },
  };
}

// Appui long : la consigne défile tant qu'on garde le doigt sur le bouton.
function holdButton(button, run) {
  let delay;
  let repeat;
  const stop = () => {
    clearTimeout(delay);
    clearInterval(repeat);
  };
  button.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || button.disabled) return;
    stop();
    run();
    delay = setTimeout(() => { repeat = setInterval(run, 110); }, 420);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(type, stop);
  button.addEventListener('click', (e) => {
    if (e.detail === 0) run(); // clavier
  });
  button.addEventListener('contextmenu', (e) => e.preventDefault());
}

function sparkline(points, target) {
  const valid = points.filter(([, t]) => t !== null);
  if (valid.length < 2) return null;
  const W = 300;
  const H = 44;
  const t0 = valid[0][0];
  const t1 = valid.at(-1)[0];
  const values = [...valid.map(([, t]) => t), ...points.map(([, , c]) => c).filter((c) => c !== null)];
  if (typeof target === 'number') values.push(target);
  const lo = Math.min(...values) - 0.3;
  const hi = Math.max(...values) + 0.3;
  const x = (ts) => ((ts - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v) => H - 3 - ((v - lo) / (hi - lo)) * (H - 6);
  const line = valid.map(([ts, t], i) => `${i ? 'L' : 'M'}${x(ts).toFixed(1)},${y(t).toFixed(1)}`).join('');
  let steps = '';
  let last = null;
  for (const [ts, , c] of points) {
    if (c === null || ts < t0) continue;
    steps += last === null ? `M${x(ts).toFixed(1)},${y(c).toFixed(1)}` : `H${x(ts).toFixed(1)}V${y(c).toFixed(1)}`;
    last = c;
  }
  if (last !== null) steps += `H${W}`;
  const area = `${line}L${x(t1).toFixed(1)},${H}L0,${H}Z`;
  const id = `g${Math.random().toString(36).slice(2, 8)}`;
  return s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    s('defs', {}, s('linearGradient', { id, x1: 0, x2: 0, y1: 0, y2: 1 },
      s('stop', { offset: '0', 'stop-color': 'var(--series-temp)', 'stop-opacity': '0.18' }),
      s('stop', { offset: '1', 'stop-color': 'var(--series-temp)', 'stop-opacity': '0' }))),
    s('path', { d: area, fill: `url(#${id})` }),
    steps && s('path', { d: steps, fill: 'none', stroke: 'var(--series-target)', 'stroke-width': 1.5, 'stroke-dasharray': '3 4', 'vector-effect': 'non-scaling-stroke', opacity: 0.8 }),
    s('path', { d: line, fill: 'none', stroke: 'var(--series-temp)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' }));
}

function createCard(url) {
  const ref = { r: null };
  const name = h('span', { class: 'room-name' });
  const sub = h('span', { class: 'room-sub' });
  const badges = h('div', { class: 'badges' });
  const value = h('span', { class: 'value' });
  const trendEl = h('span', { class: 'trend' });
  const minus = h('button', { type: 'button', class: 'step', 'aria-label': 'Baisser la consigne' }, icon('minus', 20));
  const plus = h('button', { type: 'button', class: 'step', 'aria-label': 'Monter la consigne' }, icon('plus', 20));
  const targetValue = h('strong', {});
  const targetBox = h('div', { class: 'target' }, targetValue, h('span', {}, 'consigne'));
  const stepper = h('div', { class: 'stepper' }, minus, targetBox, plus);
  const spark = h('button', { type: 'button', class: 'spark', 'aria-label': 'Historique de la pièce', onclick: () => openRoom(url) });
  const modeSeg = segmented('Mode', (v) => selectMode(ref.r, v));
  const levelSeg = segmented('Allure', (v) => selectLevel(ref.r, v));
  holdButton(minus, () => changeTarget(url, -STEP));
  holdButton(plus, () => changeTarget(url, STEP));

  const el = h('article', { class: 'room' },
    h('div', { class: 'room-head' },
      h('button', { type: 'button', class: 'room-title', onclick: () => openRoom(url) }, name, sub),
      badges),
    h('div', { class: 'temps' },
      h('div', {}, h('div', { class: 'current' }, value, h('span', { class: 'unit' }, '°C')), trendEl),
      stepper),
    spark,
    modeSeg.el,
    levelSeg.el);

  return {
    el,
    update(r) {
      ref.r = r;
      const { heater } = r;
      const off = isOff(heater);
      el.classList.toggle('unavailable', !heater.available);
      el.classList.toggle('off', off);
      name.textContent = r.name;
      sub.textContent = subtitle(r);

      const badgeList = [];
      if (windowOpen(r)) badgeList.push(h('span', { class: 'badge warn' }, icon('window', 12), 'Fenêtre ouverte'));
      if (isSyncing(heater)) badgeList.push(h('span', { class: 'badge sync' }, 'Envoi'));
      else if (heating(heater)) badgeList.push(h('span', { class: 'badge heat' }, icon('flame', 12, true), 'Chauffe'));
      badges.replaceChildren(...badgeList);

      value.textContent = formatTemp(currentTemp(r));
      const t = trend(r);
      trendEl.textContent = t ?? '';
      trendEl.hidden = !t;

      const hasTarget = heater.commands.includes('setTargetTemperature');
      stepper.hidden = !hasTarget || off;
      targetValue.textContent = `${formatTemp(targetOf(heater))}°`;
      targetBox.classList.toggle('pending', pendingTargets.has(url));
      minus.disabled = plus.disabled = !heater.available;

      const points = history.series[url]?.points ?? [];
      const chart = sparkline(points, off ? null : targetOf(heater));
      spark.replaceChildren(...(chart ? [chart] : []));
      spark.hidden = !chart;

      modeSeg.el.hidden = !heater.commands.includes('setOperatingMode');
      const mode = stateOf(heater, MODE_STATE);
      modeSeg.set(modeOptions(heater), OFF_MODES.includes(mode) ? 'standby' : mode, {
        tone: off ? 'off' : '',
        disabled: !heater.available,
      });
      const level = stateOf(heater, LEVEL_STATE);
      levelSeg.el.hidden = !heater.commands.includes('setHeatingLevel') || (off && heater.commands.includes('setOperatingMode'));
      levelSeg.set(levelOptions(heater), level, { tone: LEVEL_TONE[level] ?? '', disabled: !heater.available });
    },
  };
}

function renderHouse(list) {
  const house = $('house');
  if (!list.length) {
    house.hidden = true;
    return;
  }
  const temps = list.map(currentTemp).filter((t) => typeof t === 'number');
  const avg = temps.length ? temps.reduce((a, b) => a + b, 0) / temps.length : null;
  const heatingCount = list.filter((r) => heating(r.heater)).length;
  const energies = list.map((r) => energyToday(r.heater.url)).filter((e) => e !== null);
  const stats = [
    h('div', { class: 'stat' }, h('strong', {}, `${formatTemp(avg)}°`), h('span', {}, 'moyenne')),
    h('div', { class: 'stat' }, h('strong', {}, `${heatingCount}/${list.length}`), h('span', {}, heatingCount > 1 ? 'chauffent' : 'chauffe')),
  ];
  if (energies.length) {
    stats.push(h('div', { class: 'stat' },
      h('strong', {}, `${formatKwh(energies.reduce((a, b) => a + b, 0))} kWh`), h('span', {}, 'aujourd’hui')));
  }
  house.replaceChildren(
    h('div', { class: 'house-stats' }, stats),
    h('button', { type: 'button', class: 'pill-btn', onclick: openHouse }, 'Toute la maison'));
  house.hidden = false;
}

function render() {
  const list = rooms();
  const container = $('rooms');
  if (!list.length) {
    container.replaceChildren(...(devices.length
      ? [h('p', { class: 'empty' }, 'Aucun radiateur trouvé.')]
      : [0, 1, 2].map(() => h('div', { class: 'skeleton', 'aria-hidden': 'true' }))));
    renderHouse([]);
    return;
  }
  const delays = [0, 45, 80, 105, 125, 140];
  const nodes = list.map((r, i) => {
    let card = cards.get(r.heater.url);
    if (!card) {
      card = createCard(r.heater.url);
      cards.set(r.heater.url, card);
      if (firstRender) {
        const el = card.el;
        el.classList.add('enter');
        el.style.setProperty('--delay', `${delays[Math.min(i, delays.length - 1)]}ms`);
        el.addEventListener('animationend', () => el.classList.remove('enter'), { once: true });
      }
    }
    card.update(r);
    return card.el;
  });
  // Ne déplace les cartes que si l'ordre change, pour garder les transitions en cours.
  const same = nodes.length === container.children.length && nodes.every((n, i) => container.children[i] === n);
  if (!same) container.replaceChildren(...nodes);
  firstRender = false;
  renderHouse(list);
}

/* ---------- Feuille du bas ---------- */

const sheet = $('sheet');

function openSheet(title, sub, build) {
  $('sheet-title').textContent = title;
  $('sheet-sub').textContent = sub ?? '';
  $('sheet-sub').hidden = !sub;
  const body = $('sheet-body');
  body.replaceChildren();
  sheet.classList.remove('closing');
  if (!sheet.open) sheet.showModal();
  body.scrollTop = 0;
  build(body);
}

function closeSheet() {
  if (!sheet.open || sheet.classList.contains('closing')) return;
  sheet.classList.add('closing');
  const done = () => {
    sheet.classList.remove('closing');
    sheet.querySelector('.sheet').style.transform = '';
    sheet.close();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done();
  else setTimeout(done, 220);
}

$('sheet-close').addEventListener('click', closeSheet);
sheet.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeSheet();
});
sheet.addEventListener('click', (e) => {
  if (e.target === sheet) closeSheet();
});

// Glisser la poignée vers le bas pour fermer (un geste rapide suffit).
(() => {
  const handle = $('sheet-handle');
  const panel = sheet.querySelector('.sheet');
  let startY = null;
  let startTime = 0;
  let dy = 0;
  handle.addEventListener('pointerdown', (e) => {
    if (startY !== null || e.target.closest('button')) return;
    startY = e.clientY;
    startTime = performance.now();
    dy = 0;
    handle.setPointerCapture(e.pointerId);
    panel.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (startY === null) return;
    const raw = e.clientY - startY;
    dy = raw > 0 ? raw : -Math.sqrt(-raw) * 2; // résistance vers le haut
    panel.style.transform = `translateY(${dy}px)`;
  });
  const end = () => {
    if (startY === null) return;
    const velocity = Math.abs(dy) / Math.max(1, performance.now() - startTime);
    startY = null;
    panel.classList.remove('dragging');
    panel.style.transform = '';
    if (dy > 120 || (dy > 20 && velocity > 0.11)) closeSheet();
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
})();

function openHouse() {
  tick();
  openSheet('Toute la maison', 'Appliqué à chaque radiateur', (body) => {
    body.append(h('div', { class: 'actions' }, HOUSE_ACTIONS.map((a) => h('button', {
      type: 'button',
      class: `action ${a.tone}${a.wide ? ' wide' : ''}`,
      onclick: () => houseAction(a),
    }, h('span', { class: 'dot' }, icon(a.icon, 16)), h('strong', {}, a.title), h('span', {}, a.hint)))));
  });
}

/* ---------- Graphiques ---------- */

function niceTicks(lo, hi, count = 4) {
  const step = [0.5, 1, 2, 5].find((v) => (hi - lo) / v <= count) ?? 5;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) ticks.push(Math.round(v * 10) / 10);
  return ticks;
}

function lineChart(container, points, { days }) {
  const valid = points.filter(([, t, c]) => t !== null || c !== null);
  if (valid.length < 2) {
    container.replaceChildren(h('p', { class: 'chart-empty' }, 'Historique en cours de constitution : un relevé toutes les 15 minutes.'));
    return;
  }
  const W = Math.max(260, container.clientWidth || 340);
  const H = 190;
  const pad = { l: 30, r: 34, t: 10, b: 24 };
  const t1 = Date.now();
  const t0 = t1 - days * 24 * 3600_000;
  const values = valid.flatMap(([, t, c]) => [t, c]).filter((v) => v !== null);
  const lo = Math.floor(Math.min(...values) - 0.5);
  const hi = Math.ceil(Math.max(...values) + 0.5);
  const x = (ts) => pad.l + ((ts - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);

  const grid = niceTicks(lo, hi).map((v) => s('g', {},
    s('line', { class: 'gridline', x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }),
    s('text', { class: 'axis', x: pad.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, `${formatTemp(v, v % 1 ? 1 : 0)}°`)));

  const xLabels = [];
  if (days <= 1) {
    const start = new Date(t0);
    start.setMinutes(0, 0, 0);
    for (let ts = start.getTime(); ts <= t1; ts += 3600_000) {
      const hour = new Date(ts).getHours();
      if (ts >= t0 && hour % 6 === 0) {
        xLabels.push(s('text', { class: 'axis', x: x(ts), y: H - 6, 'text-anchor': 'middle' }, `${String(hour).padStart(2, '0')}h`));
      }
    }
  } else {
    const start = new Date(t0);
    start.setHours(24, 0, 0, 0);
    for (let ts = start.getTime(); ts <= t1; ts += 24 * 3600_000) {
      const label = new Date(ts + 12 * 3600_000).toLocaleDateString('fr-FR', { weekday: 'short' });
      const mid = Math.min(ts + 12 * 3600_000, t1);
      xLabels.push(s('line', { class: 'gridline', x1: x(ts), x2: x(ts), y1: pad.t, y2: H - pad.b }));
      if (mid - ts > 4 * 3600_000) xLabels.push(s('text', { class: 'axis', x: x(mid), y: H - 6, 'text-anchor': 'middle' }, label));
    }
  }

  // Ligne coupée quand il manque des relevés.
  const gap = (days <= 1 ? 15 * 60_000 : 3600_000) * 2.5;
  const path = (index, step) => {
    let d = '';
    let prev = null;
    for (const p of points) {
      const v = p[index];
      if (v === null || p[0] < t0) continue;
      const broken = prev && p[0] - prev[0] > gap;
      if (!prev || broken) d += `M${x(p[0]).toFixed(1)},${y(v).toFixed(1)}`;
      else d += step ? `H${x(p[0]).toFixed(1)}V${y(v).toFixed(1)}` : `L${x(p[0]).toFixed(1)},${y(v).toFixed(1)}`;
      prev = p;
    }
    return d;
  };
  const lastTemp = valid.filter(([, t]) => t !== null).at(-1);

  const cross = s('line', { class: 'crosshair', y1: pad.t, y2: H - pad.b, visibility: 'hidden' });
  const dot = s('circle', { r: 4, fill: 'var(--series-temp)', stroke: 'var(--card)', 'stroke-width': 2, visibility: 'hidden' });
  const hit = s('rect', { x: pad.l, y: 0, width: W - pad.l - pad.r, height: H, fill: 'transparent' });
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': 'Température et consigne' },
    grid, xLabels,
    s('path', { d: path(2, true), fill: 'none', stroke: 'var(--series-target)', 'stroke-width': 2, 'stroke-dasharray': '4 4' }),
    s('path', { d: path(1, false), fill: 'none', stroke: 'var(--series-temp)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
    lastTemp && s('text', { class: 'axis', x: x(lastTemp[0]) + 6, y: y(lastTemp[1]) + 4 }, `${formatTemp(lastTemp[1])}°`),
    cross, dot, hit);
  const tip = h('div', { class: 'tip', hidden: true });

  const show = (clientX) => {
    const box = svg.getBoundingClientRect();
    const px = ((clientX - box.left) / box.width) * W;
    let best = valid[0];
    for (const p of valid) if (Math.abs(x(p[0]) - px) < Math.abs(x(best[0]) - px)) best = p;
    const [ts, t, c] = best;
    const cx = x(ts);
    cross.setAttribute('x1', cx);
    cross.setAttribute('x2', cx);
    cross.setAttribute('visibility', 'visible');
    if (t !== null) {
      dot.setAttribute('cx', cx);
      dot.setAttribute('cy', y(t));
      dot.setAttribute('visibility', 'visible');
    } else dot.setAttribute('visibility', 'hidden');
    const when = new Date(ts).toLocaleString('fr-FR', days <= 1 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    tip.replaceChildren(
      h('div', { class: 'muted' }, when),
      h('div', { class: 'row' }, h('strong', {}, `${formatTemp(t)}°`), h('span', { class: 'muted' }, 'mesurée')),
      c !== null && h('div', { class: 'row' }, h('strong', {}, `${formatTemp(c)}°`), h('span', { class: 'muted' }, 'consigne')));
    tip.hidden = false;
    const left = (cx / W) * box.width;
    tip.style.left = `${Math.min(box.width - tip.offsetWidth, Math.max(0, left - tip.offsetWidth / 2))}px`;
    tip.style.top = '-8px';
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  hit.addEventListener('pointermove', (e) => show(e.clientX));
  hit.addEventListener('pointerdown', (e) => show(e.clientX));
  hit.addEventListener('pointerleave', hide);

  const legendLine = (color, dashed) => s('svg', { width: 18, height: 6, 'aria-hidden': 'true' },
    s('line', { x1: 0, x2: 18, y1: 3, y2: 3, stroke: color, 'stroke-width': 2, 'stroke-dasharray': dashed ? '4 3' : null }));
  container.replaceChildren(
    h('div', { class: 'chart' }, svg, tip),
    h('div', { class: 'legend' },
      h('span', {}, legendLine('var(--series-temp)'), 'Température'),
      h('span', {}, legendLine('var(--series-target)', true), 'Consigne')));
}

function barChart(container, energy) {
  const byDay = new Map(energy);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const key = parisDay.format(Date.now() - i * 24 * 3600_000);
    days.push([key, byDay.get(key) ?? null]);
  }
  if (days.every(([, v]) => !v)) {
    const none = days.some(([, v]) => v === 0);
    container.replaceChildren(h('p', { class: 'chart-empty' }, none ? 'Aucune consommation sur 7 jours.' : 'Pas encore de consommation relevée.'));
    return;
  }
  const W = Math.max(260, container.clientWidth || 340);
  const H = 130;
  const pad = { l: 4, r: 4, t: 20, b: 22 };
  const max = Math.max(...days.map(([, v]) => v ?? 0), 1);
  const slot = (W - pad.l - pad.r) / days.length;
  const bw = Math.min(34, slot - 8);
  const base = H - pad.b;
  const tip = h('div', { class: 'tip', hidden: true });
  const bars = [];
  const marks = days.map(([day, wh], i) => {
    const cx = pad.l + slot * i + slot / 2;
    const date = new Date(`${day}T12:00:00`);
    const label = i === days.length - 1 ? 'Auj.' : date.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '');
    const height = wh ? Math.max(3, ((base - pad.t) * wh) / max) : 0;
    const x0 = cx - bw / 2;
    const top = base - height;
    const r = Math.min(4, height);
    const d = height ? `M${x0},${base}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${base}Z` : null;
    const bar = d && s('path', { class: 'bar', d });
    if (bar) bars.push(bar);
    const hit = s('rect', { x: pad.l + slot * i, y: 0, width: slot, height: H, fill: 'transparent', tabindex: 0 });
    const focus = () => {
      bars.forEach((b) => b.classList.toggle('dim', b !== bar));
      tip.replaceChildren(
        h('div', { class: 'muted' }, date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'short' })),
        h('div', {}, h('strong', {}, wh === null ? 'pas de relevé' : `${formatKwh(wh)} kWh`)));
      tip.hidden = false;
      tip.style.left = `${Math.min(W - tip.offsetWidth, Math.max(0, cx - tip.offsetWidth / 2))}px`;
      tip.style.top = '-30px';
    };
    const blur = () => {
      bars.forEach((b) => b.classList.remove('dim'));
      tip.hidden = true;
    };
    hit.addEventListener('pointerenter', focus);
    hit.addEventListener('pointerdown', focus);
    hit.addEventListener('pointerleave', blur);
    hit.addEventListener('focus', focus);
    hit.addEventListener('blur', blur);
    return s('g', {},
      bar,
      i === days.length - 1 && wh !== null && s('text', { class: 'axis', x: cx, y: top - 6, 'text-anchor': 'middle' }, formatKwh(wh)),
      s('text', { class: 'axis', x: cx, y: H - 6, 'text-anchor': 'middle' }, label),
      hit);
  });
  container.replaceChildren(h('div', { class: 'chart' },
    s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': 'Consommation des 7 derniers jours' },
      s('line', { class: 'gridline', x1: 0, x2: W, y1: base, y2: base }), marks),
    tip));
}

function weekProgram(heater) {
  const order = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  if (!programFor(heater, 'monday')) return null;
  const now = new Date();
  const today = WEEKDAYS[now.getDay()];
  const nowPct = ((now.getHours() * 60 + now.getMinutes()) / 1440) * 100;
  return h('div', { class: 'week' },
    order.map((day) => {
      const periods = programFor(heater, day) ?? [];
      const bar = h('div', { class: 'week-bar', title: periods.map((p) => `${p.start}–${p.end}`).join(', ') });
      for (const p of periods) {
        const i = h('i');
        i.style.left = `${(minutes(p.start) / 1440) * 100}%`;
        i.style.width = `${((minutes(p.end) - minutes(p.start)) / 1440) * 100}%`;
        bar.append(i);
      }
      if (day === today) {
        const n = h('span', { class: 'now' });
        n.style.left = `${nowPct}%`;
        bar.append(n);
      }
      return h('div', { class: `week-row${day === today ? ' today' : ''}` }, h('span', {}, DAY_SHORT[day]), bar);
    }),
    h('div', { class: 'week-legend' }, ['0h', '6h', '12h', '18h', '24h'].map((t) => h('span', {}, t))));
}

const historyCache = new Map();
async function historyFor(days) {
  if (days <= 1 && Date.now() - history.at < HISTORY_TTL_MS) return history.series;
  const cached = historyCache.get(days);
  if (cached && Date.now() - cached.at < HISTORY_TTL_MS) return cached.series;
  const data = await api(`/api/history?days=${days}`);
  historyCache.set(days, { at: Date.now(), series: data.series });
  return data.series;
}

const RANGES = [{ value: 1, label: '24 h' }, { value: 7, label: '7 jours' }];

function openRoom(url) {
  const r = rooms().find((x) => x.heater.url === url);
  if (!r) return;
  tick();
  const { heater } = r;
  const model = [heater.states['core:ManufacturerNameState'], heater.states['io:ModelState']].filter(Boolean).join(' ');
  openSheet(r.name, model || null, (body) => {
    let days = 1;
    const chartBox = h('div');
    const drawChart = async () => {
      chartBox.style.opacity = '0.5';
      try {
        const series = await historyFor(days);
        lineChart(chartBox, series[url]?.points ?? [], { days });
      } catch (e) {
        chartBox.replaceChildren(h('p', { class: 'chart-empty' }, e.message));
      }
      chartBox.style.opacity = '';
    };
    const range = segmented('Période', (v) => {
      if (v === days) return;
      days = v;
      tick();
      range.set(RANGES, days);
      drawChart();
    });
    range.set(RANGES, days);
    range.title.hidden = true;

    const energyBox = h('div');
    const kpis = h('div', { class: 'kpis' });
    const drawEnergy = async () => {
      try {
        const series = await historyFor(7);
        const energy = series[url]?.energy ?? [];
        const week = energy.slice(-7).reduce((a, [, wh]) => a + wh, 0);
        const today = energy.find(([d]) => d === todayKey())?.[1];
        kpis.replaceChildren(
          h('div', { class: 'kpi' }, h('strong', {}, today !== undefined ? `${formatKwh(today)} kWh` : '–'), h('span', {}, 'aujourd’hui')),
          h('div', { class: 'kpi' }, h('strong', {}, energy.length ? `${formatKwh(week)} kWh` : '–'), h('span', {}, '7 jours')),
          h('div', { class: 'kpi' }, h('strong', {}, `${heater.states[RATE_STATE] ?? 0} %`), h('span', {}, 'puissance')));
        barChart(energyBox, energy);
      } catch (e) {
        energyBox.replaceChildren(h('p', { class: 'chart-empty' }, e.message));
      }
    };

    const comfort = heater.states['core:ComfortRoomTemperatureState'];
    const ecoDrop = heater.states['core:EcoRoomTemperatureState'];
    const windowDetection = heater.states['core:OpenWindowDetectionActivationState'];
    const info = [
      ['Température confort', typeof comfort === 'number' ? `${formatTemp(comfort)}°` : null],
      ['Éco', typeof comfort === 'number' && typeof ecoDrop === 'number' ? `${formatTemp(comfort - ecoDrop)}° (confort − ${formatTemp(ecoDrop)}°)` : null],
      ['Détection fenêtre ouverte', windowDetection ? (windowDetection === 'active' ? 'activée' : 'désactivée') : null],
      ['Fenêtre', r.contact ? (windowOpen(r) ? 'ouverte' : 'fermée') : null],
      ['Puissance', heater.states['io:PowerState'] ? `${heater.states['io:PowerState']} W` : null],
      ['Signal radio', { good: 'bon', normal: 'correct', low: 'faible', verylow: 'très faible' }[heater.states['core:DiscreteRSSILevelState']] ?? null],
      ['Compteur', r.meter ? `${formatKwh(r.meter.states['core:ElectricEnergyConsumptionState'])} kWh` : null],
    ].filter(([, v]) => v !== null);

    const program = weekProgram(heater);
    body.append(
      h('section', { class: 'stack' }, range.el, chartBox),
      h('section', {}, h('p', { class: 'section-title' }, 'Consommation'), h('div', { class: 'stack' }, kpis, energyBox)),
      program && h('section', {}, h('p', { class: 'section-title' }, 'Programme · orange : confort, vert : éco'), program),
      h('section', {}, h('p', { class: 'section-title' }, 'Réglages du radiateur'),
        h('ul', { class: 'list' }, info.map(([k, v]) => h('li', {}, h('span', {}, k), h('span', {}, v))))),
      h('details', { class: 'raw' }, h('summary', {}, 'Données brutes'),
        r.related.map((d) => h('section', {},
          h('h3', {}, `${d.label} · ${d.widget ?? d.uiClass ?? ''}`),
          h('p', { class: 'mono' }, d.url),
          h('dl', { class: 'kv' }, Object.entries(d.states).sort().flatMap(([k, v]) => [
            h('dt', {}, k),
            h('dd', {}, typeof v === 'object' ? JSON.stringify(v) : String(v)),
          ])),
          d.commands.length > 0 && h('p', { class: 'mono' }, `Commandes : ${d.commands.join(', ')}`)))));
    requestAnimationFrame(() => {
      drawChart();
      drawEnergy();
    });
  });
}

/* ---------- Démarrage ---------- */

$('refresh').addEventListener('click', async () => {
  if (!store.get(TOKEN_KEY)) return;
  tick();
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
  render();
  load();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastLoad > 30_000) load();
});
setInterval(() => {
  if (document.visibilityState === 'visible') load();
}, POLL_MS);
addEventListener('online', load);

if (store.get(TOKEN_KEY)) {
  render();
  load();
} else {
  showLogin();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
