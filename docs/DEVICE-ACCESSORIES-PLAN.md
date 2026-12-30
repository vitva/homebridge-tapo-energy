# Tapo device accessories — implementation plan

> **Status note (2026-12-30):** This document records the earlier implementation plan and beta.3 migration snapshot. It is not the current parity checklist. The active reference is [UPSTREAM-BETA4-PARITY.md](./UPSTREAM-BETA4-PARITY.md), which pins Tapo Hub `v1-all-devices` beta.4. Several “not yet ported” statements in the historical notes below have since been superseded; physical-device acceptance remains outstanding.

This work is developed separately from the beta.101 release line. The first implementation milestone introduces a per-device preference model; accessory publication and control are added only after the protocol and Homebridge lifecycle have dedicated tests.

## Non-negotiable compatibility rules

- The existing aggregate Matter `ElectricalMeter` keeps its current UUID, clusters, account identity and registration lifecycle.
- The energy archive (`energy-history.csv`), interval ledger, counters, offsets, chart index and CSV export are not rewritten or reset by device accessory settings.
- A hidden HomeKit accessory remains discoverable, polled and included in energy accounting. Hiding is a presentation choice, not a device-disable or data-deletion operation.
- Per-device settings are keyed by the stable Tapo device ID, never by IP address or display name.
- Existing installations default to current behaviour: all supported devices are eligible for publication, and entity type is `auto`.
- A device is only offered entity types whose required controls and characteristics can actually be implemented for that model. A selection must not invent fan speed, valve position, dimming, colour or other capabilities.
- Do not silently publish the same physical plug as duplicate HAP and Matter accessories. The per-device Matter power path and any HAP representation need an explicit, deterministic ownership rule.
- The existing energy poll path must remain independent: lack of accessory support, an accessory being hidden, or a HomeKit/Matter registration error must never stop energy sampling.

## Reference implementation review

