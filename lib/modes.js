'use strict';

/**
 * Operating modes of a Koolnova installation (the `mode` field of the installation, shared by
 * all of its zones).
 *
 * Mode 4 has been seen on a real installation and modes 1 and 2 are also used by other integrations;
 * 5 and 6 are inferred from the modes offered by the Koolnova app and from other integrations.
 */
const MODES = Object.freeze({
  1: { name: 'Cool (air conditioning)', family: 'cool' },
  2: { name: 'Heat (hot air)', family: 'heat' },
  4: { name: 'Radiant floor heating', family: 'heat' },
  5: { name: 'Radiant floor cooling + cold air', family: 'cool' },
  6: { name: 'Radiant floor heating + hot air', family: 'heat' },
});

const MODE_VALUES = Object.freeze(Object.keys(MODES));

const DEFAULT_MODE_MAP = Object.freeze({ cool: '1', heat: '4', auto: '6' });

/** Human readable name of a mode value. */
const modeName = (mode) => (MODES[mode] ? MODES[mode].name : `mode ${mode}`);

/** 'heat', 'cool' or null for modes that neither heat nor cool (or are unknown). */
const modeFamily = (mode) => (MODES[mode] ? MODES[mode].family : null);

/**
 * Normalises the `modes` option: { cool, heat, auto } with a mode value or null ("none").
 * Invalid values fall back to the default and are reported through `warn`.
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

/** HomeKit CurrentHeatingCoolingState (tile colour): heating, cooling or off. */
function currentState(zone, installation, Characteristic) {
  const S = Characteristic.CurrentHeatingCoolingState;
  if (!isZoneOn(zone, installation)) {
    return S.OFF;
  }
  const family = modeFamily(installation.mode);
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
