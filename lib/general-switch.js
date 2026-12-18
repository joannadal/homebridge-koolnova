'use strict';

const { PLUGIN_NAME } = require('./settings');

/** UUID seed of the general switch of an installation. */
const generalSwitchUuidSeed = (installationId) => `${PLUGIN_NAME}:general:${installationId}`;

/** Optional switch for the general stop of an installation (on = running, off = stopped). */
class GeneralSwitch {
  constructor(platform, installation, accessory) {
    this.platform = platform;
    this.installation = installation;
    this.accessory = accessory;
    const { Characteristic: C, Service: S } = platform.api.hap;
    this.C = C;

    accessory.context.installationId = installation.id;
    accessory
      .getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Koolnova')
      .setCharacteristic(C.Model, 'Installation')
      .setCharacteristic(C.SerialNumber, `installation-${installation.id}`);

    this.service = accessory.getService(S.Switch) || accessory.addService(S.Switch, accessory.displayName);
    this.service
      .getCharacteristic(C.On)
      .onGet(() => {
        if (installation.isStale()) {
          throw platform.communicationError();
        }
        return !installation.stopped;
      })
      .onSet(async (value) => {
        try {
          await installation.command(`General stop ${value ? 'off' : 'on'} from HomeKit`, () =>
            installation.setStopped(!value),
          );
        } catch {
          throw platform.communicationError();
        }
      });
  }

  update() {
    if (!this.installation.isStale()) {
      this.service.updateCharacteristic(this.C.On, !this.installation.stopped);
    }
  }
}

module.exports = { GeneralSwitch, generalSwitchUuidSeed };
