# Tapo Hub beta.3 parity migration

Initial import baseline: `pirates-killer/homebridge-tapo-hub` commit `14cd32440d1c4c6e32ad5f5a57c4f7513fc02e27` (tag `v1.0.0-beta.3`). Current parity target: upstream `main` commit `01eff38c17afd15e5e1d281fd36905d86ccde183` (version 0.3.8, 2026-12-29).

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
| UDP discovery, keyed probe, owner extraction, Kasa probe | `lib/discovery.js` | Reduced Tapo-only discovery | Ported with the Energy Edition Tapo filter retained; CI and discovery regression tests pass |
| Device model, Kasa/Tapo/camera-hub dispatch, account ownership | `lib/device.js` | `lib/home-device.js` + `lib/hub-client.js` | Upstream model is active through platform.energy-base.js; Energy adapter wraps device reads and relays; CI and adapter regression tests pass |
| Per-device lifecycle, schedule/retry/away/recovery, rediscovery | `platform.js` | Custom scheduler and monolithic poll path | Upstream platform runtime is active through platform.base.js and platform.energy-base.js; legacy platform.js remains for Energy regression tests. Startup, lifecycle and Matter integration CI pass; complete upstream-main parity review remains open |
| RelayBox discovery/layout/accessory lifecycle | `lib/relays.js` | Custom Energy RelayBox in `lib/relay-box.js` | Upstream RelayBox in lib/relays.js is active; Energy-specific legacy RelayBox in lib/relay-box.js remains for regression coverage. Relay adapter tests pass; physical S112 validation remains open |
| H100 trigger-log watcher | `lib/hubwatch.js` | Similar watcher plus stop/unwatch/race fixes | H100 event decoding is extended for contact/leak/presence; unwatch, stale-response suppression and re-watch are implemented and covered by regression tests |
| KLAP authentication, retries, session handling | `lib/transport/klap.js` | Priority queue and login-candidate extensions | Compared with upstream 0.3.8: KLAP login candidates and retry handling are retained, with TLS discovery support, tolerant response parsing and a priority-aware serialized queue. Transport and queue tests pass; protocol parity review continues |
| TPAP/AES/XOR transports | `lib/transport/{tpap,aes,xor}.js` | TPAP/AES, no XOR | KLAP, TPAP, AES, camera login and XOR paths are present; device-family and firmware-specific hardware validation remains open |
| Base, plug, bulb, fan, garage, sensor accessories | `accessories/*.js` | Modified versions | Common accessory set is active with Energy Edition sensor and state safety fixes; Adaptive Lighting off-race fix is present and tested |
| Lock, vacuum, camera, status lights, extras, Matter accessories | upstream accessory modules | Not present | Lock, vacuum, camera, status lights, extras and Matter accessories are wired into the runtime; simulator and CI coverage passes, physical validation remains open |
| HomeKit remote, rotation, Matter arbiter, protection/settings/migration | upstream `lib/*.js` | Not present | HomeKit remote, rotation, Matter arbiter, protection, settings and migration helpers are integrated; relevant regression tests pass |
| Plugin UI and configuration schema | upstream `homebridge-ui/`, `config.schema.json` | Energy Edition UI/schema | Upstream settings/discovery/camera UI and backend are merged with the preserved Energy dashboard; schema includes both config families. npm package contents verified by CI |
| Test coverage | upstream `test/*.test.js` | Energy Edition tests | Imported upstream logic/protocol/login/relay/settings/Matter/lights/extras/camera/status tests and simulators plus Energy regressions. Current CI passes on Node 20.18, 22.20, 24 and 26; Matter runtime and independent controller readback pass; archive stress and npm packing pass. Physical device and Apple Home UI verification remain pending |

## Migration rules

1. Use beta.3 as the historical import baseline only. Compare behavior and dependencies against the current upstream main target recorded at the top of this document, not against an old stable Energy Edition release.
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

## Current upstream-main catch-up audit (2026-12-30)

The current upstream main target is 0.3.8. The 0.3.7 and 0.3.8 release changes were checked against this branch:

