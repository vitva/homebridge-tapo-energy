# Historical audit: beta.98 — storage and Matter release audit

> Superseded for current archive-performance and account-scoped Matter status by `docs/RELEASE-AUDIT-beta101.md`.

## Scope

Reviewed the runtime path and its supporting tests in `platform.js`, `lib/energy.js`, `lib/history-chart.js`, `lib/csv-export.js`, `lib/maintenance.js`, `lib/utility-account.js`, `lib/meter-identity.js`, `lib/discovery.js`, `lib/transport/klap.js`, and `homebridge-ui/server.js`. Compared the production Matter meter declaration with the public `homebridge-evergy` implementation.

## Persistence findings

| Data | File | Normal write behavior | Recovery / retention |
|---|---|---|---|
| Per-device cumulative counters, latest samples, interval ledger | `energy.json` | Temporary file + atomic rename | CSV can restore latest cumulative counters; JSON keeps latest 5,000 samples and 400 days of hourly intervals |
| Full sample archive | `energy-history.csv` | Append-only during normal polling | Startup repairs an incomplete final row from JSON; legacy CSV schemas are migrated and backed up to `.bak` |
| Late-device account offsets | `energy-account-state.json` | Temporary file + atomic rename | Also embedded in each saved counter in `energy.json` |
| Discovered devices | `devices.json` | Temporary file + atomic rename | Cache only; rediscovery updates the IP by stable device ID |
| Dashboard snapshot | `dashboard.json` | Replaced atomically on polling | Rebuilt from live devices and saved counters |
| Utility/account/meter identity | `utility-account.json` | Temporary file + atomic rename, mode 0600 | Migrates the legacy installation UUID from `meter-identity.json` |

Normal polling does not truncate the CSV archive. The only intentional history deletion paths are the explicit maintenance actions in the Homebridge UI. `clearHistory` intentionally clears the local history archive; `deleteAllData` intentionally removes history and device cache. Both preserve the monotonic Matter cumulative counter and account identity. `resetAccumulation` clears the interval journal but preserves the cumulative counter and existing history.

## Counter and history logic

- Monthly readings accumulate by high-water mark; downward corrections do not reduce the lifetime total.
- Daily readings can bridge a temporary missing monthly field. When the monthly value returns, the counter reconciles without counting the same energy twice.
- A newly added device after account initialization gets a persisted baseline offset, so its historical month-to-date value is not injected into the whole-installation Matter meter.
- Chart aggregation keeps per-device baselines separate, merges CSV-derived deltas with the interval journal at device/hour granularity, and avoids double-counting overlapping hours.
- Empty chart buckets remain unknown rather than being fabricated as zero.
- CSV export uses the selected device and period and pages through large archives.

## Matter / Evergy comparison

The production accessory uses the same Matter device type and measurement-cluster shape as the referenced Evergy plugin:
- `ElectricalMeter`
- `electricalEnergyMeasurement.cumulativeEnergyImported` in mWh
- `electricalPowerMeasurement.activePower` in mW

The Tapo implementation publishes one synthetic whole-installation residential account. Per-device counters stay local and are aggregated into that account meter. The utility, account and meter records are stored in Homebridge accessory context for restoration and diagnostics. They are **not separate Matter clusters** and Apple Home does not display them as a utility-company account record.

Differences from Evergy are intentional: Tapo readings are collected locally through KLAP; the plugin does not sign in to a utility provider or Opower. Tapo active power is live and is published only when all known power-capable devices are online. The aggregate energy timestamp is conservatively based on the oldest contributing device observation.

## Boundaries and limitations

- The account cumulative value is a plugin-maintained monotonic total, not a factory lifetime meter reading. The first valid Tapo month-to-date/daily sample establishes the initial baseline.
- If a device and server provide no usable readings for an entire accounting period, exact missed consumption cannot be reconstructed from a later daily/monthly counter.
- The visible six-month option currently represents a fixed 180-day window grouped into 26 weekly buckets; it is not a variable-length six-calendar-month window.
- CI and fixture-based Matter tests do not prove compatibility with every physical Tapo model or the visual Energy card in Apple Home. Those require physical smoke tests.

## Beta.98 test additions

Regression tests cover:
1. Reconstructing the latest cumulative counter from CSV when `energy.json` is damaged.
2. Recovering a CSV sample written before a process stop but before the next JSON save.
3. Rebuilding a truncated final CSV row from the persisted JSON sample ring while retaining earlier rows.

No runtime energy calculation, data format, Matter measurement, account identity or pairing behavior is changed in beta.98.
