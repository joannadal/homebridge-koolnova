'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { MockKoolnova } = require('./helpers/mock-koolnova');
const {
  hap,
  FakePlatformAccessory,
  createHomebridge,
  startPlugin,
  waitFor,
} = require('./helpers/fake-homebridge');
const settings = require('../lib/settings');

const C = hap.Characteristic;
const S = hap.Service;
const T = C.TargetHeatingCoolingState;
const CUR = C.CurrentHeatingCoolingState;

let mock;
let running;
const originalRetry = [...settings.START_RETRY_MS];

beforeEach(async () => {
  mock = await new MockKoolnova().start();
  running = null;
});

afterEach(async () => {
  if (running) {
    running.api.emit('shutdown');
    running.api.cleanup();
  }
  settings.START_RETRY_MS.splice(0, settings.START_RETRY_MS.length, ...originalRetry);
  await mock.stop();
});

async function start(config = {}, homebridge, cached) {
  running = await startPlugin(
    { username: mock.username, password: mock.password, apiBaseUrl: mock.baseUrl, ...config },
    homebridge,
    cached,
  );
  return running;
}

const zone = (name) => running.platform.handlers.find((h) => h.zone && h.zone.name === name);
const installation = () => running.platform.installations[0];
const poll = () => installation().poll();

const addHolidayHome = () =>
  mock.projects.push({
    id: 202,
    name: 'Holiday home',
    topic: { id: 9002 },
    unit: { id: 9002, mode: '1', is_stop: false, is_online: true },
    zones: [{ id: 21, name: 'Lounge', status: '03', temperature: 26, setpoint_temperature: 24, speed: '2' }],
  });

// --- Robustness ---------------------------------------------------------------------------------

test('an empty answer at startup is an error and never removes the cached zones', async () => {
  const homebridge = createHomebridge();
  const cached = [1, 2, 3].map(
    (id) => new FakePlatformAccessory(`Zone ${id}`, hap.uuid.generate(`homebridge-koolnova:zone:${id}`)),
  );
  mock.emptyProjects.add(101);
  const { platform, api, log } = await start({}, homebridge, cached);
  assert.equal(platform.installations.length, 0);
  assert.deepEqual(api.unregistered, []);
  assert.ok(log.has('error', 'Koolnova returned no zones'));
  assert.ok(platform.startTimer);
});

test('an empty answer while running is a failed read: the state is kept', async () => {
  const { log } = await start();
  mock.emptyProjects.add(101);
  await poll();
  assert.ok(log.has('warn', 'Koolnova returned no zones'));
  assert.equal(zone('Living room').service.getCharacteristic(C.TargetHeatingCoolingState).value, T.HEAT);
  assert.equal(installation().zones.size, 3);
});

test('an installation that cannot be read does not block the others, and is retried', async () => {
  settings.START_RETRY_MS.splice(0, settings.START_RETRY_MS.length, 50);
  addHolidayHome();
  const homebridge = createHomebridge();
  const lounge = new FakePlatformAccessory('Lounge', hap.uuid.generate('homebridge-koolnova:zone:21'));
  mock.failingProjects.add(202);
  const { platform, api, log } = await start({}, homebridge, [lounge]);
  assert.equal(platform.installations.length, 1);
  assert.ok(zone('Living room'));
  assert.deepEqual(api.unregistered, []); // the cached zone of the failing installation is kept
  assert.ok(log.has('error', 'Could not read the installation "Holiday home"'));
  mock.failingProjects.delete(202);
  await waitFor(() => platform.installations.length === 2);
  assert.equal(zone('Lounge').accessory, lounge);
  assert.equal(
    await zone('Lounge').service.getCharacteristic(C.TargetHeatingCoolingState).handleGetRequest(),
    T.COOL,
  );
});

