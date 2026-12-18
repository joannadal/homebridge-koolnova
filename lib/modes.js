'use strict';

/**
 * Operating modes of a Koolnova installation (the `mode` field of the installation, shared by
 * all of its zones).
 *
 * Mode 4 has been seen on a real installation and modes 1 and 2 are also used by other integrations;
 * 5 and 6 are inferred from the modes offered by the Koolnova app and from other integrations.
 */
const MODES = Object.freeze({
  1: { name: 'Cool (air conditioning)', family: 'cool', air: true },
  2: { name: 'Heat (hot air)', family: 'heat', air: true },
  4: { name: 'Radiant floor heating', family: 'heat', air: false },
  5: { name: 'Radiant floor cooling + cold air', family: 'cool', air: true },
  6: { name: 'Radiant floor heating + hot air', family: 'heat', air: true },
});

/** Fan speeds (the `speed` field of each zone). */
const SPEEDS = Object.freeze({ 1: 'low', 2: 'medium', 3: 'high', 4: 'auto' });
const AUTO_SPEED = '4';
const MANUAL_SPEEDS = Object.freeze(['1', '2', '3']);

/** How the tile colour (CurrentHeatingCoolingState) is decided. */
const TILE_COLOUR = Object.freeze({ MODE: 'mode', DEMAND: 'demand' });

const MODE_VALUES = Object.freeze(Object.keys(MODES));

const DEFAULT_MODE_MAP = Object.freeze({ cool: '1', heat: '4', auto: '6' });

/** Human readable name of a mode value. */
const modeName = (mode) => (MODES[mode] ? MODES[mode].name : `mode ${mode}`);

/** 'heat', 'cool' or null for modes that neither heat nor cool (or are unknown). */
const modeFamily = (mode) => (MODES[mode] ? MODES[mode].family : null);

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
  usesAir,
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
