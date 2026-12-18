'use strict';

const { PLUGIN_NAME } = require('./settings');

/** UUID seed of the connection sensor of an installation. */
const connectionSensorUuidSeed = (installationId) => `${PLUGIN_NAME}:connection:${installationId}`;

/**
 * Optional contact sensor that opens when there has been no data from Koolnova (the cloud or the
 * control unit) for a while, so that the Home app can send a notification. Closed means connected.
 */
class ConnectionSensor {
  /**
   * @param {object} platform
   * @param {object} accessory
   * @param {() => (number | null)} problemSince Since when there is a problem (ms), or null.
   * @param {object} [installation] The installation, once it has been read.
   */
  constructor(platform, accessory, problemSince, installation = null) {
    this.platform = platform;
    this.accessory = accessory;
    this.problemSince = problemSince;
    this.installation = installation;
    this.open = false;
    const { Characteristic: C, Service: S } = platform.api.hap;
    this.C = C;

    accessory.context.connectionSensor = true;
    if (installation) {
      accessory.context.installationId = installation.id;
    }
    accessory
      .getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Koolnova')
      .setCharacteristic(C.Model, 'Connection sensor')
      .setCharacteristic(C.SerialNumber, `connection-${accessory.context.installationId || 'account'}`);
    this.service =
      accessory.getService(S.ContactSensor) || accessory.addService(S.ContactSensor, accessory.displayName);
    this.service.getCharacteristic(C.ContactSensorState).onGet(() => this.state());
  }

  isProblem() {
    const since = this.problemSince();
    return since !== null && since !== undefined && Date.now() - since >= this.platform.connectionDelayMs;
  }

  state() {
    const { ContactSensorState } = this.C;
    return this.isProblem() ? ContactSensorState.CONTACT_NOT_DETECTED : ContactSensorState.CONTACT_DETECTED;
  }

  update() {
    const open = this.isProblem();
    if (open !== this.open) {
      const minutes = Math.round(this.platform.connectionDelayMs / 60000);
      if (open) {
        this.platform.log.warn(
          `No data from Koolnova for ${minutes} min or more: "${this.accessory.displayName}" is open.`,
        );
      } else {
        this.platform.log.info(`Koolnova is responding again: "${this.accessory.displayName}" is closed.`);
      }
      this.open = open;
    }
    this.service.updateCharacteristic(this.C.ContactSensorState, this.state());
  }
}

module.exports = { ConnectionSensor, connectionSensorUuidSeed };
