'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MockKoolnova } = require('./helpers/mock-koolnova');
const { hap, FakePlatformAccessory, createHomebridge, startPlugin } = require('./helpers/fake-homebridge');
const { clampTemperature } = require('../lib/zone-accessory');

const C = hap.Characteristic;
const T = C.TargetHeatingCoolingState;
const S = C.CurrentHeatingCoolingState;

let mock;
let running;

beforeEach(async () => {
  mock = await new MockKoolnova().start();
  running = null;
});

afterEach(async () => {
  if (running) {
    running.api.emit('shutdown');
    running.api.cleanup();
  }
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

const zoneHandler = (name) => running.platform.handlers.find((h) => h.zone && h.zone.name === name);
const characteristic = (name, c) => zoneHandler(name).service.getCharacteristic(c);
const read = (name, c) => characteristic(name, c).handleGetRequest();
const write = (name, c, value) => characteristic(name, c).handleSetRequest(value);
const value = (name, c) => characteristic(name, c).value;
const installation = () => running.platform.installations[0];
const poll = () => installation().poll();
// HAP rejects with the HAP status code (or a HapStatusError when called directly).
const isCommunicationFailure = (e) =>
  (e && e.hapStatus !== undefined ? e.hapStatus : e) === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

test('publishes every zone as a thermostat', async () => {
  const { api, storage } = await start();
  assert.deepEqual(
    api.registered.map((a) => a.displayName),
    ['Living room', 'Bedroom', 'Office'],
  );
  const service = zoneHandler('Living room').service;
  assert.equal(service.testCharacteristic(C.CoolingThresholdTemperature), false);
  assert.equal(service.testCharacteristic(C.HeatingThresholdTemperature), false);
  assert.deepEqual(characteristic('Living room', C.TargetHeatingCoolingState).props.validValues, [
    T.OFF,
    T.HEAT,
    T.COOL,
    T.AUTO,
  ]);
  assert.equal(service.testCharacteristic(C.CurrentRelativeHumidity), false);
  assert.equal(zoneHandler('Office').service.testCharacteristic(C.CurrentRelativeHumidity), true);
  assert.equal(fs.statSync(path.join(storage, 'koolnova', 'tokens.json')).mode & 0o777, 0o600);
});

test('reports the state of each zone', async () => {
  await start();
  assert.equal(await read('Living room', C.TargetHeatingCoolingState), T.HEAT);
  assert.equal(await read('Living room', C.CurrentHeatingCoolingState), S.HEAT);
  assert.equal(await read('Living room', C.CurrentTemperature), 21.5);
  assert.equal(await read('Living room', C.TargetTemperature), 22);
  assert.equal(await read('Office', C.TargetHeatingCoolingState), T.OFF);
  assert.equal(await read('Office', C.CurrentHeatingCoolingState), S.OFF);
  assert.equal(await read('Office', C.CurrentRelativeHumidity), 45);
});

test('changes made outside HomeKit reach HomeKit at the next poll', async () => {
  const { log } = await start({ logChanges: true });
  mock.zone(3).status = '03';
  mock.zone(1).temperature = 22;
  mock.zone(2).setpoint_temperature = 23;
  await poll();
  assert.equal(value('Office', C.TargetHeatingCoolingState), T.HEAT);
  assert.equal(value('Office', C.CurrentHeatingCoolingState), S.HEAT);
  assert.equal(value('Living room', C.CurrentTemperature), 22);
  assert.equal(value('Bedroom', C.TargetTemperature), 23);
  assert.ok(log.has('info', 'Office: on'));
  assert.ok(log.has('info', 'Bedroom: setpoint 21 → 23 °C'));
});

test('sets the setpoint, rounded to 0.5 °C, without flickering while the cloud catches up', async () => {
  await start();
  mock.lagReads = 2;
  await write('Bedroom', C.TargetTemperature, 22.3);
  assert.deepEqual(mock.patches, [{ zone: 2, setpoint_temperature: 22.5 }]);
  await poll();
  assert.equal(value('Bedroom', C.TargetTemperature), 22.5);
  await poll();
  await poll();
  assert.equal(mock.zone(2).setpoint_temperature, 22.5);
  assert.equal(installation().pending.size, 0);
});

test('clamps the setpoint to the range accepted by Koolnova', async () => {
  await start();
  assert.equal(clampTemperature(40), 30);
  assert.equal(clampTemperature(10), 15);
  assert.equal(clampTemperature(22.74), 22.5);
  assert.equal(clampTemperature(22.76), 23);
  await write('Living room', C.TargetTemperature, 29.8);
  assert.deepEqual(mock.patches, [{ zone: 1, setpoint_temperature: 30 }]);
});

test('Cool changes the mode of the whole installation', async () => {
  const { log } = await start();
  await write('Living room', C.TargetHeatingCoolingState, T.COOL);
  assert.deepEqual(mock.patches, [{ unit: 9001, mode: '1' }]);
  assert.equal(value('Bedroom', C.TargetHeatingCoolingState), T.COOL);
  assert.equal(value('Bedroom', C.CurrentHeatingCoolingState), S.COOL);
  assert.equal(value('Office', C.TargetHeatingCoolingState), T.OFF);
  assert.ok(log.has('info', 'shared by every zone'));
  await poll();
  assert.equal(mock.projects[0].unit.mode, '1');
});

test('Auto uses its own mode and shows as heating', async () => {
  await start();
  await write('Bedroom', C.TargetHeatingCoolingState, T.AUTO);
  assert.deepEqual(mock.patches, [{ unit: 9001, mode: '6' }]);
  assert.equal(value('Bedroom', C.TargetHeatingCoolingState), T.AUTO);
  assert.equal(value('Bedroom', C.CurrentHeatingCoolingState), S.HEAT);
});

test('selecting the current mode sends nothing', async () => {
  await start();
  await write('Living room', C.TargetHeatingCoolingState, T.HEAT);
  assert.deepEqual(mock.patches, []);
});

test('Off turns off only that zone, and Heat turns it back on', async () => {
  await start();
  await write('Bedroom', C.TargetHeatingCoolingState, T.OFF);
  assert.deepEqual(mock.patches, [{ zone: 2, status: '02' }]);
  assert.equal(value('Bedroom', C.TargetHeatingCoolingState), T.OFF);
  assert.equal(value('Living room', C.TargetHeatingCoolingState), T.HEAT);
  await poll();
  mock.patches = [];
  await write('Bedroom', C.TargetHeatingCoolingState, T.HEAT);
  assert.deepEqual(mock.patches, [{ zone: 2, status: '03' }]);
});

test('the general stop shows every zone as off; turning a zone on clears it', async () => {
  await start({ generalSwitch: true });
  mock.projects[0].unit.is_stop = true;
  await poll();
  assert.equal(value('Living room', C.TargetHeatingCoolingState), T.OFF);
  const general = running.platform.handlers.find((h) => !h.zone);
  assert.equal(general.service.getCharacteristic(C.On).value, false);
  await write('Office', C.TargetHeatingCoolingState, T.HEAT);
  // Living room and Bedroom were on in Koolnova (but off in HomeKit): they are turned off first, so that
  // only Office starts when the stop is lifted.
  assert.deepEqual(mock.patches, [
    { zone: 1, status: '02' },
    { zone: 2, status: '02' },
    { unit: 9001, is_stop: false },
    { zone: 3, status: '03' },
  ]);
  assert.equal(general.service.getCharacteristic(C.On).value, true);
  await poll();
  assert.equal(value('Office', C.TargetHeatingCoolingState), T.HEAT);
  assert.equal(value('Living room', C.TargetHeatingCoolingState), T.OFF);
  assert.equal(value('Bedroom', C.TargetHeatingCoolingState), T.OFF);
});

test('a scene that turns on several zones during the general stop lifts it once', async () => {
  const { log } = await start();
  mock.projects[0].unit.is_stop = true;
  await poll();
  mock.patches = [];
  await Promise.all([
    write('Office', C.TargetHeatingCoolingState, T.HEAT),
    write('Living room', C.TargetHeatingCoolingState, T.HEAT),
  ]);
  assert.deepEqual(mock.patches, [
    { zone: 1, status: '02' },
    { zone: 2, status: '02' },
    { unit: 9001, is_stop: false },
    { zone: 3, status: '03' },
    { zone: 1, status: '03' },
  ]);
  assert.ok(log.has('info', 'General stop lifted to turn Office on; turned off first so that they stay off'));
  await poll();
  assert.equal(value('Office', C.TargetHeatingCoolingState), T.HEAT);
  assert.equal(value('Living room', C.TargetHeatingCoolingState), T.HEAT);
  assert.equal(value('Bedroom', C.TargetHeatingCoolingState), T.OFF);
});

test('commands run one after another and a failed one does not block the next', async () => {
  await start();
  mock.down = true;
  const failed = write('Office', C.TargetHeatingCoolingState, T.HEAT);
  await assert.rejects(failed);
  mock.down = false;
  await write('Office', C.TargetTemperature, 23);
  assert.deepEqual(mock.patches, [{ zone: 3, setpoint_temperature: 23 }]);
});

test('the general switch sets and clears the general stop', async () => {
  const { api } = await start({ generalSwitch: true, generalSwitchName: 'Heating' });
  assert.ok(api.registered.some((a) => a.displayName === 'Heating'));
  const on = running.platform.handlers.find((h) => !h.zone).service.getCharacteristic(C.On);
  assert.equal(await on.handleGetRequest(), true);
  await on.handleSetRequest(false);
  assert.deepEqual(mock.patches, [{ unit: 9001, is_stop: true }]);
  assert.equal(value('Living room', C.TargetHeatingCoolingState), T.OFF);
});

test('a failed command is reported to HomeKit as a communication failure', async () => {
  const { log } = await start();
  mock.down = true;
  await assert.rejects(write('Living room', C.TargetTemperature, 25), isCommunicationFailure);
  assert.ok(log.has('error', 'setpoint 25 °C from HomeKit failed'));
});

test('when Koolnova cannot be reached, HomeKit sees "No Response" after a while', async () => {
  const { log } = await start();
  mock.down = true;
  await poll();
  assert.ok(log.has('warn', 'Could not read the state from Koolnova'));
  assert.equal(await read('Living room', C.CurrentTemperature), 21.5);
  installation().lastOk = Date.now() - installation().staleMs - 1;
  await assert.rejects(read('Living room', C.CurrentTemperature), isCommunicationFailure);
  mock.down = false;
  await poll();
  assert.ok(log.has('info', 'Connection to Koolnova restored.'));
  assert.equal(await read('Living room', C.CurrentTemperature), 21.5);
});

test('an offline control unit is reported as "No Response"', async () => {
  const { log } = await start();
  mock.projects[0].unit.is_online = false;
  await poll();
  assert.ok(log.has('warn', 'control unit is offline'));
  await assert.rejects(read('Bedroom', C.TargetTemperature), isCommunicationFailure);
  mock.projects[0].unit.is_online = true;
  await poll();
  assert.equal(await read('Bedroom', C.TargetTemperature), 21);
});

test('a command that Koolnova never applies is reverted and logged', async () => {
  const { log } = await start();
  mock.lagReads = 100;
  await write('Living room', C.TargetTemperature, 25);
  for (const pending of installation().pending.values()) {
    pending.until = Date.now() - 1;
  }
  mock.queued = [];
  mock.lagReads = 0;
  await poll();
  assert.equal(value('Living room', C.TargetTemperature), 22);
  assert.ok(log.has('warn', 'Koolnova did not apply Living room setpoint 25 °C'));
});

test('a read that started before a command does not overwrite it', async () => {
  await start();
  const reading = poll();
  await write('Living room', C.TargetTemperature, 24);
  await reading;
  assert.equal(value('Living room', C.TargetTemperature), 24);
});

test('excluded zones are not published', async () => {
  const { api } = await start({ excludeZones: ['Office'] });
  assert.deepEqual(
    api.registered.map((a) => a.displayName),
    ['Living room', 'Bedroom'],
  );
});

test('modes set to "none" are not offered in HomeKit', async () => {
  const { log } = await start({ modes: { cool: 'none', auto: 'none', heat: 'bogus' } });
  assert.deepEqual(characteristic('Living room', C.TargetHeatingCoolingState).props.validValues, [
    T.OFF,
    T.HEAT,
  ]);
  assert.ok(log.has('warn', 'Ignoring unknown mode "bogus"'));
  await assert.rejects(write('Living room', C.TargetHeatingCoolingState, T.COOL));
});

test('supports several installations and selecting some of them', async () => {
  mock.projects.push({
    id: 202,
    name: 'Holiday home',
    topic: { id: 9002 },
    unit: { id: 9002, mode: '1', is_stop: false, is_online: true },
    zones: [
      { id: 21, name: 'Lounge', status: '03', temperature: 26, setpoint_temperature: 24, humidity: null },
    ],
  });
  const all = await start();
  assert.equal(all.platform.installations.length, 2);
  assert.ok(all.log.has('info', '[Holiday home] Installation "Holiday home": 1 zone(s), mode Cool'));
  assert.equal(await read('Lounge', C.TargetHeatingCoolingState), T.COOL);
  all.api.emit('shutdown');
  all.api.cleanup();

  const some = await start({ installationIds: ['202', '999'] });
  assert.deepEqual(
    some.api.registered.map((a) => a.displayName),
    ['Lounge'],
  );
  assert.ok(some.log.has('warn', 'Installation(s) 999 not found'));
});

test('reuses cached accessories and removes the ones that no longer exist', async () => {
  const homebridge = createHomebridge();
  const uuid = (seed) => hap.uuid.generate(seed);
  const cachedZone = new FakePlatformAccessory('Living room', uuid('homebridge-koolnova:zone:1'));
  const removedZone = new FakePlatformAccessory('Old zone', uuid('homebridge-koolnova:zone:77'));
  const { api } = await start({}, homebridge, [cachedZone, removedZone]);
  assert.deepEqual(
    api.registered.map((a) => a.displayName),
    ['Bedroom', 'Office'],
  );
  assert.deepEqual(
    api.unregistered.map((a) => a.displayName),
    ['Old zone'],
  );
  assert.equal(zoneHandler('Living room').accessory, cachedZone);
});

test('reads the account from a credentials file when it is not in the config', async () => {
  const homebridge = createHomebridge();
  const file = path.join(homebridge.storage, 'koolnova', 'credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ username: mock.username, password: mock.password }), {
    mode: 0o600,
  });
  running = await startPlugin({ apiBaseUrl: mock.baseUrl }, homebridge);
  assert.equal(running.platform.installations.length, 1);
});

test('without credentials it logs a clear error and does not start', async () => {
  running = await startPlugin({ apiBaseUrl: mock.baseUrl });
  assert.equal(running.platform.installations.length, 0);
  assert.ok(running.log.has('error', 'The plugin will not start until it is configured.'));
  assert.equal(running.platform.startTimer, null);
  assert.equal(mock.calls.login + mock.calls.projects, 0);
});

test('wrong credentials are retried later instead of crashing', async () => {
  running = await startPlugin({
    username: mock.username,
    password: 'not-the-password',
    apiBaseUrl: mock.baseUrl,
  });
  assert.equal(running.platform.installations.length, 0);
  assert.ok(running.log.has('error', 'Retrying in 60 s.'));
  assert.ok(running.platform.startTimer);
});

test('wrong credentials are logged without the password', async () => {
  running = await startPlugin({
    username: mock.username,
    password: 'not-the-password',
    apiBaseUrl: mock.baseUrl,
  });
  assert.ok(running.log.has('error', 'check the username and password'));
  assert.ok(!running.log.lines.join('\n').includes('not-the-password'));
});

test('never logs the password or the session tokens', async () => {
  const { log, storage } = await start();
  await write('Living room', C.TargetHeatingCoolingState, T.COOL);
  await poll();
  const tokens = JSON.parse(fs.readFileSync(path.join(storage, 'koolnova', 'tokens.json'), 'utf8'));
  const all = log.lines.join('\n');
  assert.ok(!all.includes(mock.password));
  assert.ok(!all.includes(tokens.access_token));
  assert.ok(!all.includes(tokens.refresh_token));
});

test('changes made outside HomeKit are only logged in debug mode by default', async () => {
  const { log } = await start();
  mock.zone(3).status = '03';
  mock.zone(2).setpoint_temperature = 23;
  mock.projects[0].unit.mode = '1';
  await poll();
  assert.ok(log.has('debug', 'Office: on'));
  assert.ok(!log.has('info', 'Office: on'));
  assert.ok(log.has('debug', 'Bedroom: setpoint 21 → 23 °C'));
  const info = log.lines.filter((l) => l.startsWith('info: '));
  assert.deepEqual(info, [
    'info: Logged in to the Koolnova cloud.',
    'info: Installation "Home": 3 zone(s), mode Radiant floor heating.',
    'info: Added: Living room',
    'info: Added: Bedroom',
    'info: Added: Office',
    'info: Mode: Radiant floor heating → Cool (air conditioning)',
  ]);
});
