'use strict';

const { PLUGIN_NAME, MIN_TEMP, MAX_TEMP, TEMP_STEP } = require('./settings');
const modes = require('./modes');
const { ZoneFan } = require('./zone-fan');

const clampTemperature = (value) =>
  Math.min(MAX_TEMP, Math.max(MIN_TEMP, Math.round(Number(value) / TEMP_STEP) * TEMP_STEP));

/** UUID seed of a zone accessory (kept stable so that HomeKit keeps rooms and automations). */
const zoneUuidSeed = (zoneId) => `${PLUGIN_NAME}:zone:${zoneId}`;

/** A Koolnova zone published as a HomeKit thermostat. */
class ZoneAccessory {
  constructor(platform, installation, zone, accessory) {
    this.platform = platform;
    this.installation = installation;
    this.zoneId = zone.id;
    this.accessory = accessory;
    const { Characteristic: C, Service: S } = platform.api.hap;
    this.C = C;

    accessory.context.zoneId = zone.id;
    accessory.context.installationId = installation.id;
    accessory
      .getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Koolnova')
      .setCharacteristic(C.Model, 'Zone')
      .setCharacteristic(C.SerialNumber, `zone-${zone.id}`);

    this.service = accessory.getService(S.Thermostat) || accessory.addService(S.Thermostat, zone.name);

    const T = C.TargetHeatingCoolingState;
    const modeMap = platform.modeMap;
    const validValues = [T.OFF];
    if (modeMap.heat) {
      validValues.push(T.HEAT);
    }
    if (modeMap.cool) {
      validValues.push(T.COOL);
    }
    if (modeMap.auto) {
      validValues.push(T.AUTO);
    }
    this.service
      .getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({ validValues })
      .onGet(() => this.read((z, i) => modes.targetState(z, i, modeMap, C)))
      .onSet((value) => this.setTargetState(value));

    this.service
      .getCharacteristic(C.CurrentHeatingCoolingState)
      .onGet(() => this.read((z, i) => modes.currentState(z, i, C, platform.tileColour)));

    // Give the characteristic a valid value before narrowing its range (the HAP default is 10 °C).
    const target = this.service.getCharacteristic(C.TargetTemperature);
    target.value = clampTemperature(zone.setpoint ?? 21);
    target
      .setProps({ minValue: MIN_TEMP, maxValue: MAX_TEMP, minStep: TEMP_STEP })
      .onGet(() => this.read((z) => clampTemperature(z.setpoint ?? target.value)))
      .onSet((value) => this.setTargetTemperature(value));

    const current = this.service.getCharacteristic(C.CurrentTemperature);
    current
      .setProps({ minValue: -10, maxValue: 60, minStep: 0.1 })
      .onGet(() => this.read((z) => z.temperature ?? current.value ?? 0));

    this.service
      .getCharacteristic(C.TemperatureDisplayUnits)
      .setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS);

    // Koolnova zones have a single setpoint in every mode: no temperature range in Auto.
    for (const characteristic of [C.CoolingThresholdTemperature, C.HeatingThresholdTemperature]) {
      if (this.service.testCharacteristic(characteristic)) {
        this.service.removeCharacteristic(this.service.getCharacteristic(characteristic));
      }
    }

