# Tapo Energy — Local Edition

A standalone Homebridge platform plugin that reads Tapo energy data locally over KLAP and publishes a Matter `ElectricalMeter` for Apple Home. **No Tapo cloud login or cloud API is used for device communication.**

## What it does

- Discovers Tapo devices on the LAN using UDP discovery (or probes configured IP addresses).
- Repeats UDP broadcast discovery on every polling cycle and probes configured plus previously known IP addresses. Newly found KLAP devices are added by stable Tapo device ID to the shared device registry and persisted in `devices.json`; rediscovery updates a changed IP instead of creating a duplicate. Temporary absence does not delete the device's cumulative energy counter.
- Newly discovered devices with valid energy telemetry are automatically included in the same aggregate account meter; unsupported devices are retained in the discovery registry but are not assigned invented energy readings.
- Authenticates locally using the configured Tapo account credentials; there is no cloud login or cloud API.
- Calls `get_device_info` and `get_energy_usage`, validating the KLAP response envelope and reading its `result`. It separately attempts `get_emeter_data` for live voltage/current; devices that do not support this method continue using the existing energy path.
- Publishes one virtual Matter `ElectricalMeter` for the whole Tapo installation, following the account-level model used by homebridge-evergy. The company and meter names are configurable. The default display name is `Tapo Energy Meter`, with `Tapo Energy` as manufacturer.
- The production Matter accessory is one aggregate `ElectricalMeter`, identified in Apple Home as an electricity-company meter: its display name defaults to `Tapo Energy Meter`, its manufacturer defaults to `Tapo Energy`, and its model is `Electric account`. This follows the identity fields used by Evergy/Opower. The experimental `ElectricalSensor` comparison is disabled by default and can only be enabled explicitly with `publishElectricalSensorTest: true`.
- Aggregates instantaneous active power and persistent cumulative energy across Tapo devices. Individual per-device readings and counters remain stored locally; separate Matter accessories are not published by default.
- Live account power is published only when every previously power-capable device is currently responding. If a known meter is offline, active power is reported as unavailable rather than presenting an incomplete sum. The stored cumulative energy remains available.
- Live power and cumulative energy measurements are refreshed in Matter on every successful Tapo poll. The cumulative energy value remains monotonic; its `endTimestamp` is the latest successful Tapo observation time, not an arbitrary publish-time clock. Per-device deltas are also retained in a 90-day hourly interval ledger in `energy.json`; individual KLAP polls within an hour are merged into one interval bucket. The Matter stack handles subscription reporting.
- Does not sum voltage or current into the account meter because those are per-circuit values, not additive quantities.
- Converts aggregate active power to Matter mW and cumulative energy from Wh to Matter mWh. Voltage/current are retained per device in local readings and history, but are not published as misleading account-level values.
- Stores per-sample power, voltage, current, Tapo daily/monthly counters and cumulative Wh in an append-only CSV archive; the JSON state file preserves per-device monotonic counters and the latest 5,000 samples. Existing seven-column CSV files are upgraded in place with an empty `current_a` field for older rows.
- Saves persistent cumulative counters and CSV reading history in Homebridge's `persist/tapo-energy/` directory.
- `publishPower` and `publishEnergy` affect the virtual account meter in Apple Home only; collection and per-device history continue.
- Legacy per-device Matter meters from earlier plugin builds are unregistered when the aggregate account meter is synchronized; stored device counters and CSV history are preserved.

## Homebridge statistics dashboard

The plugin includes a custom Homebridge UI in the Tapo Energy settings view. It shows:
- whole-installation live power (only when all known power-capable devices are online), accumulated energy, today's and current month's usage;
- per-device online state, power, voltage, current, daily/monthly counters and persistent cumulative counter;
- selectable 24-hour, 7-day and 30-day power history, with per-device filtering;
- CSV export for the selected period and device.

The dashboard reads a small atomic snapshot written by the polling process and the append-only local CSV archive. It does not depend on Matter being enabled or paired with Apple Home. The schema-based plugin settings remain available below the dashboard. Historical graph data is streamed from CSV rather than loading the full archive into memory.