The reference is [pirates-killer/homebridge-tapo-hub](https://github.com/pirates-killer/homebridge-tapo-hub), especially its per-device `devices[]` overrides, device identity/cache, accessory lifecycle and optional Matter plug path. Reuse the design and compatible protocol behaviour, not a wholesale copy of the plugin. Our existing KLAP transport and discovery are already adapted from that project and must not be forked into a second competing transport.

Relevant reference areas:
- `platform.js`: stable device identity, per-device hidden overrides, accessory registration/removal, polling and Matter accessory lifecycle.
- `lib/device.js`: device kind detection, local device info/control requests and hub-child handling.
- `accessories/plug.js`, `accessories/bulb.js`, `accessories/sensors.js`: HomeKit service/characteristic mappings.
- `accessories/matter-plug.js`: per-plug live power and energy publication over Matter.
- `homebridge-ui/server.js` and `homebridge-ui/public/app.js`: discovery UI and per-device visibility controls.

## Per-device settings contract

The platform config will use a `devices` array with stable IDs:
- `id`: Tapo device ID.
- `hidden`: omit the device's accessory from Apple Home; defaults to false.
- `name`: optional HomeKit display-name override.
- `entity`: `auto` or an explicitly supported representation such as `outlet`, `lightbulb`, `switch`, `fan`, or `valve`.

The preference model added in this milestone validates entries and defaults unknown entity values to `auto`. Further entity types are added only alongside their service implementation and tests.

## Delivery phases

1. **Preference core (this branch's first milestone):** normalized per-device preferences and unit tests, with no change to runtime publication or energy calculations.
2. **Discovery and UI:** expose the known-device list and status in the plugin UI; let the user hide/show each device, set a name and choose an entity. Saving must preserve all unrelated platform config fields.
3. **HAP accessory adapters:** implement only verified device types and supported controls, with stable UUIDs and safe unregister/re-register behaviour.
4. **Per-device Matter readings:** where Homebridge Matter supports the required device type and measurement clusters, publish individual plug watts/energy without changing the existing aggregate account meter. Ensure a plug is not duplicated in Apple Home.
5. **Regression and hardware acceptance:** run the complete CI suite, Matter runtime tests, identity/migration tests and archive stress test. Then test real supported devices and Apple Home before any beta release.

## First supported hardware scope

Start with models already confirmed in the project's user test scope: P110M, S110E, S112, S200D and H100. This is not a claim that every one can be represented as every entity type. H100 is a hub, not an energy meter; its child devices require a separate child-discovery/control implementation. Do not expose H100 as an energy accessory or issue energy polling requests to it.

## Current milestone

The current runtime work now ports the core Tapo Hub HomeKit accessory lifecycle into Tapo Energy and adds user-selectable on/off entity representations:

- Per-device visibility and entity preference controls are added to the plugin UI and stored in the platform config.
- Existing Tapo Hub accessory behavior is reused/adapted for direct plugs/switches, bulbs (brightness, colour and colour temperature), H100 child buttons (single/double press and rotation events), motion, contact, leak, climate (temperature + humidity + battery) and presence sensors.
- Additional explicit entity choices `switch`, `fan`, and `valve` use dedicated on/off HomeKit service adapters; a valve exposes Active/InUse and a generic valve type, while a fan exposes on/off only. No unsupported speed/position capability is invented.
- The Tapo Hub trigger-log watcher is reused for H100 child events, including button presses, motion, contact, leak and presence state changes. H100 children are discovered independently and are not inserted into the energy-device registry.
- The plugin UI uses tighter spacing for device visibility/entity controls, with a compact mobile layout.
- S112 child relay support is now integrated in the dev branch: adaptive `multipleRequest`/single-request child transactions, two independent relay IDs and HomeKit switches, per-channel energy sampling/counters, individual Matter outlet publication, and the upstream `WindowCovering` accessory for shutter mode (calibration, target position and stop). Mode filtering and protocol behaviour have unit coverage. **This is simulator/unit-tested only so far; it has not yet been validated against the user's physical S112.**
- The outlet publishes live on/off, active power (mW) and cumulative energy (mWh), and accepts on/off writes through the existing authenticated local KLAP transport.
- Hiding an outlet unregisters its Home app representation but does not stop polling, remove its counter, alter the aggregate ElectricalMeter, or touch CSV history.
- H100 hubs and their children are kept outside the energy-device map and counters. Child reads and commands use the existing KLAP transport and the Tapo Hub `control_child` request format.
- The publication UI offers `Розетка`, `Лампочка`, `Переключатель`, `Вентилятор`, and `Кран` only where an adapter exists, and allows hiding discovered devices even when their accessory adapter is not yet available.
- Energy-capable plugs are published through the existing individual Matter outlet path when Matter is enabled; their duplicate HAP outlet is removed. If Matter is unavailable or the device has no energy endpoint, the Tapo Hub HomeKit outlet handler is used.
- The npm package explicitly includes the new `accessories/` directory.
- Matter/HomeKit control writes now enter the per-device KLAP queue with control priority, ahead of queued background reads. The queue remains serialized because KLAP uses one sequence counter per session; in-flight requests are not interrupted and equal-priority requests remain FIFO.
- Matter cluster updates are pushed through Homebridge's Matter API immediately after the corresponding local reading or successful control changes. Matter report delivery is then governed by the Matter stack and the controller's negotiated subscription intervals.
- Full telemetry follows Tapo Hub's per-device cadence: commissioned Matter outlets default to 10 seconds; other devices default to 30 seconds. A Matter accessory that falls back to HomeKit uses the 30-second cadence. Both intervals are configurable independently. The existing counter and interval-ledger logic is unchanged; cumulative-energy Matter reports remain limited to at most once per minute. The 3-second HomeKit state refresh remains separate. Network discovery is throttled to every 2 minutes, rather than being repeated on every telemetry cycle.
- Independent device reads run through a bounded worker pool (three devices at a time; two hubs at a time) rather than waiting for every device in one long serial chain. Each device also has a read lock so the main telemetry poll and 3-second HomeKit state refresh cannot start overlapping read transactions for the same device. A skipped refresh is picked up by the next cycle.
- Control writes bypass the read lock and enter the device's priority KLAP queue. Separate devices retain separate KLAP sessions and can be controlled concurrently; commands to the same device remain serialized in FIFO order among control writes. An in-flight KLAP request is never interrupted.

Parity target and known gaps against Tapo Hub v1.0.0-beta.3:

- The upstream beta is the sole feature/fix reference; do not use stable `0.3.x` as the implementation baseline.
- S112 relay/shutter architecture, multi-relay power strips and multi-button wall switches are not yet ported.
- Local TPAP SPAKE2+ and legacy AES securePassthrough transports are now integrated alongside KLAP. Account selection is owner-hash-bound when available; with multiple accounts and no owner hash, the transport refuses to guess, and a rejected password is cached to avoid repeated device lockouts. Cryptographic RFC vectors and independent local TPAP/AES device simulators are covered by tests. Physical-device validation and owner-hash unsealing for multi-account discovery remain.
- Adaptive Lighting, bulb Party/Relax effects, light-strip last effect, fan accessory, valve Child Lock/Boost, plug/hub Status LED, S110E garage-door representation, robot vacuum Matter accessory, doorbells/locks/chimes, camera controls/streaming/HKSV, H110 IR remotes, and other newly added beta accessories require a feature-by-feature parity audit and safe integration.
- The beta.3 reliability fixes (stale Matter watts on offline plugs, truthful No Response for unavailable hub children/sensors, rollback of failed lamp commands, failed command acknowledgements, dial value handling and robot-vacuum recovery) must be audited against our adapters and adopted where relevant.
- Fast Lane is present as an experimental opt-in implementation in this branch, but must be verified against the latest upstream protocol and actual Homebridge Matter runtime before claiming parity.
- Multi-relay support now includes the upstream relay category mapping for switch, blind, plug, light and Fanv2 children; privacy-safe relay diagnostics; per-child visibility/entity settings; and the `keepHomeKit` override exposed in the plugin UI. The implementation is adapted into this platform's lifecycle rather than copied as a separate upstream `RelayBox` class. Power-strip, L730/KS240 and other multi-relay models still need fixture coverage and physical-device validation.
- S110E pulse mode can now be represented as a Garage Door Opener when linked to a T110 contact sensor in the device-publication UI. The accessory blocks movement without a reachable sensor, coalesces duplicate presses and waits for sensor feedback. This path is unit-tested, not yet validated on the user's physical S110E/T110 setup.
- S112 switch/shutter behaviour currently has simulator/unit coverage only; test the two-relay mode and shutter calibration/position/stop against the user's physical S112 before treating it as production-verified. Real-device and Apple Home commissioning tests remain required wherever upstream itself labels a feature simulated/unverified. Stable `main` and npm dist-tags remain untouched; beta.104 is not published.
