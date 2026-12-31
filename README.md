# Tapo Energy — Local Edition

## Beta 0.1.10-beta.105 — Tapo Hub runtime migration

This beta candidate moves device discovery, transport, accessory lifecycle and device polling onto the Tapo Hub beta.4 runtime while retaining the Energy Edition accounting layer, local energy history, aggregate Matter meter and dashboard. It is intended for controlled real-device validation before any stable release.


A standalone Homebridge platform plugin that reads Tapo energy data locally over KLAP, TPAP or legacy AES securePassthrough and publishes a Matter `ElectricalMeter` for Apple Home. **No Tapo cloud login or cloud API is used for device communication.** KLAP is used when Third-Party Compatibility is enabled; newer TPAP or legacy AES securePassthrough authentication is supported on compatible firmware when it is disabled.

## Individual Matter outlet parity with Tapo Hub

Power-capable Tapo plugs published individually use Matter `OnOffOutlet` with `onOff` and `electricalPowerMeasurement.activePower` (mW). The `matterEnergyMode` setting selects the only Matter source of cumulative energy: `account` (default) publishes it on the aggregate `ElectricalMeter`, while `individual` publishes each plug's `electricalEnergyMeasurement.cumulativeEnergyImported` (mWh) and leaves the aggregate meter's cumulative value unpublished. The existing `publishEnergy` option is a master switch for the selected source. Individual outlet energy features are declared at commissioning, using the saved per-device counter (zero until a first baseline is available); reports are limited to one per minute, matching Tapo Hub. Switching modes retires and re-registers the individual Matter outlet endpoint so its feature map matches the selected mode. This changes only Matter publication; local counters, account offsets, interval ledger, CSV archive, charts and exports remain unchanged.

## Beta 0.1.10-beta.102 — selectable Matter energy source

Adds the `matterEnergyMode` setting: `account` (default) publishes cumulative energy only on the aggregate ElectricalMeter, while `individual` publishes it only on individual Matter outlets. The existing `publishEnergy` option is the master switch. Live power and on/off control remain available in both modes. Matter endpoints are re-commissioned when the selected feature set changes; local counters, offsets, archive, charts and exports are not reset.

## Beta 0.1.10-beta.100 — account-scoped Matter identity

- Matter ElectricalMeter UUID now includes the persistent electricity-account ID, matching Evergy's account-scoped identity model.
- Matter serialNumber remains the compact stable TAPO account number derived from the account ID, within Matter's 32-character Basic Information limit.
- The accessory context explicitly retains utility ID, account ID, meter ID and meter-to-account link.
- The former installation-wide Matter UUID is retired when restored; this requires commissioning the new account-scoped meter in Apple Home.
- Energy calculations, history files, cumulative counters and Matter measurement clusters are unchanged.

## Beta 0.1.10-beta.98 — storage recovery audit

Adds regression coverage for recovery of cumulative counters from the append-only CSV archive, recovery after an interrupted JSON save, and repair of a truncated CSV tail from persisted JSON samples. The Matter meter identity, energy calculations and existing data format are unchanged.

## Beta 0.1.10-beta.97 — dashboard locale fix

Fixes a JavaScript variable collision that prevented the dashboard statistics request from completing. The device table row variable no longer shadows the locale translation helper. Adds a regression assertion. No energy calculations, archive format, Matter measurement or accessory identity changes.

## Beta 0.1.10-beta.80 — Tapo hub filtering

Tapo H100/H200 hubs and devices identified by Tapo as hubs are excluded during UDP discovery. Previously cached hubs are removed from the device registry before polling, so the plugin no longer attempts energy requests against devices that do not provide energy telemetry. Supported plugs, cumulative counters, Matter meter identity, history and chart behavior are unchanged.

## Polling cadence