test('zones added in Koolnova appear without restarting, removed ones go after several reads', async () => {
  const { api, log } = await start();
  mock.projects[0].zones.push({
    id: 4,
    name: 'Kitchen',
    status: '03',
    temperature: 21,
    setpoint_temperature: 21,
    speed: '4',
  });
  await poll();
  assert.ok(api.registered.some((a) => a.displayName === 'Kitchen'));
  assert.ok(zone('Kitchen'));

  const office = mock.projects[0].zones.splice(2, 1)[0];
  await poll();
  await poll();
  mock.projects[0].zones.push(office); // back before the third read: nothing is removed
  await poll();
  assert.deepEqual(api.unregistered, []);

  mock.projects[0].zones = mock.projects[0].zones.filter((z) => z.id !== 3);
  await poll();
  await poll();
  await poll();
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Office'],
  );
  assert.equal(zone('Office'), undefined);
  assert.ok(log.has('info', 'Removed: Office (no longer in Koolnova)'));
});

// --- Temperature sensors -------------------------------------------------------------------------

test('optional temperature sensors follow the room temperature', async () => {
  await start({ temperatureSensors: true });
  const sensor = zone('Bedroom').accessory.getServiceById(S.TemperatureSensor, 'temperature');
  assert.ok(sensor);
  assert.equal(await sensor.getCharacteristic(C.CurrentTemperature).handleGetRequest(), 20);
  mock.zone(2).temperature = 20.5;
  await poll();
  assert.equal(sensor.getCharacteristic(C.CurrentTemperature).value, 20.5);
  assert.equal(sensor.getCharacteristic(C.StatusActive).value, true);
});

test('temperature sensors are removed when the option is turned off', async () => {
  const homebridge = createHomebridge();
  const cached = new FakePlatformAccessory('Bedroom', hap.uuid.generate('homebridge-koolnova:zone:2'));
  cached.addService(S.TemperatureSensor, 'Bedroom temperature', 'temperature');
  await start({}, homebridge, [cached]);
  assert.equal(cached.getServiceById(S.TemperatureSensor, 'temperature'), undefined);
});

// --- Tile colour ---------------------------------------------------------------------------------

test('tile colour by demand: heating only while the room is below its target', async () => {
  await start({ tileColour: 'demand' });
  const current = (name) => zone(name).service.getCharacteristic(C.CurrentHeatingCoolingState);
  assert.equal(await current('Living room').handleGetRequest(), CUR.HEAT); // 21.5 < 22
  mock.zone(1).temperature = 22;
  await poll();
  assert.equal(current('Living room').value, CUR.OFF); // target reached: idle
  assert.equal(zone('Living room').service.getCharacteristic(C.TargetHeatingCoolingState).value, T.HEAT);
  mock.projects[0].unit.mode = '1';
  mock.zone(2).temperature = 25; // above 21 in cooling
  await poll();
  assert.equal(current('Bedroom').value, CUR.COOL);
  assert.equal(current('Living room').value, CUR.OFF); // 22 = target: not cooling
});

// --- Fan speed (per zone) ----------------------------------------------------------------------

const fanOf = (name) => zone(name).accessory.getServiceById(S.Fanv2, 'fan');

test('each zone gets its own fan with the fan speed of that zone', async () => {
  const { api } = await start({ fanSpeed: true });
  assert.equal(api.registered.length, 3); // no separate fan accessory
  mock.zone(2).speed = '1';
  await poll();
  const living = fanOf('Living room');
  const bedroom = fanOf('Bedroom');
  assert.ok(zone('Living room').service.linkedServices.includes(living));
  assert.equal(living.getCharacteristic(C.TargetFanState).value, C.TargetFanState.AUTO);
  assert.equal(bedroom.getCharacteristic(C.TargetFanState).value, C.TargetFanState.MANUAL);
  assert.equal(bedroom.getCharacteristic(C.RotationSpeed).value, 1);
  // Radiant floor heating does not blow air; the office is off.
  assert.equal(await living.getCharacteristic(C.CurrentFanState).handleGetRequest(), C.CurrentFanState.IDLE);
  assert.equal(await fanOf('Office').getCharacteristic(C.Active).handleGetRequest(), C.Active.INACTIVE);
  mock.projects[0].unit.mode = '6';
  await poll();
  assert.equal(living.getCharacteristic(C.CurrentFanState).value, C.CurrentFanState.BLOWING_AIR);
});

