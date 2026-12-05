// Historique des températures, consignes et compteurs d'énergie, relevé toutes les 15 min.

export const SAMPLE_EVERY_MS = 15 * 60_000;
export const KEEP_MS = 35 * 24 * 3600_000;
const TIME_ZONE = 'Europe/Paris';
const dayKey = new Intl.DateTimeFormat('fr-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Un relevé par radiateur : température de sa sonde, consigne, taux de chauffe, compteur (Wh).
export function samplesFrom(devices, ts = Date.now()) {
  const groups = new Map();
  for (const d of devices) {
    const base = d.url.split('#')[0];
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(d);
  }
  const rows = [];
  for (const related of groups.values()) {
    const heater = related.find((d) => d.uiClass === 'HeatingSystem');
    if (!heater) continue;
    const sensor = related.find((d) => d.uiClass === 'TemperatureSensor');
    const meter = related.find((d) => d.states['core:ElectricEnergyConsumptionState'] !== undefined);
    rows.push({
      ts,
      url: heater.url,
      temp: num(sensor?.states['core:TemperatureState'] ?? heater.states['core:TemperatureState']),
      target: num(heater.states['core:TargetTemperatureState']),
      rate: num(heater.states['io:CurrentWorkingRateState']),
      energy: num(meter?.states['core:ElectricEnergyConsumptionState']),
    });
  }
  return rows.filter((r) => r.temp !== null || r.target !== null || r.energy !== null);
}

const avg = (values) => {
  const v = values.filter((x) => x !== null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null;
};

/**
 * Regroupe les relevés par radiateur :
 * points = [ts, temp, consigne, taux] moyennés par tranche, energy = [jour, Wh] (heure de Paris).
 */
export function summarize(rows, bucketMs) {
  const byUrl = new Map();
  for (const r of rows) {
    if (!byUrl.has(r.url)) byUrl.set(r.url, []);
    byUrl.get(r.url).push(r);
  }
  const series = {};
  for (const [url, list] of byUrl) {
    list.sort((a, b) => a.ts - b.ts);
    const buckets = new Map();
    for (const r of list) {
      const key = Math.floor(r.ts / bucketMs) * bucketMs;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    const points = [...buckets].map(([ts, b]) => [
      ts,
      avg(b.map((r) => r.temp)),
      avg(b.map((r) => r.target)),
      avg(b.map((r) => r.rate)),
    ]);

    // Écart entre deux relevés consécutifs, attribué au jour du second (compteur remis à zéro ignoré).
    const energy = new Map();
    let previous = null;
    for (const r of list) {
      if (r.energy === null) continue;
      if (previous !== null && r.energy >= previous) {
        const day = dayKey.format(r.ts);
        energy.set(day, (energy.get(day) ?? 0) + (r.energy - previous));
      }
      previous = r.energy;
    }
    series[url] = { points, energy: [...energy] };
  }
  return series;
}

// Stockage en mémoire (serveur Node) ; le Worker utilise le SQLite du Durable Object.
export class MemoryHistory {
  #rows = [];

  async add(rows) {
    this.#rows.push(...rows);
    const limit = Date.now() - KEEP_MS;
    if (this.#rows[0]?.ts < limit) this.#rows = this.#rows.filter((r) => r.ts >= limit);
  }

  async since(ts) {
    return this.#rows.filter((r) => r.ts >= ts);
  }
}
