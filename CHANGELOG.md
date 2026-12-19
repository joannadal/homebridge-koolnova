# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/).

## [1.4.3] - 2026-12-19

### Changed

- At startup, a cached zone or installation that is missing from Koolnova's first answer is no longer removed
  from HomeKit straight away: it is kept (a missing zone shows "No Response") and removed only if it is still
  missing after three reads, as while running. Suggested in the Homebridge verification review.
- A Donate button in the Homebridge UI (`funding` in `package.json`) and the _Verified by Homebridge_ badge in
  the README.

## [1.4.2] - 2026-12-19

### Changed

- Turning a zone on during the general stop no longer tries to turn off the other zones first (added in
  1.4.0): on a real installation, Koolnova reports every zone as off during the stop, and when the stop is
  lifted the control unit itself turns back on the zones that were on before. The log and the README now
  explain it.

## [1.4.1] - 2026-12-19

### Fixed

- `config.schema.json`: `name` is required through a `required` array at the object level instead of a
  `required: true` property, which is not valid JSON Schema.
- `package.json`: added the `supports-hap` keyword to declare that the plugin publishes HAP accessories.

## [1.4.0] - 2026-12-19

### Added

- `frozenDataHours`: when no room temperature changes for that many hours, a warning is logged and the
  connection sensor opens (the control unit has probably lost its room thermostats while Koolnova keeps
  reporting the last temperatures). The last temperatures are kept across restarts in
  `<Homebridge storage>/koolnova/state.json`. Off by default.

### Changed

- Turning a zone on from HomeKit during the general stop no longer starts the other zones that were still on
  in Koolnova (they looked off in HomeKit): they are turned off before the stop is lifted.
- Commands from HomeKit run one after another, so that a scene that turns on several zones during the general
  stop lifts it only once.
- The connection sensor counts an offline control unit from the moment Koolnova lost it (`offline_since`), also
  when that happened before Homebridge started.

## [1.3.3] - 2026-12-18

### Added

- A warning in the log if the Homebridge version does not let the plugin accept Heat or Cool from the Home app
  (a tap on the tile of an on/off thermostat would then show "No Response").

## [1.3.2] - 2026-12-18

### Fixed

- On/off thermostats can be turned on with a tap on their tile: the Home app sends Heat or Cool (the "on"
  mode it remembers), which was rejected as invalid ("No Response"). They are now taken as "on".

## [1.3.1] - 2026-12-18

### Changed

- On/off thermostats (`thermostatControl: "onOff"`) now offer Off and Auto (on, in the mode of the
  installation) instead of switching between Off/Heat and Off/Cool with the mode: the Home app does not
  refresh the menu options of a thermostat it already knows, so they must never change.
- Each `thermostatControl` style publishes its own thermostat service, so that the Home app reads the menu
  options afresh. Changing the option keeps rooms and names; scenes and automations with the thermostats must
  be set up again.

## [1.3.0] - 2026-12-18

### Added

- Optional mode switches (`modeSwitches`, `modeSwitchesName`, `modeSwitchModes`, `modeSwitchNames`): one
  switch per Koolnova mode, only one of them on, to choose the mode of the installation from the Home app,
  Siri, scenes and automations.
- Only the modes enabled in the installation (as in the Koolnova app, read from Koolnova) are offered by the
  mode switches and by the thermostats' Heat, Cool and Auto; a warning is logged if `modes` points to a
  disabled mode.
- `thermostatControl: "onOff"`: the thermostats only turn their zone on and off, offering Off and Heat in
  heating modes or Off and Cool in cooling modes, and follow the mode of the installation by themselves.

### Changed

- Services added to an accessory get a visible name (ConfiguredName), so that the Home app does not show
  them as "Switch 1", "Switch 2"…

## [1.2.0] - 2026-12-18

### Added

- Optional connection sensor (`connectionSensor`, `connectionSensorDelay`, `connectionSensorName`): a contact
  sensor that opens when there has been no data from Koolnova for a while, so that the Home app can send a
  notification. It also reports outages that started before Homebridge.
- Type checking of the code in the CI, issue templates and Dependabot.

### Fixed

- Accessories are saved in the Homebridge cache as soon as their services are set up, instead of on the next
  shutdown (for example after turning the fan or the temperature sensors off).

## [1.1.1] - 2026-12-18

### Fixed

- The fan speed belongs to each zone, not to the installation: `fanSpeed` now adds a fan speed control to
  each zone (linked to its thermostat) instead of one fan per installation, which only changed the speed of
  the first zone. The fan accessory added by 1.1.0 is removed automatically, and `fanName` is no longer used.
  Turning a zone's fan off or on turns the zone off or on.

## [1.1.0] - 2026-12-18

### Added

- Optional temperature sensor per zone (`temperatureSensors`), for Home app automations based on the room
  temperature.
- Optional fan for the fan speed (`fanSpeed`, `fanName`): low, medium, high or auto.
- Optional tile colour by demand (`tileColour: "demand"`): heating or cooling only while the room has not
  reached its target.
- Zones added or removed in the Koolnova app are added to or removed from HomeKit without restarting.
- `logChanges` option to log changes made outside HomeKit as normal messages.
- Releases are published to npm from GitHub Actions with trusted publishing and provenance.

### Changed

- Quieter logs: changes made outside HomeKit (zones switched on or off, setpoints, fan speed) are only
  logged in debug mode unless `logChanges` is on. Startup, commands from HomeKit, mode and general stop
  changes, and problems are still logged.
- Installations are independent: one that cannot be read at startup no longer prevents the others from
  starting, and is retried on its own.

### Fixed

- An empty answer from Koolnova is treated as a failed read. Before, it could make every zone show as off
  and, at startup, remove the zones from HomeKit.

## [1.0.1] - 2026-12-18

### Fixed

- Without a Koolnova account configured, the plugin logs a single error and does not start, instead of
  retrying every 10 minutes.

### Changed

- The CI also tests on Node.js 26.

## [1.0.0] - 2026-12-18

### Added

- Every Koolnova zone as a HomeKit thermostat: on/off, Heat / Cool / Auto, target temperature (15–30 °C,
  0.5 °C steps), room temperature and humidity when available.
- State polling (60 s by default, one request per installation) with changes pushed to HomeKit, including
  changes made from the wall thermostats or the Koolnova app.
- Configurable Koolnova mode for HomeKit's Heat, Cool and Auto.
- Tile colour (current heating/cooling state) from the mode of the installation.
- Optional switch for the general stop of the installation.
- Support for several installations per account and for excluding zones.
- "No Response" when the Koolnova cloud or the control unit cannot be reached.
- Credentials in the plugin settings or in a separate file; session tokens kept in a private file.

[1.4.3]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.4.3
[1.4.2]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.4.2
[1.4.1]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.4.1
[1.4.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.4.0
[1.3.3]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.3.3
[1.3.2]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.3.2
[1.3.1]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.3.1
[1.3.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.3.0
[1.2.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.2.0
[1.1.1]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.1.1
[1.1.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.1.0
[1.0.1]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.0.1
[1.0.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.0.0