test('the fan speed of a zone can be changed from HomeKit, without touching the other zones', async () => {
  const { log } = await start({ fanSpeed: true });
  const fanService = fanOf('Bedroom');
  await fanService.getCharacteristic(C.RotationSpeed).handleSetRequest(3);
  assert.deepEqual(mock.patches, [{ zone: 2, speed: '3' }]);
  assert.equal(fanService.getCharacteristic(C.TargetFanState).value, C.TargetFanState.MANUAL);
  assert.ok(log.has('info', 'Bedroom: fan speed high from HomeKit'));
  await poll();
  assert.equal(mock.zone(2).speed, '3');
  assert.equal(mock.zone(1).speed, '4');
  mock.patches = [];
  await fanService.getCharacteristic(C.TargetFanState).handleSetRequest(C.TargetFanState.AUTO);
  assert.deepEqual(mock.patches, [{ zone: 2, speed: '4' }]);
  await poll();
  mock.patches = [];
  await fanService.getCharacteristic(C.TargetFanState).handleSetRequest(C.TargetFanState.MANUAL);
  assert.deepEqual(mock.patches, [{ zone: 2, speed: '3' }]); // back to the last manual speed
});

test('turning the fan off or on turns the zone off or on', async () => {
  await start({ fanSpeed: true });
  await fanOf('Bedroom').getCharacteristic(C.Active).handleSetRequest(C.Active.INACTIVE);
  assert.deepEqual(mock.patches, [{ zone: 2, status: '02' }]);
  assert.equal(zone('Bedroom').service.getCharacteristic(C.TargetHeatingCoolingState).value, T.OFF);
  mock.patches = [];
  await fanOf('Office').getCharacteristic(C.Active).handleSetRequest(C.Active.ACTIVE);
  assert.deepEqual(mock.patches, [{ zone: 3, status: '03' }]);
  assert.equal(zone('Office').service.getCharacteristic(C.TargetHeatingCoolingState).value, T.HEAT);
});

test('fan speed changes made outside HomeKit reach HomeKit', async () => {
  await start({ fanSpeed: true });
  mock.zone(1).speed = '2';
  await poll();
  assert.equal(fanOf('Living room').getCharacteristic(C.TargetFanState).value, C.TargetFanState.MANUAL);
  assert.equal(fanOf('Living room').getCharacteristic(C.RotationSpeed).value, 2);
});

test('the fan of 1.1.0 (one per installation) is removed, and fans go when the option is off', async () => {
  const homebridge = createHomebridge();
  const oldFan = new FakePlatformAccessory('Fan speed', hap.uuid.generate('homebridge-koolnova:fan:101'));
  const bedroom = new FakePlatformAccessory('Bedroom', hap.uuid.generate('homebridge-koolnova:zone:2'));
  bedroom.addService(S.Fanv2, 'Bedroom fan', 'fan');
  const { api } = await start({}, homebridge, [oldFan, bedroom]);
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Fan speed'],
  );
  assert.equal(bedroom.getServiceById(S.Fanv2, 'fan'), undefined);
});

// --- Accessory cache -----------------------------------------------------------------------------

test('accessories are saved in the Homebridge cache once their services are set up', async () => {
  const homebridge = createHomebridge();
  const bedroom = new FakePlatformAccessory('Bedroom', hap.uuid.generate('homebridge-koolnova:zone:2'));
  const { api } = await start({ temperatureSensors: true }, homebridge, [bedroom]);
  assert.deepEqual(api.updated.map((a) => a.displayName).sort(), ['Bedroom', 'Living room', 'Office']);
  api.updated.length = 0;
  mock.projects[0].zones.push({
    id: 4,
    name: 'Kitchen',
    status: '03',
    temperature: 21,
    setpoint_temperature: 21,
  });
  await poll();
  assert.deepEqual(
    api.updated.map((a) => a.displayName),
    ['Kitchen'],
  );
});

// --- Connection sensor ---------------------------------------------------------------------------

const contact = () => running.platform.handlers.find((h) => h.constructor.name === 'ConnectionSensor');
const { CONTACT_DETECTED, CONTACT_NOT_DETECTED } = C.ContactSensorState;

