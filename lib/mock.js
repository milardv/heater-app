// Faux compte Cozytouch (MOCK=1) pour tester l'interface sans toucher aux vrais radiateurs.
// Les appareils reprennent la forme de ceux remontés par un vrai bridge (Thermor Kenya 3).
import { SAMPLE_EVERY_MS } from './history.js';

const BRIDGE = 'io://0000-0000-0000';

// Liste générique déclarée par les radiateurs : seuls basic / internal / standby servent vraiment.
const OPERATING_MODES = ['antifreeze', 'auto', 'away', 'eco', 'frostprotection', 'manual', 'max', 'normal', 'off', 'on', 'prog', 'program', 'boost'];
const HEATING_LEVELS = ['boost', 'comfort', 'comfort-1', 'comfort-2', 'eco', 'frostprotection', 'off', 'secured'];
const HEATER_COMMANDS = ['setTargetTemperature', 'setOperatingMode', 'setHeatingLevel', 'setComfortTemperature', 'setEcoTemperature', 'refreshTargetTemperature'];

function program(start, end) {
  return ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((day) => ({
    [day]: [{ start, end }, { start: '00:00', end: '00:00' }, { start: '00:00', end: '00:00' }],
  }));
}

function heater(id, placeOID, { target, mode, level, rate = 0, program: prog }) {
  return {
    deviceURL: `${BRIDGE}/${id}#1`,
    label: 'Radiateur',
    placeOID,
    controllableName: 'io:AtlanticElectricalHeaterWithAdjustableTemperatureSetpointIOComponent',
    uiClass: 'HeatingSystem',
    widget: 'AtlanticElectricalHeaterWithAdjustableTemperatureSetpoint',
    available: true,
    definition: {
      commands: HEATER_COMMANDS.map((commandName) => ({ commandName })),
      states: [
        { qualifiedName: 'core:OperatingModeState', values: OPERATING_MODES },
        { qualifiedName: 'io:TargetHeatingLevelState', values: HEATING_LEVELS },
        { qualifiedName: 'core:TargetTemperatureState' },
      ],
    },
    states: [
      { name: 'core:TargetTemperatureState', value: target },
      { name: 'core:ComfortRoomTemperatureState', value: target },
      { name: 'core:EcoRoomTemperatureState', value: 3.5 },
      { name: 'core:OperatingModeState', value: mode },
      { name: 'io:TargetHeatingLevelState', value: level },
      { name: 'io:CurrentWorkingRateState', value: rate },
      { name: 'core:MaximumHeatingTargetTemperatureState', value: 28 },
      { name: 'core:OpenWindowDetectionActivationState', value: 'active' },
      { name: 'core:TimeProgramState', value: prog },
      { name: 'io:ModelState', value: 'Kenya 3' },
      { name: 'core:ManufacturerNameState', value: 'Thermor' },
      { name: 'io:PowerState', value: 1500 },
      { name: 'core:DiscreteRSSILevelState', value: 'good' },
      { name: 'core:StatusState', value: 'available' },
    ],
  };
}

function sensor(id, placeOID, uiClass, states) {
  return {
    deviceURL: `${BRIDGE}/${id}`,
    label: `IO (${id})`,
    placeOID,
    uiClass,
    widget: uiClass,
    available: true,
    definition: { commands: [], states: [] },
    states: Object.entries(states).map(([name, value]) => ({ name, value })),
  };
}

function room(id, placeOID, temp, energy, heaterProps, windowOpen = false) {
  return [
    heater(id, placeOID, heaterProps),
    sensor(`${id}#2`, placeOID, 'TemperatureSensor', { 'core:TemperatureState': temp }),
    sensor(`${id}#3`, placeOID, 'ContactSensor', { 'core:ContactState': windowOpen ? 'open' : 'closed' }),
    sensor(`${id}#5`, placeOID, 'ElectricitySensor', { 'core:ElectricEnergyConsumptionState': energy }),
  ];
}

