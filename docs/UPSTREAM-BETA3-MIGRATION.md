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
| Device model, Kasa/Tapo/camera-hub dispatch, account ownership | `lib/device.js` | `lib/home-device.js` + `lib/hub-client.js` | Upstream module imported; platform integration pending |
| Per-device lifecycle, schedule/retry/away/recovery, rediscovery | `platform.js` | Custom scheduler and monolithic poll path | Not yet at parity |
| RelayBox discovery/layout/accessory lifecycle | `lib/relays.js` | Partial Relay class + custom platform relay path | Not yet at parity |
| H100 trigger-log watcher | `lib/hubwatch.js` | Similar watcher plus stop/unwatch/race fixes | Preserve fixes; complete source comparison pending |
| KLAP authentication, retries, session handling | `lib/transport/klap.js` | Priority queue and login-candidate extensions | Merge upstream behavior with Energy Edition queue |
| TPAP/AES/XOR transports | `lib/transport/{tpap,aes,xor}.js` | TPAP/AES, no XOR | XOR imported; remaining comparison pending |
| Base, plug, bulb, fan, garage, sensor accessories | `accessories/*.js` | Modified versions | File-by-file reconciliation pending |
| Lock, vacuum, camera, status lights, extras, Matter accessories | upstream accessory modules | Not present | Upstream modules imported; platform/UI wiring pending |
| HomeKit remote, rotation, Matter arbiter, protection/settings/migration | upstream `lib/*.js` | Not present | Upstream modules imported; integration pending |
| Plugin UI and configuration schema | upstream `homebridge-ui/`, `config.schema.json` | Energy Edition UI/schema | Full settings merge pending |
| Test coverage | upstream `test/*.test.js` | Energy Edition tests | Upstream baseline tests and simulator coverage pending |

## Migration rules

1. Compare behavior and dependencies against the pinned beta.3 source, not against a newer upstream branch or an old stable Energy Edition release.
2. Port common behavior from upstream first. Keep Energy Edition-specific behavior behind adapters or narrow extensions.
3. When a file differs, do not overwrite it blindly if it contains an Energy Edition extension or a tested safety fix. Merge the upstream baseline and preserve the extension explicitly.
4. Keep local-only operation: do not introduce a cloud login requirement. Camera account support, where upstream requires it, remains an optional separate feature.
5. Keep existing storage paths and formats compatible. Add migrations only when required and tested.
6. Each coherent port gets tests and CI on Node 22, 24 and 26 plus the archive stress test.
7. Distinguish source parity, automated tests, simulator tests and physical-device verification. CI does not prove physical device behavior.

## Current migration checkpoint

The discovery implementation has been replaced with the pinned beta.3 implementation and the Energy Edition's `isTapoHub()` filter has been retained. The upstream XOR helper required by discovery has been imported.

The upstream device model, Matter helpers, settings/rotation/protection helpers, camera modules and accessory modules have been copied into this branch as source material. They are not yet all wired into the Energy Edition platform. Copying a module is not counted as feature parity until its runtime path and tests are integrated.

The next major step is to make the upstream device model and lifecycle the actual runtime foundation, then attach the Energy Edition energy adapter to the upstream per-device and relay polling paths.