test('the connection sensor opens when Koolnova does not answer for a while, and closes again', async () => {
  const { api, log } = await start({ connectionSensor: true, connectionSensorDelay: 1 });
  assert.ok(api.registered.some((a) => a.displayName === 'Koolnova connection'));
  const state = contact().service.getCharacteristic(C.ContactSensorState);
  assert.equal(await state.handleGetRequest(), CONTACT_DETECTED);
  mock.down = true;
  await poll();
  assert.equal(state.value, CONTACT_DETECTED); // not long enough yet
  installation().problemSince = Date.now() - 61000;
  await poll();
  assert.equal(state.value, CONTACT_NOT_DETECTED);
  assert.ok(log.has('warn', 'No data from Koolnova for 1 min or more: "Koolnova connection" is open.'));
  assert.equal(await state.handleGetRequest(), CONTACT_NOT_DETECTED); // works while the zones are stale
  mock.down = false;
  await poll();
  assert.equal(state.value, CONTACT_DETECTED);
  assert.ok(log.has('info', 'Koolnova is responding again: "Koolnova connection" is closed.'));
});

test('the connection sensor also opens when the control unit is offline', async () => {
  await start({ connectionSensor: true, connectionSensorName: 'Climate alarm' });
  assert.equal(contact().accessory.displayName, 'Climate alarm');
  mock.projects[0].unit.is_online = false;
  await poll();
  assert.ok(installation().problemSince);
  installation().problemSince = Date.now() - 11 * 60000; // default delay: 10 min
  await poll();
  assert.equal(contact().service.getCharacteristic(C.ContactSensorState).value, CONTACT_NOT_DETECTED);
});

test('a cached connection sensor reports an outage that started before Homebridge', async () => {
  settings.START_RETRY_MS.splice(0, settings.START_RETRY_MS.length, 100);
  const homebridge = createHomebridge();
  const cached = new FakePlatformAccessory(
    'Koolnova connection',
    hap.uuid.generate('homebridge-koolnova:connection:101'),
  );
  cached.context.connectionSensor = true;
  mock.down = true;
  const { platform } = await start({ connectionSensor: true, connectionSensorDelay: 1 }, homebridge, [
    cached,
  ]);
  assert.equal(platform.startupSensors.length, 1);
  const state = cached.getService(S.ContactSensor).getCharacteristic(C.ContactSensorState);
  assert.equal(await state.handleGetRequest(), CONTACT_DETECTED);
  platform.startupProblemSince = Date.now() - 61000;
  platform.startupSensors.forEach((sensor) => sensor.update());
  assert.equal(state.value, CONTACT_NOT_DETECTED);
  mock.down = false;
  await waitFor(() => platform.installations.length === 1);
  assert.equal(platform.startupSensors.length, 0);
  assert.equal(await state.handleGetRequest(), CONTACT_DETECTED);
});

// --- On/off thermostats and mode switches ---------------------------------------------------------

const targetOf = (name) => zone(name).service.getCharacteristic(C.TargetHeatingCoolingState);

/** Collects the warnings that HAP prints about invalid characteristic values. */
function captureHapWarnings() {
  const warnings = [];
  const original = { warn: console.warn, log: console.log, error: console.error };
  for (const level of Object.keys(original)) {
    console[level] = (...args) => warnings.push(args.join(' '));
  }
  return {
    warnings,
    restore: () => Object.assign(console, original),
  };
}

test('on/off thermostats offer Off and Auto: Auto means on, in the mode of the installation', async () => {
  await start({ thermostatControl: 'onOff' });
  assert.equal(zone('Living room').service.subtype, 'on-off');
  assert.deepEqual(targetOf('Living room').props.validValues, [T.OFF, T.AUTO]);
  assert.equal(await targetOf('Living room').handleGetRequest(), T.AUTO);
  assert.equal(await targetOf('Office').handleGetRequest(), T.OFF);
  const current = zone('Living room').service.getCharacteristic(C.CurrentHeatingCoolingState);
  assert.equal(await current.handleGetRequest(), CUR.HEAT); // the colour still tells heating from cooling
});

