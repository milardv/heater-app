// Faux compte Cozytouch (MOCK=1) pour tester l'interface sans toucher aux vrais radiateurs.

const BRIDGE = 'io://0000-0000-0000';

const OPERATING_MODES = ['basic', 'internal', 'auto', 'standby'];
const HEATING_LEVELS = ['comfort', 'eco', 'frostprotection', 'off'];

function heaterWithSetpoint(id, placeOID, target, mode, level) {
  return {
    deviceURL: `${BRIDGE}/${id}#1`,
    label: 'Radiateur',
    placeOID,
    controllableName: 'io:AtlanticElectricalHeaterWithAdjustableTemperatureSetpointIOComponent',
    uiClass: 'HeatingSystem',
    widget: 'AtlanticElectricalHeaterWithAdjustableTemperatureSetpoint',
    available: true,
    definition: {
      commands: ['setTargetTemperature', 'setOperatingMode', 'setHeatingLevel', 'refreshTargetTemperature'].map(
        (commandName) => ({ commandName }),
      ),
      states: [
        { qualifiedName: 'core:OperatingModeState', values: OPERATING_MODES },
        { qualifiedName: 'io:TargetHeatingLevelState', values: HEATING_LEVELS },
        { qualifiedName: 'core:TargetTemperatureState' },
      ],
    },
    states: [
      { name: 'core:TargetTemperatureState', value: target },
      { name: 'core:OperatingModeState', value: mode },
      { name: 'io:TargetHeatingLevelState', value: level },
      { name: 'core:StatusState', value: 'available' },
    ],
  };
}

function sensor(id, placeOID, value) {
  return {
    deviceURL: `${BRIDGE}/${id}#2`,
    label: `IO (${id}#2)`,
    placeOID,
    controllableName: 'io:TemperatureInCelciusIOSystemDeviceSensor',
    uiClass: 'TemperatureSensor',
    widget: 'TemperatureSensor',
    available: true,
    definition: { commands: [], states: [] },
    states: [{ name: 'core:TemperatureState', value }],
  };
}

function pilotWireHeater(id, label, level) {
  return {
    deviceURL: `${BRIDGE}/${id}#1`,
    label,
    placeOID: 'maison',
    controllableName: 'io:AtlanticElectricalHeaterIOComponent',
    uiClass: 'HeatingSystem',
    widget: 'AtlanticElectricalHeater',
    available: true,
    definition: {
      commands: [{ commandName: 'setHeatingLevel' }],
      states: [{ qualifiedName: 'io:TargetHeatingLevelState', values: HEATING_LEVELS }],
    },
    states: [{ name: 'io:TargetHeatingLevelState', value: level }],
  };
}

export class MockClient {
  #devices = [
    heaterWithSetpoint('1001', 'salon', 19.5, 'internal', 'comfort'),
    sensor('1001', 'salon', 18.7),
    heaterWithSetpoint('1002', 'chambre', 17, 'basic', 'eco'),
    sensor('1002', 'chambre', 17.4),
    heaterWithSetpoint('1003', 'bureau', 20, 'standby', 'off'),
    sensor('1003', 'bureau', 16.2),
    pilotWireHeater('1004', 'Sèche-serviettes', 'frostprotection'),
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
      for (const { name, parameters } of commands) {
        const stateName = {
          setTargetTemperature: 'core:TargetTemperatureState',
          setOperatingMode: 'core:OperatingModeState',
          setHeatingLevel: 'io:TargetHeatingLevelState',
        }[name];
        const state = device.states.find((s) => s.name === stateName);
        if (state) state.value = parameters[0];
      }
    }
    return `mock-${Date.now()}`;
  }
}
