'use strict';

const { PLUGIN_NAME } = require('./settings');

/** UUID seed of the connection sensor of an installation. */
const connectionSensorUuidSeed = (installationId) => `${PLUGIN_NAME}:connection:${installationId}`;

/**
 * Optional contact sensor that opens when there has been no data from Koolnova (the cloud or the
 * control unit) for a while, or when the room temperatures are frozen (with frozenDataHours), so that the
 * Home app can send a notification. Closed means that everything is fine.
 */
class ConnectionSensor {
  /**
   * @param {any} platform
   * @param {any} accessory
   * @param {() => ({reason: string, since: number, immediate?: boolean} | null)} problem The current
   *   problem, or null.
   * @param {any} [installation] The installation, once it has been read.
   */
  constructor(platform, accessory, problem, installation = null) {
    this.platform = platform;
    this.accessory = accessory;
    this.problem = problem;
    this.installation = installation;
    this.open = false;
    this.openReason = null;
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

  /** The problem that opens the sensor, or null. */
  openingProblem() {
    const problem = this.problem();
    if (!problem) {
      return null;
    }
    return problem.immediate || Date.now() - problem.since >= this.platform.connectionDelayMs
      ? problem
      : null;
  }

  state() {
    const { ContactSensorState } = this.C;
    return this.openingProblem()
      ? ContactSensorState.CONTACT_NOT_DETECTED
      : ContactSensorState.CONTACT_DETECTED;
  }

  update() {
    const problem = this.openingProblem();
    const open = Boolean(problem);
    const reason = problem ? problem.reason : null;
    if (open !== this.open || reason !== this.openReason) {
      const name = this.accessory.displayName;
      if (problem && problem.reason === 'frozen') {
        this.platform.log.warn(`The room temperatures look frozen: "${name}" is open.`);
      } else if (problem) {
        const minutes = Math.round(this.platform.connectionDelayMs / 60000);
        this.platform.log.warn(`No data from Koolnova for ${minutes} min or more: "${name}" is open.`);
      } else if (this.openReason === 'frozen') {
        this.platform.log.info(`The room temperatures are changing again: "${name}" is closed.`);
      } else {
        this.platform.log.info(`Koolnova is responding again: "${name}" is closed.`);
      }
      this.open = open;
      this.openReason = reason;
    }
    this.service.updateCharacteristic(this.C.ContactSensorState, this.state());
  }
}

module.exports = { ConnectionSensor, connectionSensorUuidSeed };