    if (zone.humidity !== null) {
      this.service
        .getCharacteristic(C.CurrentRelativeHumidity)
        .onGet(() => this.read((z) => z.humidity ?? 0));
    } else if (this.service.testCharacteristic(C.CurrentRelativeHumidity)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(C.CurrentRelativeHumidity));
    }

    // Optional temperature sensor: the Home app only offers sensors as automation triggers.
    const existingSensor = accessory.getServiceById(S.TemperatureSensor, 'temperature');
    if (platform.temperatureSensors) {
      this.sensor =
        existingSensor ||
        accessory.addService(S.TemperatureSensor, `${zone.name} temperature`, 'temperature');
      this.sensor
        .getCharacteristic(C.CurrentTemperature)
        .setProps({ minValue: -10, maxValue: 60, minStep: 0.1 })
        .onGet(() => this.read((z) => z.temperature ?? current.value ?? 0));
      this.sensor.getCharacteristic(C.StatusActive).onGet(() => !this.installation.isStale());
      this.service.addLinkedService(this.sensor);
    } else if (existingSensor) {
      accessory.removeService(existingSensor);
    }

    // Optional fan speed control of the zone.
    const existingFan = accessory.getServiceById(S.Fanv2, 'fan');
    if (platform.fanSpeed) {
      const fanService = existingFan || accessory.addService(S.Fanv2, `${zone.name} fan`, 'fan');
      this.service.addLinkedService(fanService);
      this.fan = new ZoneFan(this, fanService);
    } else if (existingFan) {
      accessory.removeService(existingFan);
    }
  }

  get zone() {
    return this.installation.zones.get(this.zoneId);
  }

  read(getter) {
    const zone = this.zone;
    if (!zone || this.installation.isStale()) {
      throw this.platform.communicationError();
    }
    return getter(zone, this.installation);
  }

  /** Pushes the current state to HomeKit (only changed values generate notifications). */
  update() {
    const { C } = this;
    const zone = this.zone;
    if (!zone) {
      return;
    }
    if (this.installation.isStale()) {
      this.service.updateCharacteristic(C.CurrentTemperature, this.platform.communicationError());
      if (this.sensor) {
        this.sensor.updateCharacteristic(C.StatusActive, false);
        this.sensor.updateCharacteristic(C.CurrentTemperature, this.platform.communicationError());
      }
      return;
    }
    const installation = this.installation;
    const modeMap = this.platform.modeMap;
    this.service.updateCharacteristic(
      C.TargetHeatingCoolingState,
      modes.targetState(zone, installation, modeMap, C),
    );
    this.service.updateCharacteristic(
      C.CurrentHeatingCoolingState,
      modes.currentState(zone, installation, C, this.platform.tileColour),
    );
    if (zone.setpoint !== null) {
      this.service.updateCharacteristic(C.TargetTemperature, clampTemperature(zone.setpoint));
    }
    if (zone.temperature !== null) {
      this.service.updateCharacteristic(C.CurrentTemperature, zone.temperature);
      if (this.sensor) {
        this.sensor.updateCharacteristic(C.CurrentTemperature, zone.temperature);
      }
    }
    if (this.sensor) {
      this.sensor.updateCharacteristic(C.StatusActive, true);
    }
    if (this.fan) {
      this.fan.update();
    }
    if (zone.humidity !== null && this.service.testCharacteristic(C.CurrentRelativeHumidity)) {
      this.service.updateCharacteristic(C.CurrentRelativeHumidity, zone.humidity);
    }
  }

  async setTargetState(value) {
    const zone = this.zone;
    if (!zone) {
      throw this.platform.communicationError();
    }
    const installation = this.installation;
    if (value === this.C.TargetHeatingCoolingState.OFF) {
      return this.run(`${zone.name}: turned off from HomeKit`, () => installation.setZoneOn(zone, false));
    }
    const mode = modes.modeForState(value, this.platform.modeMap, this.C);
    if (!mode) {
      throw this.platform.invalidValueError();
    }
    const changesMode = installation.mode !== mode;
    const description =
      `${zone.name}: ${modes.modeName(mode)} from HomeKit` +
      (changesMode ? ' (the mode is shared by every zone of the installation)' : '');
    return this.run(description, async () => {
      await installation.setStopped(false);
      await installation.setZoneOn(zone, true);
      await installation.setMode(mode);
    });
  }

  async setTargetTemperature(value) {
    const zone = this.zone;
    if (!zone) {
      throw this.platform.communicationError();
    }
    const setpoint = clampTemperature(value);
    if (zone.setpoint === setpoint) {
      return;
    }
    return this.run(`${zone.name}: setpoint ${setpoint} °C from HomeKit`, () =>
      this.installation.setZoneSetpoint(zone, setpoint),
    );
  }

  async run(description, task) {
    try {
      await this.installation.command(description, task);
    } catch {
      throw this.platform.communicationError();
    }
  }
}

module.exports = { ZoneAccessory, clampTemperature, zoneUuidSeed };