test('on/off thermostats turn the zone on and off without changing the mode', async () => {
  await start({ thermostatControl: 'onOff', modes: { auto: '1' } });
  await targetOf('Office').handleSetRequest(T.AUTO);
  assert.deepEqual(mock.patches, [{ zone: 3, status: '03' }]); // no mode change, even with auto: '1'
  mock.patches = [];
  await targetOf('Living room').handleSetRequest(T.AUTO); // already on
  assert.deepEqual(mock.patches, []);
  await targetOf('Living room').handleSetRequest(T.OFF);
  assert.deepEqual(mock.patches, [{ zone: 1, status: '02' }]);
});

test('a tap on the tile (Heat or Cool from the Home app) turns an on/off thermostat on', async () => {
  await start({ thermostatControl: 'onOff' });
  const fromHomeApp = {}; // a connection: HAP only checks values written by a controller
  await targetOf('Office').handleSetRequest(T.HEAT, fromHomeApp);
  assert.deepEqual(mock.patches, [{ zone: 3, status: '03' }]);
  assert.equal(targetOf('Office').value, T.AUTO);
  await targetOf('Office').handleSetRequest(T.OFF, fromHomeApp);
  mock.patches = [];
  await targetOf('Office').handleSetRequest(T.COOL, fromHomeApp);
  assert.deepEqual(mock.patches, [{ zone: 3, status: '03' }]);
  assert.equal(targetOf('Office').value, T.AUTO);
});

test('thermostats with modes still reject a mode that is not in their menu', async () => {
  await start({ modes: { cool: 'none' } });
  await assert.rejects(targetOf('Living room').handleSetRequest(T.COOL, {}));
  assert.deepEqual(mock.patches, []);
});

test('if HAP changes and Heat or Cool cannot be accepted, a single warning is logged', async () => {
  const proto = hap.Characteristic.prototype;
  const original = proto.validateClientSuppliedValue;
  delete proto.validateClientSuppliedValue;
  try {
    const { log } = await start({ thermostatControl: 'onOff' });
    const warnings = log.lines.filter((l) => l.includes('does not let the plugin accept Heat or Cool'));
    assert.equal(warnings.length, 1);
  } finally {
    proto.validateClientSuppliedValue = original;
  }
});

test('the menu of on/off thermostats never changes, whatever the mode (no HAP warnings)', async () => {
  await start({ thermostatControl: 'onOff' });
  const capture = captureHapWarnings();
  try {
    mock.projects[0].unit.mode = '5';
    await poll();
  } finally {
    capture.restore();
  }
  assert.deepEqual(targetOf('Living room').props.validValues, [T.OFF, T.AUTO]);
  assert.equal(targetOf('Living room').value, T.AUTO);
  assert.equal(zone('Living room').service.getCharacteristic(C.CurrentHeatingCoolingState).value, CUR.COOL);
  assert.deepEqual(capture.warnings, []);
});

test('changing the thermostat control style replaces the thermostat service', async () => {
  const homebridge = createHomebridge();
  const cached = new FakePlatformAccessory('Living room', hap.uuid.generate('homebridge-koolnova:zone:1'));
  const old = cached.addService(S.Thermostat, 'Living room');
  await start({ thermostatControl: 'onOff' }, homebridge, [cached]);
  const thermostats = () => cached.services.filter((s) => s.UUID === S.Thermostat.UUID);
  assert.equal(thermostats().length, 1);
  assert.notEqual(thermostats()[0], old);
  assert.equal(thermostats()[0].subtype, 'on-off');
});

const modeSwitch = (mode) =>
  running.platform.handlers.find((h) => h.constructor.name === 'ModeSwitches').switches.get(mode);

test('mode switches show the mode of the installation, one switch per mode', async () => {
  const { api } = await start({ modeSwitches: true });
  const accessory = api.registered.find((a) => a.displayName === 'Climate mode');
  assert.ok(accessory);
  const switches = accessory.services.filter((s) => s.UUID === S.Switch.UUID);
  assert.deepEqual(
    switches.map((s) => s.getCharacteristic(C.ConfiguredName).value),
    [
      'Air conditioning',
      'Hot air heating',
      'Radiant floor heating',
      'Floor cooling and cold air',
      'Floor heating and hot air',
    ],
  );
  assert.equal(await modeSwitch('4').getCharacteristic(C.On).handleGetRequest(), true);
  assert.equal(await modeSwitch('1').getCharacteristic(C.On).handleGetRequest(), false);
});

