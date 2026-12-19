'use strict';

const { CONFIRM_DELAY_MS, PENDING_MS, MIN_STALE_MS, REMOVAL_READS } = require('./settings');
const { KoolnovaError } = require('./api');
const { modeName, speedName, enabledModes, MODE_VALUES } = require('./modes');

const ZONE_ON = '03';
const ZONE_OFF = '02';

const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * State and polling of one Koolnova installation (a "project" with one "topic", the control unit,
 * and its zones). The operating mode and the general stop belong to the installation; on/off,
 * setpoint, fan speed and temperature belong to each zone.
 */
class Installation {
  /**
   * @param {object} options
   * @param {any} options.project Project as returned by the API.
   * @param {InstanceType<typeof import('./api').KoolnovaApi>} options.api
   * @param {any} options.log Homebridge logger.
   * @param {number} options.pollMs Polling interval.
   * @param {Set<string>} [options.excludeZones] Zone names that are not published.
   * @param {boolean} [options.logChanges] Log changes made outside HomeKit as info (debug otherwise).
   * @param {string} [options.logPrefix] Prefix of every log line (to tell installations apart).
   * @param {() => void} [options.onUpdate] Called after every read or command (to update HomeKit).
   * @param {(added: object[], removed: object[]) => void} [options.onZonesChanged] Zones added to or
   *   removed from the installation after the first read.
   * @param {number} [options.frozenMs] Report the data as frozen when no room temperature has changed for
   *   this long (0: never).
   * @param {{changedAt: number, temps: Record<string, number>} | null} [options.temperatureState] Last
   *   temperatures and when they last changed, saved before a restart.
   * @param {(state: {changedAt: number, temps: Record<string, number>}) => void} [options.saveTemperatureState]
   *   Saves that state (called when a temperature changes).
   */
  constructor({
    project,
    api,
    log,
    pollMs,
    excludeZones,
    logChanges,
    logPrefix,
    onUpdate,
    onZonesChanged,
    frozenMs,
    temperatureState,
    saveTemperatureState,
  }) {
    this.id = String(project.id);
    this.name = project.name || `Installation ${project.id}`;
    this.topicId = project.topic && project.topic.id != null ? String(project.topic.id) : null;
    this.api = api;
    this.log = log;
    this.prefix = logPrefix || '';
    this.pollMs = pollMs;
    this.staleMs = Math.max(3 * pollMs, MIN_STALE_MS);
    this.excludeZones = excludeZones || new Set();
    this.logChanges = Boolean(logChanges);
    this.onUpdate = onUpdate || (() => {});
    this.onZonesChanged = onZonesChanged || (() => {});
    this.frozenMs = frozenMs || 0;
    this.saveTemperatureState = saveTemperatureState || (() => {});

    this.mode = null;
    this.availableModes = [...MODE_VALUES]; // modes enabled in Koolnova (TopicModes)
    this.stopped = false;
    this.online = true;
    this.zones = new Map(); // id -> { id, name, on, temperature, setpoint, humidity }
    this.missingReads = new Map(); // zone id -> consecutive reads without it
    this.missingZones = new Map(); // id -> { id, name }: zones known from the cache, missing from the reads
    this.loaded = false;
    this.lastOk = 0;
    this.failures = 0;
    this.problemSince = null; // first failed read, or control unit offline, since the last good read
    this.timer = null;
    this.polling = null;
    this.generation = 0; // incremented by every command: older reads are discarded
    this.pending = new Map(); // key -> { value, until }
    this.queue = Promise.resolve(); // commands run one after another
    this.closed = false;

    // Frozen data: the control unit keeps answering, but no room temperature changes.
    const saved = temperatureState && typeof temperatureState === 'object' ? temperatureState : null;
    this.temps = saved && saved.temps && typeof saved.temps === 'object' ? saved.temps : null;
    this.tempsChangedAt = saved && Number.isFinite(saved.changedAt) ? saved.changedAt : null;
    this.frozen = false;
  }

