'use strict';

/**
 * Operating modes of a Koolnova installation (the `mode` field of the installation, shared by
 * all of its zones).
 *
 * Mode 4 has been seen on a real installation and modes 1 and 2 are also used by other integrations;
 * 5 and 6 are inferred from the modes offered by the Koolnova app and from other integrations.
 */
const MODES = Object.freeze({
  1: { name: 'Cool (air conditioning)', switchName: 'Air conditioning', family: 'cool', air: true },
  2: { name: 'Heat (hot air)', switchName: 'Hot air heating', family: 'heat', air: true },
  4: { name: 'Radiant floor heating', switchName: 'Radiant floor heating', family: 'heat', air: false },
  5: {
    name: 'Radiant floor cooling + cold air',
    switchName: 'Floor cooling and cold air',
    family: 'cool',
    air: true,
  },
  6: {
    name: 'Radiant floor heating + hot air',
    switchName: 'Floor heating and hot air',
    family: 'heat',
    air: true,
  },
});

/** Fan speeds (the `speed` field of each zone). */
const SPEEDS = Object.freeze({ 1: 'low', 2: 'medium', 3: 'high', 4: 'auto' });
const AUTO_SPEED = '4';
const MANUAL_SPEEDS = Object.freeze(['1', '2', '3']);

/** What the thermostat's mode menu does: choose the Koolnova mode, or only turn the zone on and off. */
const THERMOSTAT_CONTROL = Object.freeze({ MODES: 'modes', ON_OFF: 'onOff' });

/** How the tile colour (CurrentHeatingCoolingState) is decided. */
const TILE_COLOUR = Object.freeze({ MODE: 'mode', DEMAND: 'demand' });

const MODE_VALUES = Object.freeze(Object.keys(MODES));

const DEFAULT_MODE_MAP = Object.freeze({ cool: '1', heat: '4', auto: '6' });

/** Human readable name of a mode value. */
const modeName = (mode) => (MODES[mode] ? MODES[mode].name : `mode ${mode}`);

/** Name of the HomeKit switch of a mode (HomeKit names cannot contain symbols such as "+"). */
const modeSwitchName = (mode) => (MODES[mode] ? MODES[mode].switchName : `Mode ${mode}`);

/**
 * Makes a name acceptable to HomeKit: letters, numbers, spaces, apostrophes, dots, commas and dashes,
 * starting and ending with a letter or number.
 */