- HomeKit on/off and accessory state refresh: every 3 seconds.
- Matter outlet full telemetry and energy sampling: every 10 seconds by default (configurable with `matterPollSeconds`).
- Other device telemetry: every 30 seconds by default (configurable with `pollSeconds`).
- The scheduler ticks at the faster configured cadence; each device is sampled only when its own deadline is due.
- UDP device discovery: every 2 minutes, independently of telemetry sampling.
- H100 child-device reconciliation: every 60 seconds.
- Cumulative Matter energy reports remain rate-limited to at most once per minute; the local energy counters and hourly archive continue to be maintained independently of Matter publication.

## What it does

- Discovers supported Tapo energy devices on the LAN using UDP discovery (or probes configured IP addresses). Tapo H100/H200 hubs and other devices identified as hubs are filtered out before KLAP polling because they do not provide energy measurements.
- Repeats UDP discovery every two minutes and probes configured plus previously known IP addresses. Telemetry polling continues every 10 seconds by default between discovery rounds. Newly found KLAP devices are added by stable Tapo device ID to the shared device registry and persisted in `devices.json`; rediscovery updates a changed IP instead of creating a duplicate. Temporary absence does not delete the device's cumulative energy counter.
- Newly discovered devices with valid energy telemetry are added to the local ledger. Once the account meter has been initialized, a newly added device's historical month-to-date baseline is excluded from the aggregate Matter total; only consumption measured after its first successful sample contributes. This prevents a false upward jump when adding devices.
- Authenticates locally using the configured Tapo account credentials; there is no cloud login or cloud API.
- Publishes supported Tapo devices separately from the virtual energy meter. Direct plugs/outlets, switches, and bulbs use HomeKit accessories; H100 child S200 buttons and T100 motion sensors are exposed through the hub's local child-control and trigger-log API. Supported power-capable plugs can instead use an individual Matter outlet with on/off and electrical measurements, while the installation-wide ElectricalMeter remains separate.
- The custom UI lists discovered devices and H100 children and stores per-device visibility and entity choice. Available representations depend on the detected model: outlet, switch, fan, valve, lightbulb, button, or motion sensor. Unsupported devices can be hidden, but are not given fabricated controls. Configuration changes require a Homebridge restart to take effect.
- HomeKit state refresh is independent of energy sampling. Device visibility and entity choices do not stop local polling or delete per-device counters, hourly intervals, CSV history, or aggregate energy totals. H100 children are reconciled as the hub's child list changes.
- Calls `get_device_info` and `get_energy_usage`, validating the KLAP response envelope and reading its `result`. It separately attempts `get_emeter_data` for live voltage/current; devices that do not support this method continue using the existing energy path.
- Models the installation as a virtual utility → residential electricity account → electricity meter, then publishes one aggregate Matter `ElectricalMeter` for that account. The experimental `ElectricalSensor` comparison is disabled by default and can only be enabled explicitly with `publishElectricalSensorTest: true`.
- Aggregates instantaneous active power and persistent cumulative energy across Tapo devices. Individual per-device readings and counters remain stored locally; individual Matter outlet publication follows the selected `matterEnergyMode`; cumulative energy is published in only one selected location.
- Live account power is published only when every previously power-capable device is currently responding. If a known meter is offline, active power is reported as unavailable rather than presenting an incomplete sum. The stored cumulative energy remains available.
- Live power and cumulative energy measurements are published to Matter only when their values change, avoiding duplicate cumulative-energy events on every polling cycle. The cumulative energy value remains monotonic; its `endTimestamp` is derived from the oldest latest observation among contributing devices, so it does not claim the aggregate is newer than its stalest input. Per-device deltas are also retained in a 400-day hourly interval ledger in `energy.json`; individual KLAP polls within an hour are merged into one interval bucket. The Matter stack handles subscription reporting.
- Does not sum voltage or current into the account meter because those are per-circuit values, not additive quantities.
- Matches the Evergy meter's published measurement shape: `electricalPowerMeasurement.activePower` and `electricalEnergyMeasurement.cumulativeEnergyImported`. Aggregate active power is converted to Matter mW and cumulative energy from Wh to Matter mWh. Voltage/current remain in per-device local readings and history; they are not declared on the aggregate Matter meter because they are not additive.
- Stores per-sample power, voltage, current, Tapo daily/monthly counters and cumulative Wh in an append-only CSV archive; the JSON state file preserves per-device monotonic counters and the latest 5,000 samples. If CSV writing is interrupted, the interval ledger can reconstruct missing hourly cumulative checkpoints for the full annual chart window. Existing seven-column CSV files are upgraded in place with an empty `current_a` field for older rows.
- Saves persistent cumulative counters and CSV reading history in Homebridge's `persist/tapo-energy/` directory. The virtual account and meter registry is stored separately in `persist/tapo-energy/utility-account.json` with restrictive file permissions; it contains only generated identifiers, utility ID and creation time, never Tapo credentials.
- `publishPower` controls account-level live power. `publishEnergy` is the master switch for cumulative energy, and `matterEnergyMode` selects whether that value is published by the account-level ElectricalMeter or by individual Matter outlets; local collection and per-device history continue in either mode.
- Legacy per-device Matter meters from earlier plugin builds are unregistered when the aggregate account meter is synchronized; stored device counters and CSV history are preserved.