  /**
   * Keeps a zone known from Homebridge's cache that is missing from the first read: it is removed only if it
   * is still missing after REMOVAL_READS reads, like a zone that disappears while running. Returns the
   * placeholder zone (no data: HomeKit sees "No Response" until the zone is back), or null if the zone is
   * excluded in the settings.
   */
  keepMissingZone(id, name) {
    id = String(id);
    if (this.zones.has(id) || this.excludeZones.has(String(name).trim())) {
      return null;
    }
    const zone = { id, name: String(name), missing: true };
    this.missingZones.set(id, zone);
    this.missingReads.set(id, 1);
    this.log.warn(
      `${this.prefix}${zone.name} is missing from Koolnova's answer: it is kept, and removed only if it is still ` +
        `missing after ${REMOVAL_READS} reads.`,
    );
    return zone;
  }

  /** Logs a change made outside HomeKit. */
  change(message) {
    this.log[this.logChanges ? 'info' : 'debug'](`${this.prefix}${message}`);
  }

  /** Zones of the installation. An empty answer is treated as an error, never as "no zones". */
  async read() {
    const raw = await this.api.getZones(this.id);
    const zones = raw.filter((z) => z && !z.is_removed);
    if (zones.length === 0) {
      throw new KoolnovaError('Koolnova returned no zones for the installation');
    }
    return zones;
  }

  /** First read. Throws if the installation cannot be read. */
  async load() {
    this.apply(await this.read(), this.generation);
    this.loaded = true;
  }

  start(delayMs = this.pollMs) {
    this.schedule(delayMs);
  }

  stop() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  schedule(delayMs) {
    clearTimeout(this.timer);
    if (!this.closed) {
      this.timer = setTimeout(() => this.poll(), delayMs);
    }
  }

  /** Reads all the zones (concurrent calls share the same read). */
  poll() {
    if (this.polling) {
      return this.polling;
    }
    this.polling = (async () => {
      const generation = this.generation;
      try {
        const zones = await this.read();
        if (this.failures > 0) {
          this.log.info(`${this.prefix}Connection to Koolnova restored.`);
        }
        this.failures = 0;
        this.apply(zones, generation);
      } catch (e) {
        this.failures++;
        this.problemSince = this.problemSince || Date.now();
        const message = `${this.prefix}Could not read the state from Koolnova: ${e.message}`;
        if (this.failures === 1 || this.failures % 30 === 0) {
          this.log.warn(message);
        } else {
          this.log.debug(message);
        }
      } finally {
        this.polling = null;
        this.onUpdate();
        this.schedule(this.pollMs);
      }
    })();
    return this.polling;
  }

  /** Whether HomeKit should be told that the data is not available. */
  isStale() {
    return !this.lastOk || !this.online || Date.now() - this.lastOk > this.staleMs;
  }

  /**
   * The current problem, if any: no data (from the cloud or the control unit) since `since`, or room
   * temperatures frozen (`immediate`: the waiting time is already over).
   *
   * @returns {{reason: 'connection' | 'frozen', since: number, immediate?: boolean} | null}
   */
  problem() {
    if (this.problemSince) {
      return { reason: 'connection', since: this.problemSince };
    }
    if (this.frozen) {
      return { reason: 'frozen', since: this.tempsChangedAt + this.frozenMs, immediate: true };
    }
    return null;
  }

  /**
   * Notices frozen data: the control unit has lost its room thermostats, but Koolnova keeps reporting the
   * last temperatures. Only active with frozenMs.
   */
  trackTemperatures(now) {
    if (!this.frozenMs) {
      return;
    }
    /** @type {Record<string, number>} */
    const temps = {};
    for (const zone of this.zones.values()) {
      if (zone.temperature !== null) {
        temps[zone.id] = zone.temperature;
      }
    }
    if (Object.keys(temps).length === 0) {
      return;
    }
    const previous = this.temps;
    const changed =
      !previous ||
      this.tempsChangedAt === null ||
      Object.keys(temps).some((id) => id in previous && previous[id] !== temps[id]);
    this.temps = temps;
    if (changed) {
      this.tempsChangedAt = now;
      this.saveTemperatureState({ changedAt: now, temps });
    }
    const frozen = now - this.tempsChangedAt >= this.frozenMs;
    if (frozen !== this.frozen) {
      if (frozen) {
        this.log.warn(
          `${this.prefix}No room temperature has changed for ${Math.round(this.frozenMs / 3600000)} h: the data ` +
            'may be frozen (the control unit may have lost the room thermostats; restarting the control unit ' +
            'usually fixes it). Check the temperatures in the Koolnova app.',
        );
      } else {
        this.log.info(`${this.prefix}Room temperatures are changing again.`);
      }
      this.frozen = frozen;
    }
  }

