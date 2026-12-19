'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
// Never compare whole accessories in assertions: when such an assertion fails, Node.js describes the objects,
// which are linked to the whole platform, and the test process runs out of memory. Compare names instead.
const names = (accessories) => accessories.map((a) => a.displayName);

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
  assert.deepEqual(names(api.unregistered), []);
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
  assert.deepEqual(names(api.unregistered), []); // the cached zone of the failing installation is kept
  assert.ok(log.has('error', 'Could not read the installation "Holiday home"'));
  mock.failingProjects.delete(202);
  await waitFor(() => platform.installations.length === 2);
  assert.ok(zone('Lounge').accessory === lounge, 'the cached accessory is reused');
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
  assert.deepEqual(names(api.unregistered), []);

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

const cachedZone = (name, zoneId, installationId = '101') => {
  const accessory = new FakePlatformAccessory(name, hap.uuid.generate(`homebridge-koolnova:zone:${zoneId}`));
  accessory.context = { zoneId: String(zoneId), installationId };
  return accessory;
};

test('a cached zone missing at startup is kept as "No Response" and removed after several reads', async () => {
  const homebridge = createHomebridge();
  const office = cachedZone('Office', 3);
  const excluded = cachedZone('Bedroom', 2);
  mock.projects[0].zones = mock.projects[0].zones.filter((z) => z.id !== 3);
  const { api, log } = await start({ excludeZones: ['Bedroom'] }, homebridge, [office, excluded]);
  // An excluded zone goes at once; a missing one is kept.
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Bedroom'],
  );
  assert.ok(log.has('warn', "Office is missing from Koolnova's answer"));
  const handler = running.platform.handlers.find((h) => h.accessory === office);
  assert.ok(handler);
  await assert.rejects(
    handler.service.getCharacteristic(C.TargetHeatingCoolingState).handleGetRequest(),
    (e) => (e && e.hapStatus !== undefined ? e.hapStatus : e) === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
  await poll();
  assert.equal(api.unregistered.length, 1);
  await poll(); // the third read without it
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Bedroom', 'Office'],
  );
  assert.ok(!running.platform.handlers.some((h) => h.accessory === office));
  assert.ok(log.has('info', 'Removed: Office (no longer in Koolnova)'));
});

test('a cached zone missing at startup that comes back keeps its accessory', async () => {
  const homebridge = createHomebridge();
  const office = cachedZone('Office', 3);
  const removed = mock.projects[0].zones.splice(2, 1)[0];
  const { api, log } = await start({}, homebridge, [office]);
  assert.equal(zone('Office'), undefined);
  mock.projects[0].zones.push(removed);
  await poll();
  assert.deepEqual(names(api.unregistered), []);
  assert.ok(log.has('info', 'Office is back in Koolnova'));
  assert.ok(zone('Office').accessory === office, 'the cached accessory is reused');
  assert.equal(running.platform.handlers.filter((h) => h.accessory === office).length, 1);
  assert.equal(
    await zone('Office').service.getCharacteristic(C.CurrentTemperature).handleGetRequest(),
    removed.temperature,
  );
});

test('a cached installation missing from the list at startup is kept, and published when it is back', async () => {
  settings.START_RETRY_MS.splice(0, settings.START_RETRY_MS.length, 50);
  const homebridge = createHomebridge();
  const lounge = cachedZone('Lounge', 21, '202');
  const { platform, api, log } = await start({}, homebridge, [lounge]);
  assert.equal(platform.installations.length, 1);
  assert.deepEqual(names(api.unregistered), []);
  assert.ok(log.has('warn', "Installation 202 is missing from Koolnova's list of installations"));
  addHolidayHome();
  await waitFor(() => platform.installations.length === 2);
  assert.ok(log.has('info', 'Installation "Holiday home" is back in Koolnova'));
  assert.ok(zone('Lounge').accessory === lounge, 'the cached accessory is reused');
  assert.deepEqual(names(api.unregistered), []);
});

test('a cached installation still missing after several lists is removed', async () => {
  settings.START_RETRY_MS.splice(0, settings.START_RETRY_MS.length, 50);
  const homebridge = createHomebridge();
  const lounge = cachedZone('Lounge', 21, '202');
  const { platform, api, log } = await start({}, homebridge, [lounge]);
  await waitFor(() => api.unregistered.length > 0);
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Lounge'],
  );
  assert.ok(log.has('info', 'Removed installation 202 (no longer in Koolnova): Lounge'));
  assert.equal(platform.missingInstallations.size, 0);
  assert.ok(mock.calls.projects >= 3);
});

