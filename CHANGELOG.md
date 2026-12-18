# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/).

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

[1.0.1]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.0.1
[1.0.0]: https://github.com/joannadal/homebridge-koolnova/releases/tag/v1.0.0