  /** Whether any published zone is on and the installation is not stopped. */
  isRunning() {
    return !this.stopped && [...this.zones.values()].some((z) => z.on);
  }

  /**
   * Merges a read into the state. Values requested by a recent command are kept until the cloud
   * reflects them (or for PENDING_MS at most), so that HomeKit does not flicker.
   */
  apply(rawZones, generation) {
    if (generation !== this.generation) {
      this.log.debug(`${this.prefix}Discarding a read that started before a command.`);
      return;
    }
    const now = Date.now();
    const settle = (key, actual, describe) => {
      const pending = this.pending.get(key);
      if (!pending) {
        return actual;
      }
      if (actual === pending.value) {
        this.pending.delete(key);
        return actual;
      }
      if (now < pending.until) {
        return pending.value;
      }
      this.pending.delete(key);
      this.log.warn(
        `${this.prefix}Koolnova did not apply ${describe(pending.value)}; it reports ${describe(actual)}.`,
      );
      return actual;
    };

    const unit = (rawZones.find((z) => z.topic_info) || {}).topic_info || {};
    if (unit.id != null) {
      this.topicId = String(unit.id);
    }
    const mode = settle('mode', unit.mode != null ? String(unit.mode) : null, (m) => `mode ${modeName(m)}`);
    const stopped = settle('stopped', Boolean(unit.is_stop), (s) => `general stop ${s ? 'on' : 'off'}`);
    const online = unit.is_online !== false;
    const offlineSince = Date.parse(unit.offline_since);
    const available = enabledModes(unit.configurations) || [...MODE_VALUES];
    if (this.loaded && available.join() !== this.availableModes.join()) {
      this.log.info(`${this.prefix}Modes enabled in Koolnova: ${available.map(modeName).join(', ')}`);
    }
    this.availableModes = available;
    if (this.loaded) {
      if (mode !== this.mode) {
        this.log.info(`${this.prefix}Mode: ${modeName(this.mode)} → ${modeName(mode)}`);
      }
      if (stopped !== this.stopped) {
        this.log.info(`${this.prefix}General stop ${stopped ? 'on' : 'off'}`);
      }
    }
    if (online !== this.online) {
      const text = `${this.prefix}The Koolnova control unit is ${online ? 'back online' : 'offline'}.`;
      this.log[online ? 'info' : 'warn'](text);
    }
    this.mode = mode;
    this.stopped = stopped;
    this.online = online;

    const seen = new Set();
    const added = [];
    for (const raw of rawZones) {
      if (this.excludeZones.has(String(raw.name).trim())) {
        continue;
      }
      const id = String(raw.id);
      seen.add(id);
      this.missingReads.delete(id);
      const previous = this.zones.get(id);
      const zone = {
        id,
        name: String(raw.name || `Zone ${id}`),
        on: settle(`zone:${id}:on`, raw.status === ZONE_ON, (on) => `${raw.name} ${on ? 'on' : 'off'}`),
        temperature: number(raw.temperature),
        setpoint: settle(
          `zone:${id}:setpoint`,
          number(raw.setpoint_temperature),
          (v) => `${raw.name} setpoint ${v} °C`,
        ),
        humidity: number(raw.humidity),
        speed: settle(
          `zone:${id}:speed`,
          raw.speed != null ? String(raw.speed) : null,
          (s) => `${raw.name} fan speed ${speedName(s)}`,
        ),
      };
      if (previous) {
        if (previous.on !== zone.on) {
          this.change(`${zone.name}: ${zone.on ? 'on' : 'off'}`);
        }
        if (previous.setpoint !== zone.setpoint) {
          this.change(`${zone.name}: setpoint ${previous.setpoint} → ${zone.setpoint} °C`);
        }
        if (previous.speed !== zone.speed) {
          this.change(`${zone.name}: fan speed ${speedName(previous.speed)} → ${speedName(zone.speed)}`);
        }
        if (previous.temperature !== zone.temperature) {
          this.log.debug(
            `${this.prefix}${zone.name}: temperature ${previous.temperature} → ${zone.temperature} °C`,
          );
        }
        Object.assign(previous, zone); // keep the object: accessories may hold a reference
      } else {
        this.zones.set(id, zone);
        if (this.missingZones.delete(id)) {
          this.log.info(`${this.prefix}${zone.name} is back in Koolnova.`);
        }
        if (this.loaded) {
          added.push(zone);
        }
      }
    }

    // A zone is only considered removed after several reads without it.
    const removed = [];
    for (const [id, zone] of [...this.zones, ...this.missingZones]) {
      if (seen.has(id)) {
        continue;
      }
      const count = (this.missingReads.get(id) || 0) + 1;
      if (count >= REMOVAL_READS) {
        this.zones.delete(id);
        this.missingZones.delete(id);
        this.missingReads.delete(id);
        removed.push(zone);
      } else {
        this.missingReads.set(id, count);
      }
    }
    this.lastOk = now;
    // While the control unit is offline, the problem started when Koolnova lost it (offline_since), which can
    // be before this read (or before Homebridge started).
    this.problemSince = online
      ? null
      : Math.min(
          this.problemSince || now,
          Number.isFinite(offlineSince) && offlineSince < now ? offlineSince : now,
        );
    this.trackTemperatures(now);
    if (added.length > 0 || removed.length > 0) {
      this.onZonesChanged(added, removed);
    }
  }