| Upstream change | Current migration branch | Evidence / status |
|---|---|---|
| 0.3.7: persist Matter energy periodically to survive power loss | Present | platform.base.js saves its upstream Matter store every 5 minutes; the Energy Edition store is saved every 60 seconds by platform.energy-base.js. Existing counter-store and Matter runtime tests pass. |
| 0.3.7: removing a hub child must not starve remaining buttons | Present with an additional lifecycle fix | lib/hubwatch.js supports unwatch; removed H100 children are detached, in-flight responses are ignored, and reappearing children are re-watched. Regression tests pass. |
| 0.3.7: a recording ffmpeg failure must not stop the bridge | Present | lib/camera/recorder.js matches current upstream main; camera and recording tests pass. |
| 0.3.7: Kasa migration must not report a false failure after success | Present | lib/migrate.js matches current upstream main; migration regression tests pass. |
| 0.3.8: Adaptive Lighting must not turn a lamp back on while an off command is settling | Present with Energy Edition guard | accessories/bulb.js and the platform/rotation integration notify the handler that an off command is in flight; test/bulb.test.js covers the race. |

The current CI and independent Matter-controller run both pass on commit 746133faa1c2b8f6f55cea63bfe12ba0d5b5e09d. The Matter test starts a real Homebridge Matter server, commissions a separate controller, and reads CumulativeEnergyImported=1235500 mWh and ActivePower=42000 mW.

### Security and package-boundary review

- Production device discovery and telemetry use local LAN transports. The optional cloud diagnostic helper is not referenced by the runtime and is excluded from the npm package files list; it is not a cloud fallback.
- Camera passwords are not placed on ffmpeg's command line. ffmpeg receives a one-use localhost RTSP relay URL; the relay handles the camera's RTSP authentication and accepts one connection.
- Camera ffmpeg execution uses spawn/execFile with argument arrays, not a shell command. Passwords are redacted from stream errors.
- Camera state persisted for the UI excludes account passwords; credentials remain in Homebridge's platform config and are masked as password fields in the settings schema.
- Local camera HTTPS accepts device self-signed certificates. The login protocol then verifies cryptographic proof of the account secret; this is not certificate-based server identity verification and remains a LAN trust assumption.
- No analytics or telemetry endpoint was found in the reviewed production paths. The review covered camera discovery, ONVIF subscription routing, RTSP relay, ffmpeg invocation, local KLAP/TPAP/AES transports, UI routes, and npm package contents. This is a scoped code audit, not a formal security certification.

### Still open

- Finish the file-by-file comparison of the common runtime and UI against upstream 0.3.8; current parity is not inferred from passing tests alone.
- Validate the confirmed physical devices (S112, P110M, S110E, S200D and H100) and camera models on real hardware. Automated fixtures cannot prove firmware-specific behavior.
- Validate Apple's Energy UI and HomeKit presentation on the actual Homebridge/iOS stack.
- Perform a clean installation/restart smoke test while preserving the existing tapo-energy data directory. No production installation has been changed by this migration work.

### Device, relay and H100 behavioral audit (2026-12-30 follow-up)

- Active runtime imports RelayBox from lib/relays.js (not the legacy lib/relay-box.js). The Energy Edition adapter wraps the active RelayBox.apply boundary and tracks its live relay map. Tests exercise both relay layout changes and the Energy registry cleanup.
- Device classification was checked for the confirmed models: P110M maps to a metered plug; S112 and S110E enter the relay-discovery path; S200D maps to a hub button; H100 is retained for hub-child discovery and alarm control. Automated tests cover the relevant discovery and relay classification branches.
- S112 relay work-mode handling keeps only active switch or motor channels, ignores wireless-only child controls, preserves HomeKit accessory identity for unchanged channels, and removes retired relay handlers from the live registry. Active runtime simulator tests cover multiple child-list response shapes and per-channel control/energy reads.
- H100 siren state has two-way coverage: an external siren activation updates the optional HomeKit automation switch; HomeKit Off sends stop_alarm and updates the SecuritySystem; the handler polls the hub independently, serializes overlapping commands, rejects stale in-flight responses after retirement, and does not invent an initial Off state.
- H100 configuration wiring is tested at the Energy runtime layer: SecuritySystem and optional separate Switch are created from per-hub preferences, share one handler/state, and disabling the optional switch unregisters only that accessory.
- Plug HomeKit behavior is tested not to fabricate Off/Not In Use when device_on is missing, and a failed command does not publish the requested state. Energy samples drive OutletInUse using the configured power threshold.

Follow-up verification after the documentation and parity inventory update: CI run 52743838808 completed successfully, including Node 20.18, 22.20, 24, 26 and archive stress; Matter runtime run 52743838886 completed successfully. These are automated tests and simulator coverage, not confirmation from physical devices.
