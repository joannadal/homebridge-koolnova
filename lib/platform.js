'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { KoolnovaApi, KoolnovaAuthError } = require('./api');
const { Installation } = require('./installation');
const { ZoneAccessory, zoneUuidSeed } = require('./zone-accessory');
const { GeneralSwitch, generalSwitchUuidSeed } = require('./general-switch');
const { ConnectionSensor, connectionSensorUuidSeed } = require('./connection-sensor');
const { ModeSwitches, modeSwitchesUuidSeed } = require('./mode-switches');
const { normaliseModeMap, modeName, MODE_VALUES, TILE_COLOUR, THERMOSTAT_CONTROL } = require('./modes');
const settings = require('./settings');

const { PLUGIN_NAME, PLATFORM_NAME, START_RETRY_MS } = settings;

const list = (value) =>
  (Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value])
    .map((v) => String(v).trim())
    .filter(Boolean);

const retryDelay = (attempt) => START_RETRY_MS[Math.min(attempt, START_RETRY_MS.length - 1)];

class KoolnovaPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map();
    this.installations = [];
    this.handlers = []; // ZoneAccessory | GeneralSwitch | ConnectionSensor
    this.touched = []; // accessories to save in Homebridge's cache once their services are set up
    this.startupSensors = [];
    this.startupProblemSince = null;
    this.startAttempt = 0;
    this.startTimer = null;
    this.retryTimers = new Set();
    this.unconfigured = false;
    this.closed = false;

    const pollSeconds = Number(this.config.pollInterval) || settings.DEFAULT_POLL_INTERVAL;
    this.pollMs =
      Math.min(settings.MAX_POLL_INTERVAL, Math.max(settings.MIN_POLL_INTERVAL, pollSeconds)) * 1000;
    this.modeMap = normaliseModeMap(this.config.modes, (message) => this.log.warn(message));
    this.tileColour = this.config.tileColour === TILE_COLOUR.DEMAND ? TILE_COLOUR.DEMAND : TILE_COLOUR.MODE;
    this.temperatureSensors = Boolean(this.config.temperatureSensors);
    this.fanSpeed = Boolean(this.config.fanSpeed);
    this.thermostatControl =
      this.config.thermostatControl === THERMOSTAT_CONTROL.ON_OFF
        ? THERMOSTAT_CONTROL.ON_OFF
        : THERMOSTAT_CONTROL.MODES;
    const switchModes = list(this.config.modeSwitchModes).filter((m) => MODE_VALUES.includes(m));
    this.modeSwitchModes = switchModes.length > 0 ? switchModes : [...MODE_VALUES];
    this.modeSwitchNames = this.config.modeSwitchNames || {};
    this.connectionSensor = Boolean(this.config.connectionSensor);
    const delayMinutes = Number(this.config.connectionSensorDelay) || 10;
    this.connectionDelayMs = Math.min(120, Math.max(1, delayMinutes)) * 60000;
    this.logChanges = Boolean(this.config.logChanges);
    const frozenHours = Number(this.config.frozenDataHours) || 0;
    this.frozenMs = frozenHours > 0 ? Math.min(168, Math.max(1, frozenHours)) * 3600000 : 0;
    this.excludeZones = new Set(list(this.config.excludeZones));
    this.installationIds = list(this.config.installationIds).concat(list(this.config.projectId));

    this.storageDir = path.join(api.user.storagePath(), 'koolnova');
    this.koolnova = new KoolnovaApi({
      log,
      credentials: () => this.credentials(),
      tokensFile: path.join(this.storageDir, 'tokens.json'),
      baseUrl: this.config.apiBaseUrl,
    });

    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => this.shutdown());
  }

  /** Called by Homebridge for every accessory restored from its cache. */
  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  /** Account credentials: from the plugin config or, if not there, from a credentials file. */
  credentials() {
    const { username, password } = this.config;
    if (username && password) {
      return { username: String(username), password: String(password) };
    }
    const file = this.config.credentialsFile || path.join(this.storageDir, 'credentials.json');
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new KoolnovaAuthError(
        'No Koolnova account configured: set "username" and "password" in the plugin settings.',
      );
    }
    if (!data || !data.username || !data.password) {
      throw new KoolnovaAuthError(`The credentials file ${file} must contain "username" and "password".`);
    }
    return { username: String(data.username), password: String(data.password) };
  }

  communicationError() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  invalidValueError() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
  }

  async start() {
    if (this.startAttempt === 0) {
      try {
        this.credentials();
      } catch (e) {
        // Not configured: do not start (nor retry) until the account is set and Homebridge restarted.
        this.unconfigured = true;
        this.log.error(`${e.message} The plugin will not start until it is configured.`);
        return;
      }
    }
    try {
      await this.discover();
      this.stopStartupSensors();
    } catch (e) {
      if (this.closed) {
        return;
      }
      this.startStartupSensors();
      const delay = retryDelay(this.startAttempt);
      this.startAttempt++;
      this.log.error(`Could not connect to Koolnova: ${e.message} Retrying in ${delay / 1000} s.`);
      this.startTimer = setTimeout(() => this.start(), delay);
    }
  }

  /**
   * While Koolnova cannot be reached at startup, the cached connection sensors still report it, so
   * that an outage that began before Homebridge started is noticed too.
   */
  startStartupSensors() {
    if (!this.connectionSensor) {
      return;
    }
    if (this.startupProblemSince === null) {
      this.startupProblemSince = Date.now();
      for (const accessory of this.cachedAccessories.values()) {
        if (accessory.context.connectionSensor) {
          this.startupSensors.push(
            new ConnectionSensor(this, accessory, () =>
              this.startupProblemSince === null
                ? null
                : { reason: 'connection', since: this.startupProblemSince },
            ),
          );
        }
      }
      this.startupSensorTimer = setTimeout(
        () => this.startupSensors.forEach((s) => s.update()),
        this.connectionDelayMs,
      );
    }
    this.startupSensors.forEach((sensor) => sensor.update());
  }

  stopStartupSensors() {
    clearTimeout(this.startupSensorTimer);
    this.startupSensors = [];
    this.startupProblemSince = null;
  }

  /** Finds the installations and publishes those that can be read. Throws if none can. */
  async discover() {
    const projects = await this.koolnova.getProjects();
    if (projects.length === 0) {
      throw new Error('the Koolnova account has no installations.');
    }
    let selected = projects;
    if (this.installationIds.length > 0) {
      selected = projects.filter((p) => this.installationIds.includes(String(p.id)));
      const missing = this.installationIds.filter((id) => !projects.some((p) => String(p.id) === id));
      if (missing.length > 0) {
        this.log.warn(
          `Installation(s) ${missing.join(', ')} not found. Available: ` +
            projects.map((p) => `${p.id} (${p.name})`).join(', '),
        );
      }
      if (selected.length === 0) {
        throw new Error('none of the configured installations exists.');
      }
    }

    const prefixed = selected.length > 1;
    const loaded = [];
    const failed = [];
    let firstError;
    for (const project of selected) {
      const installation = this.createInstallation(project, prefixed);
      try {
        await installation.load();
        loaded.push(installation);
      } catch (e) {
        firstError = firstError || e;
        failed.push(project);
      }
    }
    if (loaded.length === 0) {
      throw firstError;
    }

    loaded.forEach((installation, index) => this.publish(installation, this.pollMs + index * 2000));
    if (failed.length === 0) {
      this.removeStaleAccessories();
    } else {
      // Keep the cached accessories of the installations that could not be read: they come back
      // as soon as those installations can be read again.
      failed.forEach((project) => this.retryInstallation(project, prefixed, 0));
    }
  }

  createInstallation(project, prefixed) {
    const installation = new Installation({
      project,
      api: this.koolnova,
      log: this.log,
      pollMs: this.pollMs,
      excludeZones: this.excludeZones,
      logChanges: this.logChanges,
      logPrefix: prefixed ? `[${project.name}] ` : '',
      onUpdate: () => this.updateInstallation(installation),
      onZonesChanged: (added, removed) => this.zonesChanged(installation, added, removed),
      frozenMs: this.frozenMs,
      temperatureState: this.frozenMs ? this.loadState()[String(project.id)] : null,
      saveTemperatureState: (state) => this.saveState(String(project.id), state),
    });
    return installation;
  }

  /** State kept across restarts (for now, the last room temperatures of each installation). */
  loadState() {
    if (!this.state) {
      try {
        this.state = JSON.parse(fs.readFileSync(path.join(this.storageDir, 'state.json'), 'utf8')) || {};
      } catch {
        this.state = {};
      }
    }
    return this.state;
  }

  saveState(installationId, value) {
    const state = this.loadState();
    state[installationId] = value;
    const file = path.join(this.storageDir, 'state.json');
    try {
      fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      this.log.debug(`Could not save ${file}: ${e.message}`);
    }
  }

  retryInstallation(project, prefixed, attempt) {
    const delay = retryDelay(attempt);
    this.log.error(
      `Could not read the installation "${project.name}" from Koolnova. Retrying in ${delay / 1000} s.`,
    );
    const timer = setTimeout(async () => {
      this.retryTimers.delete(timer);
      if (this.closed) {
        return;
      }
      const installation = this.createInstallation(project, prefixed);
      try {
        await installation.load();
      } catch {
        this.retryInstallation(project, prefixed, attempt + 1);
        return;
      }
      this.publish(installation, this.pollMs);
    }, delay);
    this.retryTimers.add(timer);
  }

  /** Creates the HomeKit accessories of an installation and starts polling it. */
  publish(installation, firstPollMs) {
    this.installations.push(installation);
    const zones = [...installation.zones.values()];
    this.log.info(
      `${installation.prefix}Installation "${installation.name}": ${zones.length} zone(s), ` +
        `mode ${modeName(installation.mode)}${installation.stopped ? ', general stop on' : ''}.`,
    );
    if (this.thermostatControl === THERMOSTAT_CONTROL.MODES) {
      for (const [state, mode] of Object.entries(this.modeMap)) {
        if (mode && !installation.availableModes.includes(mode)) {
          this.log.warn(
            `${installation.prefix}The mode for ${state} (${modeName(mode)}) is not enabled in this installation: ` +
              `${state} is not offered in HomeKit.`,
          );
        }
      }
    }
    zones.forEach((zone) => this.addZone(installation, zone));
    const several = installation.prefix !== '';
    if (this.config.generalSwitch) {
      const name =
        this.config.generalSwitchName || (several ? `${installation.name} climate` : 'Climate control');
      const accessory = this.accessory(generalSwitchUuidSeed(installation.id), name);
      this.handlers.push(new GeneralSwitch(this, installation, accessory));
    }
    if (this.config.modeSwitches) {
      const name = this.config.modeSwitchesName || (several ? `${installation.name} mode` : 'Climate mode');
      const accessory = this.accessory(modeSwitchesUuidSeed(installation.id), name);
      this.handlers.push(
        new ModeSwitches(this, installation, accessory, {
          modes: this.modeSwitchModes,
          names: this.modeSwitchNames,
        }),
      );
    }
    if (this.connectionSensor) {
      const name =
        this.config.connectionSensorName ||
        (several ? `${installation.name} connection` : 'Koolnova connection');
      const accessory = this.accessory(connectionSensorUuidSeed(installation.id), name);
      this.handlers.push(new ConnectionSensor(this, accessory, () => installation.problem(), installation));
    }
    this.saveAccessories();
    this.updateInstallation(installation);
    installation.start(firstPollMs);
  }

  addZone(installation, zone) {
    const accessory = this.accessory(zoneUuidSeed(zone.id), zone.name);
    this.handlers.push(new ZoneAccessory(this, installation, zone, accessory));
  }

  /** Zones added to or removed from an installation while running. */
  zonesChanged(installation, added, removed) {
    added.forEach((zone) => this.addZone(installation, zone));
    this.saveAccessories();
    for (const zone of removed) {
      const uuid = this.api.hap.uuid.generate(zoneUuidSeed(zone.id));
      const accessory = this.cachedAccessories.get(uuid);
      this.handlers = this.handlers.filter((h) => !(h instanceof ZoneAccessory && h.zoneId === zone.id));
      if (accessory) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cachedAccessories.delete(uuid);
      }
      this.log.info(`${installation.prefix}Removed: ${zone.name} (no longer in Koolnova)`);
    }
  }

  /** Removes cached accessories that no longer belong to any zone or installation. */
  removeStaleAccessories() {
    const keep = new Set(this.handlers.map((h) => h.accessory.UUID));
    const stale = [...this.cachedAccessories.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length > 0) {
      this.log.info(
        `Removing accessories that no longer exist: ${stale.map((a) => a.displayName).join(', ')}`,
      );
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.cachedAccessories.delete(a.UUID));
    }
  }

  accessory(seed, name) {
    const uuid = this.api.hap.uuid.generate(seed);
    let accessory = this.cachedAccessories.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cachedAccessories.set(uuid, accessory);
      this.log.info(`Added: ${name}`);
    }
    this.touched.push(accessory);
    return accessory;
  }

  /** Saves the accessories set up since the last call in Homebridge's cache (services may have changed). */
  saveAccessories() {
    const accessories = this.touched.splice(0);
    if (accessories.length > 0) {
      this.api.updatePlatformAccessories(accessories);
    }
  }

  updateInstallation(installation) {
    for (const handler of this.handlers) {
      if (handler.installation === installation) {
        handler.update();
      }
    }
  }

  shutdown() {
    this.closed = true;
    clearTimeout(this.startTimer);
    clearTimeout(this.startupSensorTimer);
    this.retryTimers.forEach((timer) => clearTimeout(timer));
    this.installations.forEach((installation) => installation.stop());
  }
}

module.exports = { KoolnovaPlatform };