## Install

This is the **Local Edition** of Tapo Energy. It is a separate package from the cloud-based `homebridge-tapo-energy-monitor` project. Install it from **Homebridge UI → Plugins** by searching for `homebridge-tapo-energy`, or with:

```sh
npm install -g homebridge-tapo-energy
```

**Latest release:** [Tapo Energy Local Edition v0.1.9](https://github.com/vitva/homebridge-tapo-energy/releases/tag/v0.1.9).

For a locally transferred npm tarball:

```sh
npm install -g ./homebridge-tapo-energy-0.1.9.tgz
```

Requires Homebridge 2.5+ with Matter enabled on the bridge.

### Add the meter to Apple Home

1. Enable Matter for the Tapo Energy child bridge in Homebridge's bridge settings and restart Homebridge.
2. In Homebridge UI, open the Tapo Energy child bridge menu and choose **Child Bridge Config**. Copy its **Matter** pairing code.
3. In Apple Home, choose **Add Accessory** and scan or enter that Matter code.

Use the Matter code, not the HomeKit/HAP QR code. Matter commissioning is separate from HomeKit pairing; the plugin does not need its HAP bridge paired to Apple Home.

If Matter is disabled, local Tapo polling and history continue, but no meter is published.

## Configuration

Add a Tapo account email/password. These credentials are used by the local KLAP handshake on the LAN. `hosts` can contain known Tapo IPs if broadcast discovery is blocked. `sweep` enables a bounded /24 scan.

## Important limits

Only KLAP devices that successfully answer `get_energy_usage` with numeric energy or power fields are included. The plugin does not invent energy support for switches, sensors, bulbs, or cameras that do not return those values.

Each new device's first valid monthly/daily reading establishes a baseline and is not counted as new consumption; subsequent increases are accumulated as interval energy. Existing saved cumulative counters are preserved on upgrade. The virtual account meter publishes the sum of the per-device counters and remains monotonic across restarts. It is not a factory lifetime counter: its starting point is the first reading collected by the plugin (or the previously persisted counter on upgrade). If the monthly field is temporarily unavailable but daily readings continue, the plugin bridges the gap with daily deltas and reconciles the monthly counter when it returns. If the device and server provide no usable readings for an entire period, exact missed consumption cannot be reconstructed from current daily/monthly values alone.

Automated tests and an independent Matter-controller runtime test pass. The automated Matter test uses a fixture; it verifies the Matter protocol exchange, including a `null` cumulative-energy value, but does not replace testing with every supported physical Tapo model or validating the Apple Home Energy UI on each iOS release.

## Source code

Repository: https://github.com/vitva/homebridge-tapo-energy

## Credits and licenses

The local KLAP and UDP discovery implementation is adapted from `pirates-killer/homebridge-tapo-hub` (Apache-2.0). The Matter meter registration structure is adapted from `tech4life2015/homebridge-evergy` (Apache-2.0). See `NOTICE` and `LICENSE`.

## Latest beta

Version `0.1.10-beta.35-interval-meter` aligns the Matter meter identity metadata with the account-meter pattern used by Evergy/Opower: the default display name is `Tapo Energy Meter`, manufacturer is `Tapo Energy`, and model is `Electric account`. The legacy generic `Electricity` meter name is migrated to the new default while explicit custom names are preserved. The experimental duplicate `ElectricalSensor` accessory is disabled by default and can be enabled only with `publishElectricalSensorTest: true`.

This beta adds a persistent 90-day hourly interval ledger, changes new-device accumulation so the first Tapo counter is a baseline rather than pre-install consumption, and publishes the latest successful observation timestamp to Matter. Existing saved cumulative totals, KLAP transport, CSV archive, dashboard format, and account-level ElectricalMeter identity are preserved. Automated CI and the Matter runtime test are required before publication; they do not establish that Apple Home will display the exact Energy Meter card or usage-history UI. That still requires verification in Apple Home after installing and pairing the beta.
