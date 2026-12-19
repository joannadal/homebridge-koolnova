# homebridge-koolnova

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
[![npm](https://img.shields.io/npm/v/homebridge-koolnova)](https://www.npmjs.com/package/homebridge-koolnova)
[![CI](https://github.com/joannadal/homebridge-koolnova/actions/workflows/ci.yml/badge.svg)](https://github.com/joannadal/homebridge-koolnova/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Homebridge](https://homebridge.io) plugin for **Koolnova** zoned climate systems (radiant floor heating and
air conditioning). Every zone of your installation shows up in Apple Home as a thermostat that you can
turn on and off, set to heat or cool and change the temperature of — and **changes made from the wall
thermostats or the Koolnova app show up in Apple Home within a minute**, without opening the Home app.

> **Unofficial plugin.** It is not affiliated with, endorsed or supported by Koolnova. It talks to the
> Koolnova cloud through the same (undocumented) API the Koolnova app uses, which may change without notice.

## Contents

- [Features](#features)
- [Why this plugin](#why-this-plugin)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [How it works in Apple Home](#how-it-works-in-apple-home)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Development](#development)
- [Credits](#credits)
- [License](#license)

## Features

- One HomeKit **thermostat per zone**: on/off, Heat / Cool / Auto, target temperature (15–30 °C in 0.5 °C
  steps), room temperature and, when the zone reports it, humidity.
- **Live state**: the state is read every 60 seconds (configurable) with a single request per installation,
  and every change is pushed to HomeKit, so automations and the Home app stay in sync with changes made
  anywhere else.
- **Your choice of Koolnova mode** for HomeKit's Heat, Cool and Auto (for example Heat = radiant floor,
  Auto = radiant floor + hot air), from drop-down lists in the Homebridge UI.
- **Tile colours that make sense**: orange when the installation is heating, blue when cooling, grey when
  the zone is off — or, if you prefer, orange and blue only while the room has not reached its target.
- Optional **mode switches** to choose any Koolnova mode (radiant floor, radiant floor + hot air, air
  conditioning…) from the Home app, Siri, scenes and automations — with the thermostats as simple on/off
  controls if you prefer.
- Optional **temperature sensor** per zone, for Home app automations based on the room temperature.
- Optional **fan speed** control in each zone (low, medium, high or auto).
- Optional **connection sensor** that opens when Koolnova stops answering (or, optionally, when the room
  temperatures freeze), so that the Home app can notify you.
- Optional **general switch** for the general stop of the installation.
- **Several installations** per account, each one independent of the others.
- Zones added or removed in the Koolnova app show up or go away **without restarting Homebridge**.
- **Quiet logs**: startup, commands from HomeKit, changes of mode or general stop, and problems. Everything
  else only in debug mode.
- Shows **"No Response"** instead of stale data when the Koolnova cloud or the control unit cannot be reached,
  and recovers by itself.
- No dependencies besides Homebridge.

## Why this plugin

Koolnova installations can be added to voice assistants and smart home platforms, but some of those
integrations only learn the state of a zone when they send it a command (we have seen it with Alexa and
SmartThings): a zone switched on from the wall thermostat or from the
Koolnova app keeps showing as off, and the room temperature is not updated. This plugin reads the state
directly from the Koolnova cloud, which the control unit keeps up to date (usually within seconds of a
change).

## Requirements

- A Koolnova installation connected to the Koolnova cloud: if it works in the Koolnova app, it works here.
- The username (or email) and password of your Koolnova app account.
- Homebridge 1.8 or 2.x on Node.js 20, 22, 24 or 26.

## Installation

From the Homebridge UI: **Plugins** → search for **Koolnova** → **Install**, then fill in the settings.

Or from the command line:

```sh
npm install -g homebridge-koolnova
```

Running the plugin as a [child bridge](https://github.com/homebridge/homebridge/wiki/Child-Bridges) is
recommended: it isolates it from your other plugins.

## Configuration

The easiest way is the plugin settings in the Homebridge UI. The equivalent `config.json` block is:

```json
{
  "platforms": [
    {
      "platform": "Koolnova",
      "name": "Koolnova",
      "username": "you@example.com",
      "password": "your-koolnova-password",
      "pollInterval": 60,
      "thermostatControl": "modes",
      "modes": {
        "heat": "4",
        "cool": "1",
        "auto": "6"
      },
      "modeSwitches": false,
      "tileColour": "mode",
      "temperatureSensors": false,
      "fanSpeed": false,
      "generalSwitch": false
    }
  ]
}
```

| Option                  | Default                 | Description                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `username`              | —                       | Username or email of your Koolnova app account.                                                                                                                                                                                                                                                                                                 |
| `password`              | —                       | Password of your Koolnova app account.                                                                                                                                                                                                                                                                                                          |
| `pollInterval`          | `60`                    | Seconds between reads of the state (15–600). Changes made outside HomeKit appear within this time.                                                                                                                                                                                                                                              |
| `thermostatControl`     | `"modes"`               | `"modes"`: the thermostat's Heat, Cool and Auto choose the Koolnova mode (see `modes`). `"onOff"`: the thermostat only turns the zone on and off: its menu offers Off and Auto, which means on in the mode of the installation; choose the mode with `modeSwitches`. Changing this option replaces the thermostats in the Home app (see below). |
| `modes.heat`            | `"4"`                   | Koolnova mode used for HomeKit **Heat** (see the table below), or `"none"` to hide Heat.                                                                                                                                                                                                                                                        |
| `modes.cool`            | `"1"`                   | Koolnova mode used for HomeKit **Cool**, or `"none"` to hide Cool.                                                                                                                                                                                                                                                                              |
| `modes.auto`            | `"6"`                   | Koolnova mode used for HomeKit **Auto**, or `"none"` to hide Auto.                                                                                                                                                                                                                                                                              |
| `modeSwitches`          | `false`                 | Adds an accessory with one switch per Koolnova mode, only one of them on, to choose the mode of the installation.                                                                                                                                                                                                                               |
| `modeSwitchesName`      | `"Climate mode"`        | Name of that accessory.                                                                                                                                                                                                                                                                                                                         |
| `modeSwitchModes`       | all                     | Modes that get a switch, for example `["4", "6", "1"]`.                                                                                                                                                                                                                                                                                         |
| `modeSwitchNames`       | —                       | Names of the switches, by mode value, for example `{"4": "Radiant floor"}`. HomeKit names cannot contain symbols such as `+`.                                                                                                                                                                                                                   |
| `tileColour`            | `"mode"`                | `"mode"`: tiles are orange (heating) or blue (cooling) while the zone runs in a heating or cooling mode. `"demand"`: only while the room temperature is below (heating) or above (cooling) the target; idle (grey) otherwise.                                                                                                                   |
| `temperatureSensors`    | `false`                 | Adds a temperature sensor to each zone. The Home app only offers sensors as automation triggers ("when the temperature drops below…").                                                                                                                                                                                                          |
| `fanSpeed`              | `false`                 | Adds a fan speed control to each zone (part of the zone's thermostat accessory).                                                                                                                                                                                                                                                                |
| `connectionSensor`      | `false`                 | Adds a contact sensor per installation that opens when there has been no data from Koolnova (the cloud or the control unit) for `connectionSensorDelay` minutes.                                                                                                                                                                                |
| `connectionSensorDelay` | `10`                    | Minutes without data before the connection sensor opens (1–120).                                                                                                                                                                                                                                                                                |
| `connectionSensorName`  | `"Koolnova connection"` | Name of that sensor.                                                                                                                                                                                                                                                                                                                            |
| `frozenDataHours`       | `0`                     | Hours without any change in the room temperatures after which the data is considered frozen (1–168; `0`: never). Then a warning is logged and the connection sensor opens. See below.                                                                                                                                                           |
| `generalSwitch`         | `false`                 | Adds a switch for the general stop of each installation.                                                                                                                                                                                                                                                                                        |
| `generalSwitchName`     | `"Climate control"`     | Name of that switch.                                                                                                                                                                                                                                                                                                                            |
| `logChanges`            | `false`                 | Also log, as normal messages, the zones switched on or off and the setpoints changed outside HomeKit. Otherwise they are only logged in debug mode.                                                                                                                                                                                             |
| `excludeZones`          | `[]`                    | Names of zones (as in the Koolnova app) that should not appear in HomeKit.                                                                                                                                                                                                                                                                      |
| `installationIds`       | all                     | Ids of the installations to publish, for accounts with several. Unknown ids are logged at startup together with the available ones.                                                                                                                                                                                                             |
| `credentialsFile`       | —                       | Alternative to `username`/`password`: path of a JSON file `{"username": "...", "password": "..."}` readable only by the Homebridge user. If neither is set, `<Homebridge storage>/koolnova/credentials.json` is used when it exists.                                                                                                            |

### Koolnova modes

| Value | Koolnova mode                    | Shown in HomeKit as |
| ----- | -------------------------------- | ------------------- |
| `1`   | Cool (air conditioning)          | cooling (blue)      |
| `2`   | Heat (hot air)                   | heating (orange)    |
| `4`   | Radiant floor heating            | heating (orange)    |
| `5`   | Radiant floor cooling + cold air | cooling (blue)      |
| `6`   | Radiant floor heating + hot air  | heating (orange)    |

Only the modes **enabled in the installation** are offered (the same ones as in the Koolnova app: the plugin
reads them from Koolnova and follows changes). Choose in `modes` which of them HomeKit's Heat, Cool and Auto select. A mode that is not mapped to any of them
(for example `2` when Heat is `4`) is still shown correctly as heating or cooling. Mode `4` has been seen on a real
installation and modes `1` and `2` are also used by other integrations; `5` and `6` are inferred from the
modes offered by the Koolnova app and from other integrations. Please open an issue if a mode behaves
differently on your installation.

## How it works in Apple Home

- **The mode belongs to the installation, not to the zone.** Koolnova has a single operating mode for the
  whole installation, so choosing Heat, Cool or Auto on one zone changes it for every zone (they all turn
  orange or blue). The log says so when it happens.
- **On/off thermostats** (`thermostatControl: "onOff"`): the mode menu of each thermostat offers Off and
  Auto, which means on in the mode of the installation, so it works as the zone's on/off switch; the tile
  colour still shows whether it heats or cools. The menu never changes, because the Home app keeps the menu
  options of a thermostat it already knows. For the same reason, changing `thermostatControl` publishes new
  thermostats: the Home app keeps their rooms and names, but scenes and automations that used them must be
  set up again. The target temperature works as always.
- **Mode switches** (optional): one switch per Koolnova mode in a "Climate mode" accessory; the one that is on
  is the mode of the installation. Turning another one on changes the mode of every zone; the switch of the
  current mode cannot be turned off, because the installation always has a mode. Useful with Siri ("turn on
  radiant floor heating") and in scenes and automations.
- **Off turns off only that zone.** Heat, Cool or Auto on a zone that is off turns it back on.
- **General stop.** While the general stop is on, Koolnova reports every zone as off, and so does HomeKit.
  Turning a zone on from HomeKit lifts the stop and turns that zone on, but the control unit then also turns
  back on, by itself and within a few minutes, the zones that were on before the stop: this is how Koolnova
  works, and the plugin cannot know which zones those are. Turn them off afterwards if you do not want them.
- **One target temperature.** Koolnova zones have a single setpoint in every mode, so Auto shows one
  temperature instead of a range.
- **Tile colour.** By default it follows the mode of the installation (orange for heating modes, blue for
  cooling modes). With `tileColour` set to `"demand"`, a zone is shown as heating only while its temperature
  is below the target (or cooling while it is above), which is an estimate: Koolnova does not report whether
  a zone is actually calling for heat.
- **Temperature sensors** (optional) show the same room temperature as the thermostat, as a sensor that can
  trigger Home app automations.
- **Fan speed** (optional): each zone gets a fan control, linked to its thermostat (open the thermostat in
  the Home app, or show them as separate tiles). Low, medium and high are the three steps of the speed
  slider, and auto is the fan's automatic mode. Turning the fan off or on turns the zone off or on, like the
  thermostat. It shows as blowing air only in the modes that use air.
- **Connection sensor** (optional): closed while Koolnova answers, open when there has been no data from the
  cloud, or the control unit has been offline, for `connectionSensorDelay` minutes (10 by default). In the Home
  app, open the sensor's settings and turn on its notifications to get an alert on your iPhone. It also
  works when the outage started before Homebridge, as long as the sensor already existed, and it counts an
  offline control unit from the moment Koolnova lost it.
- **Frozen data** (optional, `frozenDataHours`): sometimes the control unit loses its room thermostats but keeps
  reporting the last temperatures, so everything looks fine while nothing is regulated. With
  `frozenDataHours` set (for example `24`), if no room temperature changes for that long the plugin logs a
  warning and opens the connection sensor at once; it closes as soon as a temperature changes. Restarting the
  control unit usually fixes it. The last temperatures are kept in `<Homebridge storage>/koolnova/state.json`,
  so a restart of Homebridge does not restart the count.
- **New and removed zones.** Zones added in the Koolnova app appear at the next read. A zone that disappears
  is removed from HomeKit after three reads in a row without it, so a hiccup of the cloud never removes
  anything. The same applies at startup: a zone or installation known from Homebridge's cache that is missing
  from Koolnova's first answer is kept (a missing zone shows "No Response") and removed only if it is still
  missing after three reads. An empty answer from Koolnova is treated as an error, never as "no zones".
- **Latency.** The control unit updates the Koolnova cloud within seconds of a change, and the plugin reads it
  every `pollInterval` seconds: changes made outside HomeKit appear within about a minute with the default.
  After a command from HomeKit the plugin re-reads the state 5 seconds later, and keeps showing the requested
  value for up to 90 seconds while the cloud catches up, so the tile does not flicker. If Koolnova does not
  apply a command, the plugin shows the real value again and logs a warning.
- **General switch** (optional): on means the installation is running; off sets the general stop, and every
  zone shows as off while it is on.
- **Commands run one at a time**, in the order they arrive, so that a scene that changes several zones does
  not send the same change twice.
- **"No Response".** If the state cannot be read for three polling intervals (at least 3 minutes), or the
  Koolnova control unit reports that it is offline, the zones show "No Response" until the data is fresh
  again.
- **Several installations** are independent: if one cannot be read at startup, the others start anyway and
  that one is retried (its accessories are kept in HomeKit meanwhile).

## Security and privacy

- The plugin only talks to `https://api.koolnova.com`, the Koolnova cloud. Nothing is sent anywhere else.
- The password is only used to log in. The session tokens returned by Koolnova are kept in
  `<Homebridge storage>/koolnova/tokens.json`, created with permissions `600`, and reused across restarts, so
  the plugin does not log in every time.
- Passwords and tokens are never written to the log.
- Settings saved from the Homebridge UI end up in Homebridge's `config.json`, like any other plugin. If you
  prefer not to keep the password there, use `credentialsFile` instead (with permissions `600`).

## Troubleshooting

| Message in the log                                                       | What to do                                                                                                                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Koolnova rejected the login … check the username and password`          | Log in to the Koolnova app with the same username and password. The plugin retries after 1, 2, 5 and then every 10 minutes.                                                                       |
| `No Koolnova account configured … will not start until it is configured` | Fill in `username` and `password` (or `credentialsFile`) and restart Homebridge.                                                                                                                  |
| `Could not read the state from Koolnova`                                 | The cloud could not be reached. It is logged once (and then every 30 failures); the zones show "No Response" if it lasts. It recovers by itself.                                                  |
| `The Koolnova control unit is offline`                                   | The control unit lost its connection to the cloud: check its Wi-Fi in the Koolnova app.                                                                                                           |
| `No room temperature has changed for … h`                                | The control unit may have lost the room thermostats (only with `frozenDataHours`). Check the temperatures in the Koolnova app and restart the control unit (switch its power off for 30 seconds). |
| `Koolnova did not apply …`                                               | Koolnova accepted a command but the installation did not change in 90 seconds. Try the same change in the Koolnova app.                                                                           |
| `Installation(s) … not found`                                            | Check `installationIds` against the list of available installations in the same message.                                                                                                          |

The log only shows the startup, the commands sent from HomeKit, changes of mode and general stop, and
problems. Set `logChanges` to also see the changes made outside HomeKit, or start Homebridge with debug
logging (`-D`, or **Homebridge Debug Mode** in the UI settings) to see every change, including temperatures.

## Limitations

- The ventilation and dehumidification modes, eco mode and the efficiency settings are not exposed
  (HomeKit has no good equivalent; contributions are welcome).
- The state is polled: the Koolnova cloud offers no push channel.
- The Koolnova API is not documented. If Koolnova changes it, the plugin may stop working until it is
  updated: the log will show it.

## Development

```sh
git clone https://github.com/joannadal/homebridge-koolnova.git
cd homebridge-koolnova
npm install
npm test        # unit and integration tests (fake Koolnova cloud, real HomeKit types)
npm run lint    # ESLint, Prettier and type checking (TypeScript on the JavaScript code)
```

The tests never contact the real Koolnova cloud: `test/helpers/mock-koolnova.js` is a fake API server that
also simulates the delay with which the real cloud applies changes.

Project layout:

| File                       | Purpose                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| `index.js`                 | Registers the platform with Homebridge.                                   |
| `lib/platform.js`          | Configuration, discovery of installations and zones, HomeKit accessories. |
| `lib/installation.js`      | State and polling of one installation, commands.                          |
| `lib/zone-accessory.js`    | A zone as a HomeKit thermostat.                                           |
| `lib/general-switch.js`    | Optional switch for the general stop.                                     |
| `lib/zone-fan.js`          | Optional fan speed control of a zone.                                     |
| `lib/connection-sensor.js` | Optional sensor that opens when Koolnova stops answering.                 |
| `lib/mode-switches.js`     | Optional switches to choose the mode of the installation.                 |
| `lib/modes.js`             | Koolnova modes and their mapping to HomeKit.                              |
| `lib/api.js`               | Koolnova cloud API client (login, session refresh, requests).             |

What is known about the Koolnova cloud API:

| Purpose                      | Request                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Log in                       | `POST /auth/v2/login/` `{"username", "password"}` → `access_token`, `refresh_token` (JWTs)                                                                                                                                                                                                                               |
| Refresh the session          | `POST /auth/v2/token/refresh/` `{"refresh"}` → `access`                                                                                                                                                                                                                                                                  |
| Installations                | `GET /projects/?page=1&page_size=50` → `data[]` with `id`, `name`, `topic.id`                                                                                                                                                                                                                                            |
| Zones and installation state | `GET /topics/sensors/?project_id=<id>&page=1&page_size=50` → `data[]` with `id`, `name`, `status` (`"03"` on, `"02"` off), `temperature`, `setpoint_temperature`, `humidity`, `speed` (`"1"` low, `"2"` medium, `"3"` high, `"4"` auto), and `topic_info` (`mode`, `is_stop`, `is_online`, `offline_since`, `last_sync`) |
| Change a zone                | `PATCH /topics/sensors/<zone id>/` `{"status"}`, `{"setpoint_temperature"}` or `{"speed"}`                                                                                                                                                                                                                               |
| Change the installation      | `PATCH /topics/<topic id>/` `{"mode"}` or `{"is_stop"}`                                                                                                                                                                                                                                                                  |

Requests need a `User-Agent` of their own (the API answers generic HTTP client user agents with a 404) and
`Authorization: Bearer <access token>`.

Releases are published to npm by GitHub Actions (`.github/workflows/publish.yml`) when a GitHub release is
published, with npm trusted publishing and provenance: update `CHANGELOG.md` and the version in
`package.json`, push, and publish a release whose tag is `v<version>`.

Issues and pull requests are welcome. Please run `npm test` and `npm run lint` before opening a pull request.

## Credits

What is known about the Koolnova cloud API comes from these open-source projects (MIT licensed):

- [Kloodnova](https://github.com/benbox69/ha-kloodnova), a Home Assistant integration.
- [KoolControl](https://github.com/mikavero/koolcontrol), a web app to control Koolnova installations.

## License

[MIT](LICENSE). Koolnova is a trademark of its owner; this project is not affiliated with it.
