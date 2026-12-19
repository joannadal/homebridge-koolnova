'use strict';

const { version } = require('../package.json');

module.exports = {
  PLUGIN_NAME: 'homebridge-koolnova',
  PLATFORM_NAME: 'Koolnova',
  VERSION: version,
  USER_AGENT: `homebridge-koolnova/${version}`,
  API_BASE_URL: 'https://api.koolnova.com',

  /** Temperature range and step accepted by Koolnova zones (°C). */
  MIN_TEMP: 15,
  MAX_TEMP: 30,
  TEMP_STEP: 0.5,

  /** Polling interval limits and default (seconds). */
  DEFAULT_POLL_INTERVAL: 60,
  MIN_POLL_INTERVAL: 15,
  MAX_POLL_INTERVAL: 600,

  /** Re-read the state this long after a command (the cloud follows the unit with a delay). */
  CONFIRM_DELAY_MS: 5000,
  /** Keep showing a requested value for up to this long while the cloud catches up. */
  PENDING_MS: 90000,
  /** Report "No Response" when there has been no fresh data for this long (at least). */
  MIN_STALE_MS: 180000,
  /**
   * A zone or installation missing from this many consecutive reads is considered removed (also when it is
   * missing at startup), so that a hiccup of the cloud never removes accessories from HomeKit.
   */
  REMOVAL_READS: 3,
  /** Retry delays when the plugin cannot reach Koolnova at startup. */
  START_RETRY_MS: [60000, 120000, 300000, 600000],
};
