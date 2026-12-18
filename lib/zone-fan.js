'use strict';

const { AUTO_SPEED, MANUAL_SPEEDS, speedName, usesAir, isZoneOn } = require('./modes');

/**
 * Fan speed control of a zone, as a fan service of the zone's accessory (linked to its
 * thermostat): low, medium and high as a three-step speed, and auto as the fan's automatic mode.
 * Turning the fan on or off turns the zone on or off, like the thermostat.
 */
class ZoneFan {
  constructor(zoneAccessory, service) {
    this.zoneAccessory = zoneAccessory;
    this.platform = zoneAccessory.platform;
    this.installation = zoneAccessory.installation;
    this.service = service;
    const C = this.platform.api.hap.Characteristic;
    this.C = C;
    const zone = zoneAccessory.zone;
    this.lastManual = zone && MANUAL_SPEEDS.includes(zone.speed) ? zone.speed : '2';

    service
      .getCharacteristic(C.Active)
      .onGet(() => zoneAccessory.read(() => this.active()))
      .onSet((value) => this.setActive(value));
    service
      .getCharacteristic(C.CurrentFanState)
      .onGet(() => zoneAccessory.read(() => this.currentFanState()));
    service
      .getCharacteristic(C.TargetFanState)
      .onGet(() => zoneAccessory.read(() => this.targetFanState()))
      .onSet((value) => this.setSpeed(value === C.TargetFanState.AUTO ? AUTO_SPEED : this.lastManual));
    service
      .getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 3, minStep: 1 })
      .onGet(() => zoneAccessory.read(() => this.rotationSpeed()))
      .onSet((value) => {
        const level = Math.round(Number(value));
        if (level >= 1 && level <= 3) {
          return this.setSpeed(String(level));
        }
      });
  }

  get zone() {
    return this.zoneAccessory.zone;
  }

  active() {
    const { Active } = this.C;
    return isZoneOn(this.zone, this.installation) ? Active.ACTIVE : Active.INACTIVE;
  }

  currentFanState() {
    const { CurrentFanState } = this.C;
    if (!isZoneOn(this.zone, this.installation)) {
      return CurrentFanState.INACTIVE;
    }
    return usesAir(this.installation.mode) ? CurrentFanState.BLOWING_AIR : CurrentFanState.IDLE;
  }

  targetFanState() {
    const { TargetFanState } = this.C;
    return this.zone.speed === AUTO_SPEED ? TargetFanState.AUTO : TargetFanState.MANUAL;
  }

  rotationSpeed() {
    const speed = this.zone.speed;
    return Number(MANUAL_SPEEDS.includes(speed) ? speed : this.lastManual);
  }

  async setActive(value) {
    const zone = this.zone;
    if (!zone) {
      throw this.platform.communicationError();
    }
    const on = value === this.C.Active.ACTIVE;
    if (on === isZoneOn(zone, this.installation)) {
      return;
    }
    const installation = this.installation;
    return this.zoneAccessory.run(
      `${zone.name}: turned ${on ? 'on' : 'off'} from HomeKit (fan)`,
      async () => {
        if (on) {
          await installation.setStopped(false);
        }
        await installation.setZoneOn(zone, on);
      },
    );
  }

  async setSpeed(speed) {
    const zone = this.zone;
    if (!zone) {
      throw this.platform.communicationError();
    }
    if (MANUAL_SPEEDS.includes(speed)) {
      this.lastManual = speed;
    }
    if (zone.speed === speed) {
      return;
    }
    return this.zoneAccessory.run(`${zone.name}: fan speed ${speedName(speed)} from HomeKit`, () =>
      this.installation.setZoneSpeed(zone, speed),
    );
  }

  update() {
    const zone = this.zone;
    if (!zone) {
      return;
    }
    if (MANUAL_SPEEDS.includes(zone.speed)) {
      this.lastManual = zone.speed;
    }
    const { C } = this;
    this.service.updateCharacteristic(C.Active, this.active());
    this.service.updateCharacteristic(C.CurrentFanState, this.currentFanState());
    this.service.updateCharacteristic(C.TargetFanState, this.targetFanState());
    this.service.updateCharacteristic(C.RotationSpeed, this.rotationSpeed());
  }
}

module.exports = { ZoneFan };
