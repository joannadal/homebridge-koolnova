'use strict';

const { PLUGIN_NAME, MIN_TEMP, MAX_TEMP, TEMP_STEP } = require('./settings');
const modes = require('./modes');
const { ZoneFan } = require('./zone-fan');

const clampTemperature = (value) =>
  Math.min(MAX_TEMP, Math.max(MIN_TEMP, Math.round(Number(value) / TEMP_STEP) * TEMP_STEP));

/**
 * Adds a service with a visible name. Without ConfiguredName, the Home app shows the services of an
 * accessory with several services as "Switch 1", "Switch 2"… It is only set on creation, so that a
 * name changed in the Home app is kept.
 */
function namedService(accessory, Service, name, subtype, Characteristic) {
  const service = accessory.addService(Service, name, subtype);
  service.addOptionalCharacteristic(Characteristic.ConfiguredName);
  service.setCharacteristic(Characteristic.ConfiguredName, name);
  return service;
}

/** UUID seed of a zone accessory (kept stable so that HomeKit keeps rooms and automations). */
const zoneUuidSeed = (zoneId) => `${PLUGIN_NAME}:zone:${zoneId}`;

/**
 * A Koolnova zone published as a HomeKit thermostat. The zone may be a placeholder (`missing`) for a cached zone
 * that is missing from Koolnova's answer at startup: its accessory is kept, reporting "No Response", until the
 * zone is back (the platform then sets the accessory up again) or is removed.
 */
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

    // With on/off control, the mode menu offers Off and Auto, which means on in the mode of the
    // installation (chosen with the mode switches). Each control style uses its own thermostat service
    // (subtype), because the Home app keeps the menu options of a service it already knows.
    this.onOff = platform.thermostatControl === modes.THERMOSTAT_CONTROL.ON_OFF;
    const subtype = this.onOff ? 'on-off' : undefined;
    const thermostats = accessory.services.filter((s) => s.UUID === S.Thermostat.UUID);
    this.service = thermostats.find((s) => (s.subtype || undefined) === subtype);
    for (const old of thermostats.filter((s) => s !== this.service)) {
      accessory.removeService(old);
    }
    if (!this.service) {
      this.service = subtype
        ? accessory.addService(S.Thermostat, zone.name, subtype)
        : accessory.addService(S.Thermostat, zone.name);
    }
    const validValues = this.validStates();
    const targetState = this.service.getCharacteristic(C.TargetHeatingCoolingState);
    targetState.value = this.targetState(zone);
    targetState
      .setProps({ validValues })
      .onGet(() => this.read((z) => this.targetState(z)))
      .onSet((value) => this.setTargetState(value));
    if (this.onOff) {
      // A tap on the thermostat tile turns it on with the "on" mode the Home app remembers, which can be
      // Heat or Cool. HAP would reject them (they are not in the menu) and the Home app would show
      // "No Response": accept them as Auto, that is, as "on".
      const T = C.TargetHeatingCoolingState;
      const validate = targetState['validateClientSuppliedValue'];
      if (typeof validate === 'function') {
        targetState['validateClientSuppliedValue'] = (value) =>
          value === T.HEAT || value === T.COOL ? T.AUTO : validate.call(targetState, value);
      } else if (!platform.warnedTileToggle) {
        platform.warnedTileToggle = true;
        platform.log.warn(
          'This version of Homebridge does not let the plugin accept Heat or Cool from the Home app: turning a ' +
            'thermostat on with a tap on its tile may show "No Response". Use its mode menu (Auto) instead, ' +
            'and please report it at https://github.com/joannadal/homebridge-koolnova/issues.',
        );
      }
    }

    this.service
      .getCharacteristic(C.CurrentHeatingCoolingState)
      .onGet(() => this.read((z, i) => modes.currentState(z, i, C, platform.tileColour)));

    // Give the characteristic a valid value before narrowing its range (the HAP default is 10 °C).
    const target = this.service.getCharacteristic(C.TargetTemperature);
    target.value = clampTemperature(zone.setpoint ?? (zone.missing ? target.value : null) ?? 21);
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

    // A missing zone keeps the humidity of its cached accessory: it is not known yet whether it has one.
    if (
      zone.humidity !== null ||
      (zone.missing && this.service.testCharacteristic(C.CurrentRelativeHumidity))
    ) {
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
        namedService(accessory, S.TemperatureSensor, `${zone.name} temperature`, 'temperature', C);
      this.sensor
        .getCharacteristic(C.CurrentTemperature)
        .setProps({ minValue: -10, maxValue: 60, minStep: 0.1 })
        .onGet(() => this.read((z) => z.temperature ?? current.value ?? 0));
      this.sensor
        .getCharacteristic(C.StatusActive)
        .onGet(() => Boolean(this.zone) && !this.installation.isStale());
      this.service.addLinkedService(this.sensor);
    } else if (existingSensor) {
      accessory.removeService(existingSensor);
    }

    // Optional fan speed control of the zone.
    const existingFan = accessory.getServiceById(S.Fanv2, 'fan');
    if (platform.fanSpeed) {
      const fanService = existingFan || namedService(accessory, S.Fanv2, `${zone.name} fan`, 'fan', C);
      this.service.addLinkedService(fanService);
      this.fan = new ZoneFan(this, fanService);
    } else if (existingFan) {
      accessory.removeService(existingFan);
    }
  }

  /** The zone's current state; undefined while the zone is missing from Koolnova's answer. */
  get zone() {
    return this.installation.zones.get(this.zoneId);
  }

  targetState(zone) {
    return this.onOff
      ? modes.onOffTargetState(zone, this.installation, this.C)
      : modes.targetState(zone, this.installation, this.platform.modeMap, this.C);
  }

  /**
   * States offered in the thermostat's mode menu, fixed when the service is set up. With on/off control:
   * Off and Auto. Otherwise: Off and the HomeKit modes whose Koolnova mode is configured and enabled in
   * the installation.
   */
  validStates() {
    const T = this.C.TargetHeatingCoolingState;
    if (this.onOff) {
      return [T.OFF, T.AUTO];
    }
    const { modeMap } = this.platform;
    const enabled = (mode) => Boolean(mode) && this.installation.availableModes.includes(mode);
    const states = [T.OFF];
    if (enabled(modeMap.heat)) {
      states.push(T.HEAT);
    }
    if (enabled(modeMap.cool)) {
      states.push(T.COOL);
    }
    if (enabled(modeMap.auto)) {
      states.push(T.AUTO);
    }
    // The state of the current mode is always offered, so that the value shown is always valid.
    const zone = this.zone;
    const current = zone ? this.targetState(zone) : T.OFF;
    return states.includes(current) ? states : [...states, current].sort();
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
    if (!zone || this.installation.isStale()) {
      this.service.updateCharacteristic(C.CurrentTemperature, this.platform.communicationError());
      if (this.sensor) {
        this.sensor.updateCharacteristic(C.StatusActive, false);
        this.sensor.updateCharacteristic(C.CurrentTemperature, this.platform.communicationError());
      }
      return;
    }
    const installation = this.installation;
    // The menu options are fixed when the service is set up (the Home app would not refresh them): a
    // state outside them is not pushed.
    const state = this.targetState(zone);
    if (
      (this.service.getCharacteristic(C.TargetHeatingCoolingState).props.validValues || [state]).includes(
        state,
      )
    ) {
      this.service.updateCharacteristic(C.TargetHeatingCoolingState, state);
    } else {
      this.platform.log.debug(`${zone.name}: state ${state} is not among the thermostat's options.`);
    }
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
    if (this.onOff) {
      if (modes.isZoneOn(zone, installation)) {
        return;
      }
      return this.run(`${zone.name}: turned on from HomeKit`, () => installation.startZone(zone));
    }
    const mode = modes.modeForState(value, this.platform.modeMap, this.C);
    if (!mode || !installation.availableModes.includes(mode)) {
      throw this.platform.invalidValueError();
    }
    const changesMode = installation.mode !== mode;
    const description =
      `${zone.name}: ${modes.modeName(mode)} from HomeKit` +
      (changesMode ? ' (the mode is shared by every zone of the installation)' : '');
    return this.run(description, async () => {
      await installation.startZone(zone);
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

module.exports = { ZoneAccessory, clampTemperature, zoneUuidSeed, namedService };