## Utility account and Matter registration

The production accessory deliberately follows the same Matter registration shape as Evergy:

- Matter device type: `ElectricalMeter`.
- Display name: `Tapo Energy Meter` by default (or the configured meter name).
- Manufacturer: `Tapo Energy` by default (or the configured company name).
- Model: `Electric account`.
- Serial number: a stable account number derived from the installation UUID. The beta36 installation identity is migrated so an upgrade does not change this serial or the existing Matter accessory UUID.
- `electricalEnergyMeasurement`: `cumulativeEnergyImported`, expressed in mWh, with an observation `endTimestamp`.
- `electricalPowerMeasurement`: `activePower`, expressed in mW.

The aggregate meter does not declare `voltage` or `activeCurrent`, and does not add a separate `ElectricalUtilityMeter` device type or `meterIdentification` cluster: Evergy itself registers `ElectricalMeter` with the two measurement clusters above. The account and meter objects are also saved in Homebridge accessory context for local restoration and diagnostics; that context is not a Matter cluster and is not exposed to Apple Home as utility-account data.

Tapo authentication remains a real local KLAP handshake against each device using the configured Tapo credentials. There is no imitation of Evergy's PingOne/Opower remote sign-in, and no credentials or credential fingerprints are written into the account registry. One virtual residential account represents the whole Tapo installation; individual plug counters remain separate in the local ledger and are summed for that account's meter.

A new meter is not commissioned until a valid cumulative-energy baseline exists, matching Evergy's practice of registering a meter only when it has an account read. On restart, a restored Matter meter is left intact if its local baseline is temporarily unavailable; once the baseline is available, the plugin refreshes its measurements through the normal Matter update path.

## Homebridge statistics dashboard

The plugin includes a custom Homebridge UI in the Tapo Energy settings view. It shows:
- whole-installation live power (only when all known power-capable devices are online), accumulated energy, today's and current month's usage;
- per-device online state, power, voltage, current, daily/monthly counters and persistent cumulative counter;
- selectable 24-hour, 7-day, 30-day, 60-day, 90-day, six-month (180-day / 26-week) and 12-month power history, with per-device filtering;
- CSV export for the selected period and device.

The dashboard reads a small atomic snapshot written by the polling process and the append-only local CSV archive. It does not depend on Matter being enabled or paired with Apple Home. The schema-based plugin settings remain available below the dashboard. Historical graph data is streamed from CSV rather than loading the full archive into memory.

## Install

This is the **Local Edition** of Tapo Energy. It is a separate package from the cloud-based `homebridge-tapo-energy-monitor` project. Install it from **Homebridge UI → Plugins** by searching for `homebridge-tapo-energy`, or with:

```sh
npm install -g homebridge-tapo-energy
```