test('an installation left out of installationIds is removed at once', async () => {
  const homebridge = createHomebridge();
  const lounge = cachedZone('Lounge', 21, '202');
  addHolidayHome();
  const { api } = await start({ installationIds: ['101'] }, homebridge, [lounge]);
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Lounge'],
  );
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

test('the connection sensor counts an offline control unit from when Koolnova lost it', async () => {
  const { log } = await start({ connectionSensor: true });
  mock.projects[0].unit.is_online = false;
  mock.projects[0].unit.offline_since = new Date(Date.now() - 20 * 60000).toISOString();
  await poll();
  // Offline for 20 minutes already: the sensor opens at once (default delay: 10 min).
  assert.equal(contact().service.getCharacteristic(C.ContactSensorState).value, CONTACT_NOT_DETECTED);
  assert.ok(log.has('warn', 'The Koolnova control unit is offline.'));
  mock.projects[0].unit.is_online = true;
  mock.projects[0].unit.offline_since = null;
  await poll();
  assert.equal(contact().service.getCharacteristic(C.ContactSensorState).value, CONTACT_DETECTED);
});

test('an offline_since in the future or unreadable is ignored', async () => {
  await start();
  mock.projects[0].unit.is_online = false;
  mock.projects[0].unit.offline_since = 'not a date';
  const before = Date.now();
  await poll();
  assert.ok(installation().problemSince >= before);
  mock.projects[0].unit.offline_since = new Date(Date.now() + 3600000).toISOString();
  await poll();
  assert.ok(installation().problemSince >= before && installation().problemSince <= Date.now());
});

const HOUR = 3600000;

test('frozen data: no temperature change for frozenDataHours opens the connection sensor', async () => {
  const { log } = await start({ connectionSensor: true, frozenDataHours: 24 });
  const state = contact().service.getCharacteristic(C.ContactSensorState);
  await poll();
  assert.equal(state.value, CONTACT_DETECTED);
  installation().tempsChangedAt = Date.now() - 25 * HOUR;
  await poll();
  assert.equal(state.value, CONTACT_NOT_DETECTED); // no extra waiting time
  assert.ok(log.has('warn', 'No room temperature has changed for 24 h'));
  assert.ok(log.has('warn', 'The room temperatures look frozen: "Koolnova connection" is open.'));
  // The thermostats keep working: the data is still there.
  assert.equal(
    await zone('Living room').service.getCharacteristic(C.CurrentTemperature).handleGetRequest(),
    21.5,
  );
  mock.projects[0].zones[1].temperature = 20.5;
  await poll();
  assert.equal(state.value, CONTACT_DETECTED);
  assert.ok(log.has('info', 'Room temperatures are changing again.'));
  assert.ok(log.has('info', 'The room temperatures are changing again: "Koolnova connection" is closed.'));
});

test('frozen data is not checked unless frozenDataHours is set', async () => {
  const { storage, log } = await start({ connectionSensor: true });
  installation().tempsChangedAt = Date.now() - 1000 * HOUR;
  await poll();
  assert.equal(installation().frozen, false);
  assert.equal(contact().service.getCharacteristic(C.ContactSensorState).value, CONTACT_DETECTED);
  assert.equal(fs.existsSync(path.join(storage, 'koolnova', 'state.json')), false);
  assert.ok(!log.has('warn', 'No room temperature has changed'));
});

test('frozen data survives a restart: the last temperatures are saved', async () => {
  const homebridge = createHomebridge();
  const file = path.join(homebridge.storage, 'koolnova', 'state.json');
  await start({ frozenDataHours: 24 }, homebridge);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))['101'];
  assert.deepEqual(saved.temps, { 1: 21.5, 2: 20, 3: 19.5 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  running.api.emit('shutdown');
  running.api.cleanup();

  // Same temperatures as 30 hours ago: frozen from the first read after the restart.
  const restarted = createHomebridge();
  fs.mkdirSync(path.join(restarted.storage, 'koolnova'), { recursive: true });
  fs.writeFileSync(
    path.join(restarted.storage, 'koolnova', 'state.json'),
    JSON.stringify({ 101: { ...saved, changedAt: Date.now() - 30 * HOUR } }),
  );
  const { log } = await start({ frozenDataHours: 24, connectionSensor: true }, restarted);
  assert.equal(installation().frozen, true);
  assert.ok(log.has('warn', 'No room temperature has changed for 24 h'));
  assert.equal(contact().service.getCharacteristic(C.ContactSensorState).value, CONTACT_NOT_DETECTED);
});

test('saved temperatures that differ from the current ones restart the count', async () => {
  const homebridge = createHomebridge();
  fs.mkdirSync(path.join(homebridge.storage, 'koolnova'), { recursive: true });
  fs.writeFileSync(
    path.join(homebridge.storage, 'koolnova', 'state.json'),
    JSON.stringify({ 101: { changedAt: Date.now() - 30 * HOUR, temps: { 1: 18, 2: 20, 3: 19.5 } } }),
  );
  await start({ frozenDataHours: 24 }, homebridge);
  assert.equal(installation().frozen, false);
  assert.ok(Date.now() - installation().tempsChangedAt < 60000);
});

test('turning a fan on during the general stop lifts it and turns its zone on', async () => {
  await start({ fanSpeed: true });
  mock.projects[0].unit.is_stop = true;
  await poll();
  mock.patches = [];
  await fanOf('Office').getCharacteristic(C.Active).handleSetRequest(C.Active.ACTIVE);
  assert.deepEqual(mock.patches, [
    { unit: 9001, is_stop: false },
    { zone: 3, status: '03' },
  ]);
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