export class MockClient {
  #devices = [
    ...room('1001', 'salon', 19.25, 4_856_000, { target: 20, mode: 'basic', level: 'comfort', rate: 40, program: program('21:30', '24:00') }),
    ...room('1002', 'chambre', 17.75, 2_120_000, { target: 16.5, mode: 'internal', level: 'eco', program: program('06:30', '08:00') }),
    ...room('1003', 'bureau', 16.2, 940_000, { target: 19, mode: 'standby', level: 'off', program: program('08:00', '18:00') }, true),
    {
      deviceURL: 'internal://0000-0000-0000/pod/0',
      label: 'Box',
      controllableName: 'internal:PodV2Component',
      uiClass: 'Pod',
      widget: 'Pod',
      available: true,
      definition: { commands: [], states: [] },
      states: [],
    },
  ];

  async getDevices() {
    return structuredClone(this.#devices);
  }

  async getPlaces() {
    return {
      oid: 'maison',
      label: 'Maison',
      subPlaces: [
        { oid: 'salon', label: 'Salon', subPlaces: [] },
        { oid: 'etage', label: 'Étage', subPlaces: [
          { oid: 'chambre', label: 'Chambre', subPlaces: [] },
          { oid: 'bureau', label: 'Bureau', subPlaces: [] },
        ] },
      ],
    };
  }

  async refreshStates() {}

  async execute(actions) {
    for (const { deviceURL, commands } of actions) {
      const device = this.#devices.find((d) => d.deviceURL === deviceURL);
      const set = (name, value) => {
        const state = device.states.find((s) => s.name === name);
        if (state) state.value = value;
      };
      for (const { name, parameters } of commands) {
        const value = parameters[0];
        if (name === 'setTargetTemperature') set('core:TargetTemperatureState', value);
        if (name === 'setOperatingMode') set('core:OperatingModeState', value);
        if (name === 'setHeatingLevel') set('io:TargetHeatingLevelState', value);
      }
    }
    return `mock-${Date.now()}`;
  }
}

// Sept jours de relevés plausibles pour les graphiques.
export function mockHistory(devices) {
  const rows = [];
  const now = Date.now();
  const start = now - 7 * 24 * 3600_000;
  devices.filter((d) => d.uiClass === 'HeatingSystem').forEach((heater, i) => {
    const target = heater.states.find((s) => s.name === 'core:TargetTemperatureState').value;
    const base = heater.deviceURL.split('#')[0];
    const meter = devices.find((d) => d.deviceURL === `${base}#5`);
    const counter = meter.states.find((s) => s.name === 'core:ElectricEnergyConsumptionState').value;
    const sensor = devices.find((d) => d.deviceURL === `${base}#2`);
    const current = sensor.states.find((s) => s.name === 'core:TemperatureState').value;
    const goalAt = (ts) => {
      const hour = new Date(ts).getHours() + new Date(ts).getMinutes() / 60;
      return hour >= 18 && hour < 23 ? target : target - 3.5;
    };
    const first = rows.length;
    let energy = 0;
    for (let ts = start; ts <= now; ts += SAMPLE_EVERY_MS) {
      const goal = goalAt(ts);
      // Courbe qui suit la consigne et rejoint la température actuelle de la sonde.
      const wave = Math.sin(ts / 2.7e6 + i) * 0.4 + Math.sin(ts / 9e5) * 0.12;
      const temp = Math.round((current + 0.8 * (goal - goalAt(now)) + wave * Math.min(1, (now - ts) / 7.2e6)) * 100) / 100;
      const rate = Math.min(100, Math.max(0, Math.round((goal - temp + 3) * 18 + Math.random() * 10)));
      energy += (rate / 100) * 1500 * 0.25;
      rows.push({ ts, url: heater.deviceURL, temp, target: goal, rate, energy });
    }
    // Le dernier relevé rejoint le compteur actuel de l'appareil.
    for (const r of rows.slice(first)) r.energy = Math.round(counter - energy + r.energy);
  });
  return rows;
}
