'use strict';

const { KoolnovaPlatform } = require('./lib/platform');
const { PLUGIN_NAME, PLATFORM_NAME } = require('./lib/settings');

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, KoolnovaPlatform);
};
