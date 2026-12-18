'use strict';

const { PLUGIN_NAME } = require('./settings');
const { AUTO_SPEED, MANUAL_SPEEDS, speedName, usesAir } = require('./modes');

/** UUID seed of the fan accessory of an installation. */
const fanUuidSeed = (installationId) => `${PLUGIN_NAME}:fan:${installationId}`;

/**
 * Optional fan accessory for the fan speed of an installation (shared by all its zones): low,
 * medium and high as a three-step speed, and auto as the fan's automatic mode. The fan cannot be
 * turned off on its own: it runs whenever the installation runs a mode that blows air.
 */
class FanAccessory {
  constructor(platform, installation, accessory) {
    this.platform = platform;
    this.installation = installation;
    this.accessory = accessory;
    const { Characteristic: C, Service: S } = platform.api.hap;
    this.C = C;
    this.lastManual = MANUAL_SPEEDS.includes(installation.speed) ? installation.speed : '2';

    accessory.context.installationId = installation.id;
    accessory
      .getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Koolnova')
      .setCharacteristic(C.Model, 'Fan')
      .setCharacteristic(C.SerialNumber, `fan-${installation.id}`);

    this.service = accessory.getService(S.Fanv2) || accessory.addService(S.Fanv2, accessory.displayName);

    this.service
      .getCharacteristic(C.Active)
      .onGet(() => this.read(() => this.active()))
      .onSet((value) => {
        // The fan follows the installation: it cannot be switched on or off by itself.
        if (value !== this.active()) {
          this.platform.log.debug(`${installation.prefix}The fan cannot be turned on or off on its own.`);
          setTimeout(() => this.update(), 100);
          throw new platform.api.hap.HapStatusError(platform.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
      });

    this.service.getCharacteristic(C.CurrentFanState).onGet(() => this.read(() => this.currentFanState()));

    this.service
      .getCharacteristic(C.TargetFanState)
      .onGet(() => this.read(() => this.targetFanState()))
      .onSet((value) => this.setSpeed(value === C.TargetFanState.AUTO ? AUTO_SPEED : this.lastManual));

    this.service
      .getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 3, minStep: 1 })
      .onGet(() => this.read(() => this.rotationSpeed()))
      .onSet((value) => {
        const level = Math.round(Number(value));
        if (level >= 1 && level <= 3) {
          return this.setSpeed(String(level));
        }
      });
  }

  read(getter) {
    if (this.installation.isStale()) {
      throw this.platform.communicationError();
    }
    return getter();
  }

  active() {
    const { Active } = this.C;
    return this.installation.isRunning() ? Active.ACTIVE : Active.INACTIVE;
  }

  currentFanState() {
    const { CurrentFanState } = this.C;
    if (!this.installation.isRunning()) {
      return CurrentFanState.INACTIVE;
    }
    return usesAir(this.installation.mode) ? CurrentFanState.BLOWING_AIR : CurrentFanState.IDLE;
  }

  targetFanState() {
    const { TargetFanState } = this.C;
    return this.installation.speed === AUTO_SPEED ? TargetFanState.AUTO : TargetFanState.MANUAL;
  }

  rotationSpeed() {
    const speed = this.installation.speed;
    return Number(MANUAL_SPEEDS.includes(speed) ? speed : this.lastManual);
  }

  async setSpeed(speed) {
    if (MANUAL_SPEEDS.includes(speed)) {
      this.lastManual = speed;
    }
    if (this.installation.speed === speed) {
      return;
    }
    try {
      await this.installation.command(`Fan speed ${speedName(speed)} from HomeKit`, () =>
        this.installation.setSpeed(speed),
      );
    } catch {
      throw this.platform.communicationError();
    }
  }

  update() {
    if (this.installation.isStale()) {
      return;
    }
    if (MANUAL_SPEEDS.includes(this.installation.speed)) {
      this.lastManual = this.installation.speed;
    }
    const { C } = this;
    this.service.updateCharacteristic(C.Active, this.active());
    this.service.updateCharacteristic(C.CurrentFanState, this.currentFanState());
    this.service.updateCharacteristic(C.TargetFanState, this.targetFanState());
    this.service.updateCharacteristic(C.RotationSpeed, this.rotationSpeed());
  }
}

module.exports = { FanAccessory, fanUuidSeed };