const homeKitName = (name) =>
  String(name)
    .replace(/\+/g, ' and ')
    .replace(/[^\p{L}\p{N} '.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** 'heat', 'cool' or null for modes that neither heat nor cool (or are unknown). */
const modeFamily = (mode) => (MODES[mode] ? MODES[mode].family : null);

/**
 * Modes enabled in the installation, from its `TopicModes` setting: a string of 0s and 1s where the
 * character at position N tells whether mode N is enabled (for example "01101010": 1, 2, 4 and 6).
 * Returns null when the setting is missing or unreadable (all modes are then offered).
 */
function enabledModes(configurations) {
  const setting = (Array.isArray(configurations) ? configurations : []).find(
    (c) => c && c.key === 'TopicModes',
  );
  const value = setting ? String(setting.value) : '';
  if (!/^[01]{7,}$/.test(value)) {
    return null;
  }
  return MODE_VALUES.filter((mode) => value[Number(mode)] === '1');
}

/** Whether a mode blows air (so that the fan speed matters). */
const usesAir = (mode) => Boolean(MODES[mode] && MODES[mode].air);

/** Human readable name of a fan speed value. */
const speedName = (speed) => (SPEEDS[speed] ? SPEEDS[speed] : `speed ${speed}`);

/**
 * Normalises the `modes` option: { cool, heat, auto } with a mode value or null ("none").
 * Invalid values fall back to the default and are reported through `warn`.
 *
 * @param {Record<string, unknown> | undefined} config The `modes` option.
 * @param {(message: string) => void} [warn]
 */
function normaliseModeMap(config, warn = () => {}) {
  const out = {};
  for (const key of Object.keys(DEFAULT_MODE_MAP)) {
    const raw = config ? config[key] : undefined;
    if (raw === undefined || raw === null || raw === '') {
      out[key] = DEFAULT_MODE_MAP[key];
    } else if (raw === 'none') {
      out[key] = null;
    } else if (MODE_VALUES.includes(String(raw))) {
      out[key] = String(raw);
    } else {
      warn(`Ignoring unknown mode "${raw}" for "${key}"; using ${DEFAULT_MODE_MAP[key]}.`);
      out[key] = DEFAULT_MODE_MAP[key];
    }
  }
  return out;
}

/** Whether a zone is running: switched on and the installation not stopped. */
const isZoneOn = (zone, installation) => Boolean(zone && zone.on && installation && !installation.stopped);

/** HomeKit TargetHeatingCoolingState for a zone. */
function targetState(zone, installation, modeMap, Characteristic) {
  const T = Characteristic.TargetHeatingCoolingState;
  if (!isZoneOn(zone, installation)) {
    return T.OFF;
  }
  const mode = installation.mode;
  if (modeMap.heat && mode === modeMap.heat) {
    return T.HEAT;
  }
  if (modeMap.cool && mode === modeMap.cool) {
    return T.COOL;
  }
  if (modeMap.auto && mode === modeMap.auto) {
    return T.AUTO;
  }
  const family = modeFamily(mode);
  return family === 'heat' ? T.HEAT : family === 'cool' ? T.COOL : T.OFF;
}

/**
 * HomeKit CurrentHeatingCoolingState (tile colour): heating, cooling or off.
 * With tileColour 'mode', a running zone heats or cools according to the mode of the installation.
 * With 'demand', only while its temperature is below (heating) or above (cooling) its setpoint.
 *
 * @param {'mode' | 'demand'} [tileColour]
 */
function currentState(zone, installation, Characteristic, tileColour = TILE_COLOUR.MODE) {
  const S = Characteristic.CurrentHeatingCoolingState;
  if (!isZoneOn(zone, installation)) {
    return S.OFF;
  }
  const family = modeFamily(installation.mode);
  const known = typeof zone.temperature === 'number' && typeof zone.setpoint === 'number';
  if (tileColour === TILE_COLOUR.DEMAND && known) {
    if (family === 'heat') {
      return zone.temperature < zone.setpoint ? S.HEAT : S.OFF;
    }
    if (family === 'cool') {
      return zone.temperature > zone.setpoint ? S.COOL : S.OFF;
    }
  }
  return family === 'heat' ? S.HEAT : family === 'cool' ? S.COOL : S.OFF;
}

/**
 * With on/off control, the HomeKit state that means "on" for the mode of the installation: Heat for
 * heating modes, Cool for cooling modes and Auto for any other.
 */
function onState(mode, Characteristic) {
  const T = Characteristic.TargetHeatingCoolingState;
  const family = modeFamily(mode);
  return family === 'heat' ? T.HEAT : family === 'cool' ? T.COOL : T.AUTO;
}

/** TargetHeatingCoolingState of a zone with on/off control. */
function onOffTargetState(zone, installation, Characteristic) {
  return isZoneOn(zone, installation)
    ? onState(installation.mode, Characteristic)
    : Characteristic.TargetHeatingCoolingState.OFF;
}

/** Koolnova mode for a HomeKit TargetHeatingCoolingState, or null if there is none. */
function modeForState(state, modeMap, Characteristic) {
  const T = Characteristic.TargetHeatingCoolingState;
  switch (state) {
    case T.HEAT:
      return modeMap.heat;
    case T.COOL:
      return modeMap.cool;
    case T.AUTO:
      return modeMap.auto;
    default:
      return null;
  }
}

module.exports = {
  MODES,
  SPEEDS,
  AUTO_SPEED,
  MANUAL_SPEEDS,
  TILE_COLOUR,
  THERMOSTAT_CONTROL,
  modeSwitchName,
  homeKitName,
  onState,
  onOffTargetState,
  usesAir,
  enabledModes,
  speedName,
  MODE_VALUES,
  DEFAULT_MODE_MAP,
  modeName,
  modeFamily,
  normaliseModeMap,
  isZoneOn,
  targetState,
  currentState,
  modeForState,
};