**Latest published beta:** [Tapo Energy Local Edition 0.1.10-beta.103](https://www.npmjs.com/package/homebridge-tapo-energy?activeTab=versions).

For a locally transferred npm tarball:

```sh
npm install -g ./homebridge-tapo-energy-0.1.10-beta.102.tgz
```

Requires Homebridge 2.5+ with Matter enabled on the bridge.

### Add the meter to Apple Home

1. Enable Matter for the Tapo Energy child bridge in Homebridge's bridge settings and restart Homebridge.
2. In Homebridge UI, open the Tapo Energy child bridge menu and choose **Child Bridge Config**. Copy its **Matter** pairing code.
3. In Apple Home, choose **Add Accessory** and scan or enter that Matter code.

Use the Matter code, not the HomeKit/HAP QR code. Matter commissioning is separate from HomeKit pairing; the plugin does not need its HAP bridge paired to Apple Home.

If Matter is disabled, local Tapo polling and history continue, but no meter is published.

## Configuration

Add a Tapo account email/password. These credentials are used by the local KLAP handshake on the LAN. `hosts` can contain known Tapo IPs if broadcast discovery is blocked. `sweep` enables a bounded /24 scan. The `timeZone` setting is a dropdown containing UTC and all IANA time zones supported by the runtime. Choose automatic mode to use the Homebridge host's local timezone, or select a specific zone such as `Europe/Moscow`. The resolved zone is shared by daily/monthly counter rollover, chart bucket boundaries, chart labels, selected chart position and CSV timestamps, so the display does not switch to the phone or browser timezone.

## Important limits

Only KLAP devices that successfully answer `get_energy_usage` with numeric energy or power fields are included. The plugin does not invent energy support for switches, sensors, bulbs, or cameras that do not return those values.

Each new device's first valid monthly/daily reading establishes a baseline and is not counted as new consumption; subsequent increases are accumulated as interval energy. Existing saved cumulative counters are preserved on upgrade. The virtual account meter publishes the sum of the per-device counters after excluding late-device baseline offsets and remains monotonic across restarts. Resetting the interval ledger or deleting local history never decreases the Matter cumulative value; the stable Matter identity cannot be reset to zero safely. It is not a factory lifetime counter: its starting point is the first reading collected by the plugin (or the previously persisted counter on upgrade). If the monthly field is temporarily unavailable but daily readings continue, the plugin bridges the gap with daily deltas and reconciles the monthly counter when it returns. If the device and server provide no usable readings for an entire period, exact missed consumption cannot be reconstructed from current daily/monthly values alone.

Automated tests and an independent Matter-controller runtime test pass. The automated Matter test uses a fixture; it verifies the Matter protocol exchange, including a `null` cumulative-energy value, but does not replace testing with every supported physical Tapo model or validating the Apple Home Energy UI on each iOS release.

## Source code

Repository: https://github.com/vitva/homebridge-tapo-energy

## Credits and licenses

The local KLAP and UDP discovery implementation is adapted from `pirates-killer/homebridge-tapo-hub` (Apache-2.0). The Matter meter registration structure is adapted from `tech4life2015/homebridge-evergy` (Apache-2.0). See `NOTICE` and `LICENSE`.

## Beta 0.1.10-beta.40-matter-timestamp

Version `0.1.10-beta.40-matter-timestamp` refreshes the Matter energy measurement when either cumulative energy or its `endTimestamp` changes, while suppressing reports when both remain unchanged. It retains beta.39's late-device offset policy: devices first seen after account initialization contribute only consumption observed after their first baseline.

Version `0.1.10-beta.39-energy-hardening` hardens the aggregate account counter against late-added devices, keeps Matter cumulative values monotonic during maintenance operations, recovers counters from CSV if the JSON state is damaged, repairs CSV tail recovery for missing same-timestamp device rows, reduces history-chart memory use, and avoids duplicate Matter measurement updates. It preserves the beta38 utility/account/meter identity. It migrates the beta36 installation UUID, preserving the existing serial number and Matter accessory UUID. The Matter payload is aligned with Evergy's `ElectricalMeter` identity and measurement-cluster shape; the interval ledger, local KLAP data collection, CSV history and dashboard remain in place. Automated CI tests exercise Homebridge's Matter server and commission an independent Matter controller to read cumulative energy and active power. They do not prove how Apple Home will render the Energy card or its history UI; that still requires physical verification in Apple Home.


## Beta 0.1.10-beta.41-history-backfill

Restores dashboard history across upgrades by rebuilding hourly buckets from the existing cumulative CSV archive and merging the newer interval journal with per-device/hour precedence to avoid double counting. The persistent aggregate Matter counter, account identity and device baselines are unchanged.


## Beta 0.1.10-beta.42-reset-label

Changes only the dashboard button caption from «Сбросить интервал учёта» to «Сбросить интервал». The reset endpoint, confirmation text, maintenance behavior and interval/history logic are unchanged.


## Beta 0.1.10-beta.64-chart-font-csv

Unifies chart axis label typography at 12 px across all periods and aligns CSV export date windows with the selected chart range, including calendar-based annual history. No changes to KLAP polling, cumulative energy counters, utility/account identity, Matter accessory UUID, or pairing behavior.


## Beta 0.1.10-beta.65-calendar-archive

Corrects daily and weekly chart bucket boundaries to follow calendar midnights in the configured time zone across daylight-saving transitions. The 24-hour and 7-day views remain exact rolling elapsed-hour windows. Extends the hourly interval recovery ledger to 400 days and reconstructs missing hourly cumulative checkpoints into the CSV archive after interrupted CSV writes. The Matter cumulative counter, KLAP polling, account identity and accessory pairing are unchanged.


## Beta 0.1.10-beta.69-chart-boundary-colors

Marks every local day boundary in the 7-day chart orange so all seven day markers are visible. Marks the first and last day of each month blue in the 24-hour and 30/60/90-day views, with blue taking priority at month transitions. The six-month and annual views remain neutral. Colors follow the configured timezone; energy calculations, history buckets, Matter counters, accessory identity and pairing are unchanged.

## Beta 0.1.10-beta.68-timezone-select-axis-boundaries

Adds a complete IANA timezone dropdown (including UTC and automatic Homebridge-host timezone). Corrects hourly date labels so the 24-hour chart identifies its starting date and any local date transition, while the 7-day chart labels every local day boundary even in half-hour/quarter-hour offset zones. Orange boundary labels are limited to actual Monday/month-start transitions in hourly and daily views; six-month weekly and annual monthly labels remain neutral. Selected chart position and tooltips consistently use the resolved timezone.

## Beta 0.1.10-beta.67-timezone-dashboard-layout

Uses one resolved IANA timezone across Homebridge counter rollovers, dashboard snapshots, history aggregation and chart labels. An empty setting automatically follows the Homebridge host; an explicit value such as `Europe/Moscow` overrides it. The chart keeps a stable vertical footprint while history is loading or temporarily unavailable, and the selected-period summary panel retains a fixed minimum height. Matter counters, accessory identity and pairing are unchanged.

## Beta 0.1.10-beta.66-chart-time-labels

Adds minute precision to hourly labels in the 24-hour and 7-day charts (for example, 17:00). Highlights the starts of new calendar weeks and months in orange across daily and hourly views, and highlights each weekly or monthly period label in the six-month and annual views. Chart data, bucket boundaries, energy calculations, Matter counters and pairing are unchanged.


## Development: Tapo Hub beta.3 parity migration

The `migration/tapo-hub-beta3-runtime` branch is being reconciled against the pinned upstream Tapo Hub `v1.0.0-beta.3` implementation. Common discovery, device management, scheduling, HomeKit/Matter, relay, sensor, camera and UI behavior are being ported while the Energy Edition accounting and history subsystem remains separate. This migration is not yet a release and should not be treated as a statement that every upstream device family is already enabled in the runtime.

See [the parity ledger](docs/UPSTREAM-BETA3-MIGRATION.md) for the exact reference commit and integration status.
