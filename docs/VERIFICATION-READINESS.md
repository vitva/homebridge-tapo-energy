# Homebridge verification readiness

This file tracks the Local Edition against the Homebridge Verified Plugins criteria. It is a maintainer checklist, not a claim of approval.

Official criteria: https://github.com/homebridge/homebridge/wiki/Verified-Plugins
Request process: https://github.com/homebridge/plugins

## Criteria

| Requirement | Current state | Evidence / remaining work |
|---|---|---|
| Dynamic platform | Pass | Registers one dynamic platform from `index.js`. |
| Distinct functionality from existing verified plugins | Pending review | Local Tapo KLAP telemetry, per-device cumulative counters, one account-scoped Matter ElectricalMeter, and local history/CSV. Formal comparison and maintainer review are still required. |
| Public GitHub repository with issues enabled | Pass | Repository is public and Issues are enabled. |
| npm package published | Beta published | Beta versions are published. A stable release is not implied by beta publication. |
| GitHub release for every published version | Pending | npm beta publication currently runs through Actions; matching GitHub Releases and release notes still need to be created where required. |
| Node.js 22.20+, 24 and 26 | Pass in CI | Matrix tests the declared minimum Node 22.20.0 and current Node 24/26 lines. |
| Successful installation | CI pass; hardware smoke test pending | CI installs dependencies and packs the plugin. A clean install and restart on a separate physical Homebridge host remains a release smoke test. |
| Does not start unless configured | Pass | The platform remains idle without Tapo credentials. |
| No host-modifying postinstall scripts | Pass | No install/postinstall lifecycle script is defined. |
| No TTY or non-standard startup parameters | Pass by design | Uses the standard Homebridge dynamic platform and plugin UI. |
| Homebridge Plugin Settings GUI | Pass | Ships `config.schema.json`, custom UI entry point and UI server. |
| No analytics or tracking | Pass by inspection | No analytics integration is present. |
| Persistent files inside Homebridge storage | Pass by inspection and tests | Energy state, account offsets, device cache, dashboard snapshot and history are under `api.user.storagePath()/tapo-energy`. |
| Errors caught and logged | Partial | Polling, Matter publication, archive recovery and UI requests have guarded failure paths. More physical-device and filesystem fault-injection tests remain useful. |

## Local data and Matter invariants

- `energy-history.csv` is the append-only sample archive during normal polling. Legacy CSV schemas are migrated with a one-time `.bak` copy.
- `energy.json` stores per-device monotonic counters, the newest 5,000 JSON samples and the 400-day hourly interval journal. It is written to a temporary file and atomically renamed.
- `energy-account-state.json` separately persists account initialization and late-device offsets.
- Startup reconciles cumulative counters from the latest valid CSV sample if JSON state is missing, damaged or behind. A truncated final CSV record can be reconstructed from persisted JSON rows.
- Explicit maintenance actions are the only normal paths that clear history/cache files. They preserve the cumulative Matter counter and stable account identity; clearing history is intentionally destructive to the local history archive.
- Matter publishes one account-scoped `ElectricalMeter` with `cumulativeEnergyImported` (mWh) and `activePower` (mW). Per-device readings are aggregated into that single account meter; no per-device Matter meters are published. The utility/account registry is internal accessory context, not a separate Matter cluster and not account data displayed by Apple Home.
- The production meter UUID is derived from the stable account ID and persisted in `utility-account.json`. Migration from the earlier installation-scoped UUID retires the old identity; Apple Home must pair the new meter again.

## Remaining release verification

1. Run the full CI matrix on Node.js 22.20, 24 and 26 and verify the npm tarball contains the expected UI and runtime files.
2. Install the exact published tarball on a clean Homebridge 2.x instance meeting the declared Node.js engine range, restart, and verify dashboard statistics and Matter registration.
3. On the user's existing installation, verify that the pre-upgrade `persist/tapo-energy/` files remain present and that the aggregate meter value does not decrease.
4. Verify physical devices individually (P110M, S112, S110E and any other model explicitly supported) against real KLAP responses; fixture tests cannot replace hardware testing.
5. Verify Apple Home's Energy presentation on the target iOS/Homebridge Matter stack. The automated Matter-controller test proves protocol exchange, not Apple's visual Energy UI.
6. Create a matching GitHub Release and release notes when cutting a stable release.
7. Confirm that the incremental in-memory CSV index rebuilds correctly after a Homebridge restart; the append-only CSV archive remains the source of truth.

## Release discipline

- Never add a Verified By Homebridge badge before approval.
- Never claim verification based only on CI.
- Never describe the synthetic utility/account context as data that Apple Home exposes to the user.
- Never claim that CI proves physical Tapo compatibility or Apple Home's visual Energy presentation.
