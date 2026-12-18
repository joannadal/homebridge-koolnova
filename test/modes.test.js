'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hap } = require('./helpers/fake-homebridge');
const modes = require('../lib/modes');

const C = hap.Characteristic;
const T = C.TargetHeatingCoolingState;
const S = C.CurrentHeatingCoolingState;
const map = { heat: '4', cool: '1', auto: '6' };
const on = { on: true };
const off = { on: false };
const installation = (mode, stopped = false) => ({ mode, stopped });

test('mode names and families', () => {
  assert.equal(modes.modeName('4'), 'Radiant floor heating');
  assert.equal(modes.modeName('9'), 'mode 9');
  assert.equal(modes.modeFamily('6'), 'heat');
  assert.equal(modes.modeFamily('5'), 'cool');
  assert.equal(modes.modeFamily('0'), null);
});

test('normaliseModeMap uses defaults, accepts "none" and warns about unknown values', () => {
  const warnings = [];
  assert.deepEqual(modes.normaliseModeMap(undefined), { cool: '1', heat: '4', auto: '6' });
  assert.deepEqual(modes.normaliseModeMap({ heat: 2, cool: 'none', auto: '' }), {
    heat: '2',
    cool: null,
    auto: '6',
  });
  assert.deepEqual(modes.normaliseModeMap({ heat: '7' }, (w) => warnings.push(w)).heat, '4');
  assert.equal(warnings.length, 1);
});

test('targetState maps the configured modes and falls back to the mode family', () => {
  assert.equal(modes.targetState(on, installation('4'), map, C), T.HEAT);
  assert.equal(modes.targetState(on, installation('1'), map, C), T.COOL);
  assert.equal(modes.targetState(on, installation('6'), map, C), T.AUTO);
  assert.equal(modes.targetState(on, installation('2'), map, C), T.HEAT);
  assert.equal(modes.targetState(on, installation('5'), map, C), T.COOL);
  assert.equal(modes.targetState(on, installation('0'), map, C), T.OFF);
});

test('targetState is Off for zones that are off or when the installation is stopped', () => {
  assert.equal(modes.targetState(off, installation('4'), map, C), T.OFF);
  assert.equal(modes.targetState(on, installation('4', true), map, C), T.OFF);
});

test('currentState follows the mode family (tile colour)', () => {
  assert.equal(modes.currentState(on, installation('6'), C), S.HEAT);
  assert.equal(modes.currentState(on, installation('1'), C), S.COOL);
  assert.equal(modes.currentState(off, installation('1'), C), S.OFF);
  assert.equal(modes.currentState(on, installation('1', true), C), S.OFF);
  assert.equal(modes.currentState(on, installation('0'), C), S.OFF);
});

test('modeForState returns the configured Koolnova mode', () => {
  assert.equal(modes.modeForState(T.HEAT, map, C), '4');
  assert.equal(modes.modeForState(T.COOL, map, C), '1');
  assert.equal(modes.modeForState(T.AUTO, map, C), '6');
  assert.equal(modes.modeForState(T.OFF, map, C), null);
  assert.equal(modes.modeForState(T.COOL, { ...map, cool: null }, C), null);
});

test('homeKitName removes what HomeKit does not accept in names', () => {
  assert.equal(modes.homeKitName('Radiant floor + hot air'), 'Radiant floor and hot air');
  assert.equal(modes.homeKitName('  ☀ Summer! '), 'Summer');
  assert.equal(modes.homeKitName("Marti's room (2)"), "Marti's room 2");
  assert.equal(modes.homeKitName('Habitación Martí'), 'Habitación Martí');
});

test('enabledModes reads the TopicModes setting of the installation', () => {
  const config = (value) => [
    { key: 'AllowEco', value: 'false' },
    { key: 'TopicModes', value },
  ];
  assert.deepEqual(modes.enabledModes(config('01101010')), ['1', '2', '4', '6']);
  assert.deepEqual(modes.enabledModes(config('00001000')), ['4']);
  assert.equal(modes.enabledModes(config('garbage')), null);
  assert.equal(modes.enabledModes([]), null);
  assert.equal(modes.enabledModes(undefined), null);
});