test('turning a mode switch on changes the mode; the current one cannot be turned off', async () => {
  await start({ modeSwitches: true, thermostatControl: 'onOff' });
  await modeSwitch('1').getCharacteristic(C.On).handleSetRequest(true);
  assert.deepEqual(mock.patches, [{ unit: 9001, mode: '1' }]);
  assert.equal(modeSwitch('1').getCharacteristic(C.On).value, true);
  assert.equal(modeSwitch('4').getCharacteristic(C.On).value, false);
  assert.equal(targetOf('Living room').value, T.AUTO);
  assert.equal(zone('Living room').service.getCharacteristic(C.CurrentHeatingCoolingState).value, CUR.COOL);
  mock.patches = [];
  await modeSwitch('1').getCharacteristic(C.On).handleSetRequest(false);
  assert.deepEqual(mock.patches, []);
  await waitFor(() => modeSwitch('1').getCharacteristic(C.On).value === true);
});

test('mode switches can be limited to some modes and renamed', async () => {
  const homebridge = createHomebridge();
  const cached = new FakePlatformAccessory(
    'Climate mode',
    hap.uuid.generate('homebridge-koolnova:modes:101'),
  );
  cached.addService(S.Switch, 'Hot air heating', 'mode-2');
  const { api } = await start(
    {
      modeSwitches: true,
      modeSwitchesName: 'Season',
      modeSwitchModes: ['4', '1'],
      modeSwitchNames: { 4: 'Winter ☀', 1: 'Floor + air' },
    },
    homebridge,
    [cached],
  );
  const switches = cached.services.filter((s) => s.UUID === S.Switch.UUID);
  assert.deepEqual(
    switches.map((s) => s.getCharacteristic(C.ConfiguredName).value),
    ['Winter', 'Floor and air'],
  );
  assert.equal(cached.getServiceById(S.Switch, 'mode-2'), undefined);
  assert.ok(!api.registered.some((a) => a.displayName === 'Season')); // reused from the cache
});

test('mode changes made outside HomeKit reach the mode switches', async () => {
  await start({ modeSwitches: true });
  mock.projects[0].unit.mode = '6';
  await poll();
  assert.equal(modeSwitch('6').getCharacteristic(C.On).value, true);
  assert.equal(modeSwitch('4').getCharacteristic(C.On).value, false);
});

// --- Modes enabled in Koolnova -------------------------------------------------------------------

const enableModes = (value) => (mock.projects[0].unit.configurations = [{ key: 'TopicModes', value }]);

test('only the modes enabled in Koolnova get a mode switch, and they follow changes', async () => {
  enableModes('01101010'); // 1, 2, 4 and 6
  const { api } = await start({ modeSwitches: true });
  const accessory = api.registered.find((a) => a.displayName === 'Climate mode');
  const subtypes = () => accessory.services.filter((s) => s.UUID === S.Switch.UUID).map((s) => s.subtype);
  assert.deepEqual(subtypes(), ['mode-1', 'mode-2', 'mode-4', 'mode-6']);
  api.updated.length = 0;
  enableModes('01001110'); // 1, 4, 5 and 6
  await poll();
  assert.deepEqual(subtypes().sort(), ['mode-1', 'mode-4', 'mode-5', 'mode-6']);
  assert.ok(api.updated.includes(accessory));
});

test('thermostats with modes only offer the HomeKit modes whose Koolnova mode is enabled', async () => {
  enableModes('00001010'); // 4 and 6: no cooling
  const { log } = await start();
  assert.deepEqual(targetOf('Living room').props.validValues, [T.OFF, T.HEAT, T.AUTO]);
  assert.ok(
    log.has('warn', 'The mode for cool (Cool (air conditioning)) is not enabled in this installation'),
  );
  await assert.rejects(targetOf('Living room').handleSetRequest(T.COOL));
  assert.deepEqual(mock.patches, []);
});
