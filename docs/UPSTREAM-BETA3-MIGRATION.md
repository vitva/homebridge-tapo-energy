# Tapo Hub beta.3 parity migration

Reference: `pirates-killer/homebridge-tapo-hub` commit `14cd32440d1c4c6e32ad5f5a57c4f7513fc02e27` (tag `v1.0.0-beta.3`).

This branch is a migration workspace. It is not a release branch. Do not publish beta.104 or change the stable `0.1.10` line as part of this work.

## Target

Use the pinned Tapo Hub beta.3 implementation as the baseline for the entire common plugin runtime: discovery, device model, transports, scheduling/lifecycle, relays, HomeKit accessories, Matter integration, settings, UI and supported device families.

Keep the Energy Edition extensions as extensions at explicit boundaries, not as a second implementation of Tapo Hub's common runtime.

## Energy Edition extensions to preserve

- Local KLAP/TPAP/AES energy sampling and the existing device-specific energy parsing.
- kWh accumulation, counter recovery, offsets, interval history, CSV/archive, aggregation and dashboard.
- Matter ElectricalMeter / individual and aggregate energy publication.
- Energy-related preferences, timezone and utility-account features.
- Additional device/accessory behavior not present in the pinned upstream baseline, including the H100 SecuritySystem and optional mirrored automation Switch.
- Additional safety fixes already covered by tests (missing sensor readings, H100 event queue ordering, cancellation/stop races, command ordering and stale response guards).

No energy-accounting algorithm or on-disk format is to be changed merely to make the runtime look more like upstream.

## Parity inventory

| Area | beta.3 reference | Energy Edition before migration | Status |
|---|---|---|---|
| UDP discovery, keyed probe, owner extraction, Kasa probe | `lib/discovery.js` | Reduced Tapo-only discovery | Ported; CI verification pending |
| Device model, Kasa/Tapo/camera-hub dispatch, account ownership | `lib/device.js` | `lib/home-device.js` + `lib/hub-client.js` | Upstream model imported; Energy adapter now wraps its device reads; entrypoint switch pending |
| Per-device lifecycle, schedule/retry/away/recovery, rediscovery | `platform.js` | Custom scheduler and monolithic poll path | Full beta.3 platform copied to `platform.base.js`; Energy adapter in `platform.energy-base.js` extends it and is active through `index.js`; legacy `platform.js` remains only for the existing Energy regression tests pending cleanup |
| RelayBox discovery/layout/accessory lifecycle | `lib/relays.js` | Custom Energy RelayBox in `lib/relay-box.js` | Upstream beta.3 RelayBox in `lib/relays.js` is active in the new runtime; Energy-specific legacy RelayBox in `lib/relay-box.js` remains for regression coverage while adapter parity tests are expanded |
| H100 trigger-log watcher | `lib/hubwatch.js` | Similar watcher plus stop/unwatch/race fixes | Preserve fixes; complete source comparison pending |
| KLAP authentication, retries, session handling | `lib/transport/klap.js` | Priority queue and login-candidate extensions | Merge upstream behavior with Energy Edition queue |
| TPAP/AES/XOR transports | `lib/transport/{tpap,aes,xor}.js` | TPAP/AES, no XOR | XOR imported; remaining comparison pending |
| Base, plug, bulb, fan, garage, sensor accessories | `accessories/*.js` | Modified versions | Upstream common accessories retained; Energy Edition state/battery/sensor safety fixes preserved; bulb rollback restored |
| Lock, vacuum, camera, status lights, extras, Matter accessories | upstream accessory modules | Not present | Upstream modules imported; platform/UI wiring pending |
| HomeKit remote, rotation, Matter arbiter, protection/settings/migration | upstream `lib/*.js` | Not present | Upstream modules imported; integration pending |
| Plugin UI and configuration schema | upstream `homebridge-ui/`, `config.schema.json` | Energy Edition UI/schema | Upstream settings UI/backend merged with separate Energy dashboard page; schema includes both config families |
| Test coverage | upstream `test/*.test.js` | Energy Edition tests | Beta.3 logic/protocol/login/relay/settings/Matter/lights/extras/camera/status tests and simulators imported; current migration CI passes on Node 20.18, 22.20, 24 and 26, including lint, Homebridge ESM smoke, packaging and archive stress. Physical device verification remains pending |

## Migration rules

1. Compare behavior and dependencies against the pinned beta.3 source, not against a newer upstream branch or an old stable Energy Edition release.
2. Port common behavior from upstream first. Keep Energy Edition-specific behavior behind adapters or narrow extensions.
3. When a file differs, do not overwrite it blindly if it contains an Energy Edition extension or a tested safety fix. Merge the upstream baseline and preserve the extension explicitly.
4. Keep local-only operation: do not introduce a cloud login requirement. Camera account support, where upstream requires it, remains an optional separate feature.
5. Keep existing storage paths and formats compatible. Add migrations only when required and tested.
6. Each coherent port gets tests and CI on Node 22, 24 and 26 plus the archive stress test.
7. Distinguish source parity, automated tests, simulator tests and physical-device verification. CI does not prove physical device behavior.

## Current migration checkpoint

The discovery implementation now uses the pinned beta.3 source with the Energy Edition Tapo filter retained. The upstream device model, camera transports/managers, Matter helpers, settings/rotation/protection helpers, RelayBox and accessory modules are imported. The beta.3 platform is copied to `platform.base.js`; `platform.energy-base.js` is an adapter that attaches local KLAP energy sampling, accounting, dashboard and Matter ElectricalMeter behavior to the upstream per-device and relay polling hooks.

The UI now contains the upstream settings/discovery/camera interface and a separate preserved Energy Edition history dashboard. The configuration schema combines both sets of settings. Upstream regression tests and simulators are being added alongside Energy Edition tests.

**Current status (2026-12-30):** `index.js` now registers `TapoEnergyRuntime` from `platform.energy-base.js`; the previous Energy Edition platform is retained only for regression coverage. The current migration commit passes all five GitHub Actions checks: Node.js 20.18, 22.20, 24 and 26, plus `archive-stress`. This is automated CI evidence, not physical-device verification. Full behavioral parity review and real-device validation remain open; do not describe the migration as physically verified or release-ready until those checks are completed.
