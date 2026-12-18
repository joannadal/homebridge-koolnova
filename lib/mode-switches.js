'use strict';

const { PLUGIN_NAME } = require('./settings');
const { MODE_VALUES, modeName, modeSwitchName, homeKitName } = require('./modes');
const { namedService } = require('./zone-accessory');

/** UUID seed of the mode switches of an installation. */
const modeSwitchesUuidSeed = (installationId) => `${PLUGIN_NAME}:modes:${installationId}`;

/**
 * Optional accessory with one switch per Koolnova mode, only one of them on: the mode of the
 * installation (shared by all its zones). Turning a switch on changes the mode; the switch of the
 * current mode cannot be turned off (the installation always has a mode).
 */
class ModeSwitches {
  constructor(platform, installation, accessory, { modes = MODE_VALUES, names = {} } = {}) {
    this.platform = platform;
    this.installation = installation;
    this.accessory = accessory;
    const { Characteristic: C, Service: S } = platform.api.hap;
    this.C = C;

    accessory.context.installationId = installation.id;
    accessory
      .getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Koolnova')
      .setCharacteristic(C.Model, 'Mode')
      .setCharacteristic(C.SerialNumber, `modes-${installation.id}`);

    this.configuredModes = modes;
    this.names = names;
    this.switches = new Map(); // mode -> service
    this.syncSwitches();
  }

  /** Modes with a switch: the configured ones that are enabled in the installation. */
  wantedModes() {
    return this.configuredModes.filter((mode) => this.installation.availableModes.includes(mode));
  }

  /** Adds and removes switches to follow the modes enabled in Koolnova. Returns whether anything changed. */
  syncSwitches() {
    const { Characteristic: C, Service: S } = this.platform.api.hap;
    const wanted = this.wantedModes();
    if (this.switches.size > 0 && wanted.join() === [...this.switches.keys()].join()) {
      return false;
    }
    this.switches.clear();
    for (const mode of wanted) {
      const subtype = `mode-${mode}`;
      const fallback = modeSwitchName(mode);
      const service =
        this.accessory.getServiceById(S.Switch, subtype) ||
        namedService(
          this.accessory,
          S.Switch,
          homeKitName(this.names[mode] || fallback) || fallback,
          subtype,
          C,
        );
      service
        .getCharacteristic(C.On)
        .onGet(() => {
          if (this.installation.isStale()) {
            throw this.platform.communicationError();
          }
          return this.installation.mode === mode;
        })
        .onSet((value) => this.set(mode, value));
      this.switches.set(mode, service);
    }
    // Switches of modes that are no longer offered.
    for (const service of [...this.accessory.services]) {
      if (
        service.UUID === S.Switch.UUID &&
        !this.switches.has(String(service.subtype).replace('mode-', ''))
      ) {
        this.accessory.removeService(service);
      }
    }
    return true;
  }

  async set(mode, on) {
    const installation = this.installation;
    if (!on) {
      if (installation.mode === mode) {
        // The installation always has a mode: turn the switch back on.
        setTimeout(() => this.update(), 100);
      }
      return;
    }
    if (installation.mode === mode) {
      return;
    }
    try {
      await installation.command(`Mode ${modeName(mode)} from HomeKit`, () => installation.setMode(mode));
    } catch {
      throw this.platform.communicationError();
    }
  }

  update() {
    if (this.installation.isStale()) {
      return;
    }
    if (this.syncSwitches()) {
      this.platform.api.updatePlatformAccessories([this.accessory]);
    }
    for (const [mode, service] of this.switches) {
      service.updateCharacteristic(this.C.On, this.installation.mode === mode);
    }
  }
}

module.exports = { ModeSwitches, modeSwitchesUuidSeed };
