'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hap = require('@homebridge/hap-nodejs');

/** Minimal stand-in for Homebridge's PlatformAccessory, backed by a real HAP accessory. */
class FakePlatformAccessory {
  constructor(displayName, uuid) {
    this.displayName = displayName;
    this.UUID = uuid;
    this.context = {};
    this._accessory = new hap.Accessory(displayName, uuid);
  }

  getService(service) {
    return this._accessory.getService(service);
  }

  addService(...args) {
    return this._accessory.addService(...args);
  }

  get services() {
    return this._accessory.services;
  }

  getServiceById(service, subtype) {
    return this._accessory.getServiceById(service, subtype);
  }

  removeService(service) {
    return this._accessory.removeService(service);
  }
}

function createLogger() {
  const lines = [];
  const log = {};
  for (const level of ['info', 'warn', 'error', 'debug']) {
    log[level] = (message) => lines.push(`${level}: ${message}`);
  }
  log.lines = lines;
  log.has = (level, text) => lines.some((l) => l.startsWith(`${level}: `) && l.includes(text));
  return log;
}

/** Fake Homebridge API with a temporary storage directory. */
function createHomebridge() {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-koolnova-test-'));
  const api = new EventEmitter();
  api.hap = hap;
  api.platformAccessory = FakePlatformAccessory;
  api.user = { storagePath: () => storage };
  api.registered = [];
  api.unregistered = [];
  api.registerPlatform = (pluginName, platformName, constructor) => {
    api.platform = { pluginName, platformName, constructor };
  };
  api.registerPlatformAccessories = (plugin, platform, accessories) => api.registered.push(...accessories);
  api.updated = [];
  api.updatePlatformAccessories = (accessories) => api.updated.push(...accessories);
  api.unregisterPlatformAccessories = (plugin, platform, accessories) =>
    api.unregistered.push(...accessories);
  api.cleanup = () => fs.rmSync(storage, { recursive: true, force: true });
  return { api, storage, log: createLogger() };
}

/** Starts the plugin and waits until discovery has finished (or failed). */
async function startPlugin(config, homebridge = createHomebridge(), cachedAccessories = []) {
  require('../../index.js')(homebridge.api);
  const Platform = homebridge.api.platform.constructor;
  const platform = new Platform(
    homebridge.log,
    { platform: 'Koolnova', name: 'Koolnova', ...config },
    homebridge.api,
  );
  cachedAccessories.forEach((accessory) => platform.configureAccessory(accessory));
  homebridge.api.emit('didFinishLaunching');
  await waitFor(() => platform.installations.length > 0 || platform.startTimer || platform.unconfigured);
  return { platform, ...homebridge };
}

async function waitFor(condition, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

module.exports = { hap, FakePlatformAccessory, createHomebridge, createLogger, startPlugin, waitFor };
