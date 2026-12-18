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
const fan = () => running.platform.handlers.find((h) => h.constructor.name === 'FanAccessory');
const installation = () => running.platform.installations[0];
const poll = () => installation().poll();
const isNotAllowed = (e) =>
  (e && e.hapStatus !== undefined ? e.hapStatus : e) === hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;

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

// --- Fan speed -----------------------------------------------------------------------------------

test('the fan shows the shared fan speed of the installation', async () => {
  const { api } = await start({ fanSpeed: true, fanName: 'Ventilation' });
  assert.ok(api.registered.some((a) => a.displayName === 'Ventilation'));
  const service = fan().service;
  assert.equal(await service.getCharacteristic(C.TargetFanState).handleGetRequest(), C.TargetFanState.AUTO);
  assert.equal(await service.getCharacteristic(C.Active).handleGetRequest(), C.Active.ACTIVE);
  // Radiant floor heating does not blow air.
  assert.equal(await service.getCharacteristic(C.CurrentFanState).handleGetRequest(), C.CurrentFanState.IDLE);
  mock.projects[0].unit.mode = '6';
  await poll();
  assert.equal(service.getCharacteristic(C.CurrentFanState).value, C.CurrentFanState.BLOWING_AIR);
  mock.projects[0].unit.is_stop = true;
  await poll();
  assert.equal(service.getCharacteristic(C.Active).value, C.Active.INACTIVE);
});

test('the fan speed and auto mode can be changed from HomeKit', async () => {
  await start({ fanSpeed: true });
  const service = fan().service;
  await service.getCharacteristic(C.RotationSpeed).handleSetRequest(3);
  assert.deepEqual(mock.patches, [{ zone: 1, speed: '3' }]);
  assert.equal(service.getCharacteristic(C.TargetFanState).value, C.TargetFanState.MANUAL);
  await poll();
  assert.ok(mock.projects[0].zones.every((z) => z.speed === '3'));
  mock.patches = [];
  await service.getCharacteristic(C.TargetFanState).handleSetRequest(C.TargetFanState.AUTO);
  assert.deepEqual(mock.patches, [{ zone: 1, speed: '4' }]);
  await poll();
  mock.patches = [];
  await service.getCharacteristic(C.TargetFanState).handleSetRequest(C.TargetFanState.MANUAL);
  assert.deepEqual(mock.patches, [{ zone: 1, speed: '3' }]); // back to the last manual speed
});

test('the fan cannot be turned off on its own', async () => {
  await start({ fanSpeed: true });
  const active = fan().service.getCharacteristic(C.Active);
  await assert.rejects(active.handleSetRequest(C.Active.INACTIVE), isNotAllowed);
  assert.deepEqual(mock.patches, []);
  await active.handleSetRequest(C.Active.ACTIVE); // already active: accepted
});

test('fan speed changes made outside HomeKit reach HomeKit', async () => {
  await start({ fanSpeed: true });
  mock.projects[0].zones.forEach((z) => (z.speed = '1'));
  await poll();
  const service = fan().service;
  assert.equal(service.getCharacteristic(C.TargetFanState).value, C.TargetFanState.MANUAL);
  assert.equal(service.getCharacteristic(C.RotationSpeed).value, 1);
});