  expect(key, value) {
    this.pending.set(key, { value, until: Date.now() + PENDING_MS });
  }

  /**
   * Runs a command: discards reads in progress, updates HomeKit at once and re-reads the state
   * after CONFIRM_DELAY_MS. Errors are logged and re-thrown. Commands run one after another, so that each
   * one sees the state left by the previous ones (for example, a scene that turns on several zones lifts
   * the general stop only once).
   */
  command(description, task) {
    const run = this.queue.then(() => this.runCommand(description, task));
    this.queue = run.catch(() => {});
    return run;
  }

  async runCommand(description, task) {
    this.generation++;
    try {
      await task();
    } catch (e) {
      this.log.error(`${this.prefix}${description} failed: ${e.message}`);
      this.onUpdate();
      throw e;
    }
    this.log.info(`${this.prefix}${description}`);
    this.onUpdate();
    this.schedule(CONFIRM_DELAY_MS);
  }

  async setZoneOn(zone, on) {
    if (zone.on === on) {
      return;
    }
    await this.api.patchZone(zone.id, { status: on ? ZONE_ON : ZONE_OFF });
    zone.on = on;
    this.expect(`zone:${zone.id}:on`, on);
  }

  async setZoneSetpoint(zone, value) {
    if (zone.setpoint === value) {
      return;
    }
    await this.api.patchZone(zone.id, { setpoint_temperature: value });
    zone.setpoint = value;
    this.expect(`zone:${zone.id}:setpoint`, value);
  }

  /**
   * Turns a zone on so that it runs, lifting the general stop if it is on. During the stop Koolnova reports
   * every zone as off, and when the stop is lifted the control unit itself turns back on the zones that were
   * on before it (within a few minutes, as their thermostats report): the plugin cannot know which ones, nor
   * prevent it.
   */
  async startZone(zone) {
    if (this.stopped) {
      await this.setStopped(false);
      this.log.info(
        `${this.prefix}General stop lifted to turn ${zone.name} on: Koolnova also resumes the zones that ` +
          'were on before the stop.',
      );
    }
    await this.setZoneOn(zone, true);
  }

  async setStopped(stopped) {
    if (this.stopped === stopped) {
      return;
    }
    await this.api.patchInstallation(this.requireTopic(), { is_stop: stopped });
    this.stopped = stopped;
    this.expect('stopped', stopped);
  }

  async setMode(mode) {
    if (this.mode === mode) {
      return;
    }
    await this.api.patchInstallation(this.requireTopic(), { mode });
    this.mode = mode;
    this.expect('mode', mode);
  }

  async setZoneSpeed(zone, speed) {
    if (zone.speed === speed) {
      return;
    }
    await this.api.patchZone(zone.id, { speed });
    zone.speed = speed;
    this.expect(`zone:${zone.id}:speed`, speed);
  }

  requireTopic() {
    if (!this.topicId) {
      throw new Error('the installation has no control unit (topic)');
    }
    return this.topicId;
  }
}

module.exports = { Installation, ZONE_ON, ZONE_OFF };
