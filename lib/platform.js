'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { KoolnovaApi, KoolnovaAuthError } = require('./api');
const { Installation } = require('./installation');
const { ZoneAccessory, zoneUuidSeed } = require('./zone-accessory');
const { GeneralSwitch, generalSwitchUuidSeed } = require('./general-switch');
const { normaliseModeMap, modeName } = require('./modes');
const settings = require('./settings');

const { PLUGIN_NAME, PLATFORM_NAME } = settings;

const list = (value) =>
  (Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value])
    .map((v) => String(v).trim())
    .filter(Boolean);

class KoolnovaPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map();
    this.installations = [];
    this.handlers = []; // ZoneAccessory | GeneralSwitch
    this.startAttempt = 0;
    this.startTimer = null;
    this.unconfigured = false;
    this.closed = false;

    const pollSeconds = Number(this.config.pollInterval) || settings.DEFAULT_POLL_INTERVAL;
    this.pollMs =
      Math.min(settings.MAX_POLL_INTERVAL, Math.max(settings.MIN_POLL_INTERVAL, pollSeconds)) * 1000;
    this.modeMap = normaliseModeMap(this.config.modes, (message) => this.log.warn(message));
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
    } catch (e) {
      if (this.closed) {
        return;
      }
      const delays = settings.START_RETRY_MS;
      const delay = delays[Math.min(this.startAttempt, delays.length - 1)];
      this.startAttempt++;
      this.log.error(`Could not connect to Koolnova: ${e.message} Retrying in ${delay / 1000} s.`);
      this.startTimer = setTimeout(() => this.start(), delay);
    }
  }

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

    const installations = [];
    for (const project of selected) {
      const installation = new Installation({
        project,
        api: this.koolnova,
        log: this.log,
        pollMs: this.pollMs,
        excludeZones: this.excludeZones,
        onUpdate: () => this.updateInstallation(installation),
        logPrefix: selected.length > 1 ? `[${project.name}] ` : '',
      });
      await installation.load();
      installations.push(installation);
    }
    this.installations = installations;

    const keep = new Set();
    for (const installation of installations) {
      const zones = [...installation.zones.values()];
      this.log.info(
        `${installation.prefix}Installation "${installation.name}": ${zones.length} zone(s), ` +
          `mode ${modeName(installation.mode)}${installation.stopped ? ', general stop on' : ''}.`,
      );
      for (const zone of zones) {
        const accessory = this.accessory(zoneUuidSeed(zone.id), zone.name);
        this.handlers.push(new ZoneAccessory(this, installation, zone, accessory));
        keep.add(accessory.UUID);
      }
      if (this.config.generalSwitch) {
        const name =
          this.config.generalSwitchName ||
          (installations.length > 1 ? `${installation.name} climate` : 'Climate control');
        const accessory = this.accessory(generalSwitchUuidSeed(installation.id), name);
        this.handlers.push(new GeneralSwitch(this, installation, accessory));
        keep.add(accessory.UUID);
      }
    }

    const stale = [...this.cachedAccessories.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length > 0) {
      this.log.info(
        `Removing accessories that no longer exist: ${stale.map((a) => a.displayName).join(', ')}`,
      );
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.cachedAccessories.delete(a.UUID));
    }

    installations.forEach((installation, index) => {
      this.updateInstallation(installation);
      installation.start(this.pollMs + index * 2000);
    });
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
    return accessory;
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
    this.installations.forEach((installation) => installation.stop());
  }
}

module.exports = { KoolnovaPlatform };
