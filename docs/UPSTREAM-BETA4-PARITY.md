# Tapo Hub 1.0.0-beta.4 parity audit

## Authoritative upstream

- Repository: `pirates-killer/homebridge-tapo-hub`
- Development branch: `v1-all-devices`
- Version: `1.0.0-beta.4`
- Audited commit: `e022f72471a9f1f0df47d82b2fd5faa943914f30`
- This is the development branch head merged from the beta.4 release branch, not upstream `main`.

## Architecture rule

Tapo Hub remains the sole owner of discovery, device identity, local authentication, transport selection, HomeKit accessory lifecycle, hub lifecycle, relay layout, and device polling/retries.

Energy Edition may add only:
- local energy accounting and durable history;
- aggregate and optional individual Matter energy publication;
- energy dashboard and archive tools;
- H100 SecuritySystem plus optional synchronized automation switch;
- hidden-device energy collection, without publishing hidden accessories.

Hidden devices must not get a second scheduler. Their energy samples must flow through the same Tapo Hub device/RelayBox polling lifecycle.

## Structural comparison at this audit

Compared with the upstream tree at the audited commit:

- Upstream files: 151
- Energy Edition files: 186
- Shared paths: 72
- Shared paths with identical Git blob: 40
- Shared paths with different Git blob: 32
- Upstream-only paths: 79 (primarily upstream docs, assets, release/build workflows, and upstream-only tests)
- Energy Edition-only paths: 114 (energy engine, archive/dashboard, adapter layers, and Energy Edition tests/docs)

The differing shared paths are not automatically regressions: several are deliberate Energy Edition extensions or split modules. They still require semantic review; file-name overlap is not proof of parity.

## Configuration/UI parity check

Every upstream `config.schema.json` field path in beta.4 is present in the Energy Edition schema. Energy Edition adds its own fields for the aggregate meter, time zone, hidden-device entity preferences, and H100 automation switch.

The upstream UI server class is retained as `homebridge-ui/server.upstream.mjs`; `homebridge-ui/server.js` subclasses it and adds only Energy Edition dashboard/history/maintenance routes.

The upstream and Energy Edition package dependencies, test/lint scripts, and supported Node/Homebridge engine ranges also match. Package identity/version and the additional Energy Edition runtime files remain intentionally different.

## Runtime/API shape checks completed

- Upstream platform methods: 53; all method names were found across `platform.base.js` and `platform.energy-base.js`.
- Upstream UI server methods: 12; all method names were found in `homebridge-ui/server.upstream.mjs`.
- Upstream accessory method names were found across the Energy Edition accessory modules, including the split H100 implementation.

These are structural checks only. They do not prove line-by-line behavioral equivalence.

## Beta.3 regression fixes checked against beta.4

The beta.3 “Home only shows what a device said” changes are present in the Energy Edition port for:
- cached accessories waiting for their first real response;
- bulb command rollback after a failed write;
- garage opener duplicate-press protection;
- hub-child missing-state handling;
- Matter plug reachability and stale-power clearing;
- vacuum return-to-dock behavior;
- HAP refusal handling for dial targets;
- relay Matter reachability on recovery.

Two omissions found during this audit were corrected:
- Plug `OutletInUse` now clears immediately on Off and waits for a fresh power sample after On.
- Motion sensor reads now pass through the reachability guard and report No Response when unavailable.

Regression tests were added for both.

## Additional semantic review completed

The upstream development branch still points to `e022f72471a9f1f0df47d82b2fd5faa943914f30` (merge of `release/1.0.0-beta.4`).

### Camera and UI parity

- `accessories/camera.js`, `accessories/matter-plug.js`, `lib/camera/onvif.js`, `lib/camera/source.js`, `lib/camera/stream.js`, `lib/homekit-remote.js`, and `lib/settings.js` are byte-identical to upstream.
- `lib/camera/manager.js` differs only in the persistent data directory name: `tapo-hub/cameras.json` upstream vs `tapo-energy/cameras.json` here. This preserves the Energy Edition data namespace.
- The upstream settings UI app has the same 1,086-line structure; its differences are branding, platform identity, help URL, and bridge wording.
- The UI server retains the upstream routes and operations in `homebridge-ui/server.upstream.mjs`; the Energy Edition server changes platform/storage namespace, exports the class for extension, and registers Energy Edition routes.

### Transport and lifecycle differences classified

- KLAP account matching and the wire protocol are retained. The Energy Edition queue adds priority for control writes over queued background reads; in-flight requests are never interrupted and same-priority FIFO is tested. This is an intentional integration extension because energy polling adds background traffic.
- TPAP adds stricter validation of iteration counts and session sequence numbers; it rejects malformed protocol state rather than accepting unsafe values.
- `lib/device.js` propagates control/background priority through device and child requests; the upstream request methods remain present.
- `lib/discovery.js` adds `isTapoHub` so H100/H200 can remain in the device directory for child discovery without being treated as energy meters.
- `lib/hubwatch.js` retains upstream event decoding, cursoring, catch-up, and polling cadence. Energy Edition adds child unwatch and cancellation guards so a removed child or stopped Homebridge instance cannot publish a late event.
- Matter Fast Lane retains all upstream methods. Additional code serializes ACL updates, preserves unrelated Binding destinations, reconciles reconnects/decommissioning, coalesces concurrent setup, and makes persisted state writes atomic. These are lifecycle/concurrency protections; ordinary button/dial event semantics remain unchanged.

These differences are explicitly classified as integration, storage-namespace, or lifecycle-safety additions. They are not evidence of missing upstream beta.4 methods. Their regression tests remain part of the CI suite.

### Upstream regression suite restored

The beta.4 regression scenarios that had no equivalent Energy Edition coverage are now included verbatim (with only the Homebridge platform fixture redirected to the pinned upstream base runtime and the HAP ESM import made Node 20-compatible):

- `test/shown-states.test.js` → `test/upstream-shown-states.test.js` (13 tests)
- `test/regressions.test.js` → `test/upstream-regressions.test.js` (21 tests)
- `test/tpap.test.js` → `test/upstream-tpap-compat.test.js` (11 tests)

The upstream garage accessory expects a single handler map; Energy Edition separates runtime and HomeKit handlers. The garage sensor lookup now supports the Energy Edition map and the upstream map, while the regression fixture aliases them to reproduce upstream semantics. The ported shown-state tests also exposed a missing `fromList` marker on Energy Edition H100 child sensors; this is now restored, so a failed hub inventory eventually marks dependent sensors No Response just like upstream.

Latest CI for commit `89b9cce6e597c91f51e713643a6e14ac8453c34b`: 595 tests passed, 0 failed on Node 20.18, 22.20, 24 and 26; lint, syntax checks, Python checks, Homebridge compatibility, and Homebridge 2 ESM loading all passed. Matter runtime integration and the archive stress job also completed successfully.

### Cached accessory migration restored

The upstream plugin entrypoint adopts `homebridge-kasa-python` cached accessories before Homebridge restores the child-bridge cache. Energy Edition now preserves this behavior using its own identity:

- migration target: platform `TapoEnergy`, plugin `homebridge-tapo-energy`;
- the existing child-bridge username and port are retained;
- the cache file is backed up before an atomic replacement;
- adoption runs only after the KasaPython platform has been removed from config, and is idempotent.

The plugin-entrypoint test verifies the cache UUID is preserved and the owner metadata is updated before platform registration.

### Accessory behavior checks

- The upstream accessory method sets are present in Energy Edition. The H100 implementation is intentionally split between `hub-devices-base.js` and `hub-devices.js`; the upstream `send` behavior is inherited from the base class.
- Additional `readOn`, `readInUse`, `readPosition`, `readTarget`, and `readActive` methods expose fresh state for HomeKit characteristics; they do not replace upstream control methods.
- The S112 relay classification follows the upstream beta.4 logic: `sub-motor` children become Window Covering; normal relay children become Switch; power-strip child categories become Outlet. The parent S112 is a relay box, not one generic accessory.
- `lib/relays.js` retains upstream relay discovery, mode selection, naming, and accessory construction, with the hidden-energy collection extension documented below.

## Hidden energy collection changes

The Energy Edition adapter now has an explicit hidden-energy hook:
- hidden metered standalone devices remain scheduled by the upstream scheduler;
- hidden parent relay boxes still discover and poll their relay inventory;
- hidden relay channels remain in the Energy Edition energy registry and are sampled by the existing RelayBox poll;
- hidden channels do not create HomeKit handlers or individual Matter outlets;
- visible siblings of a hidden child can still be published normally.

Lifecycle tests were added for a hidden P110M and a hidden S112 relay. The CI matrix passed on Node 20.18, 22.20, 24, and 26; physical-device testing is still pending.

### Hidden-device lifecycle hardening (verified)

The hidden-device accounting tests now exercise the real inherited Tapo Hub poll path, not only direct adapter calls:

- Hidden P110M: `upsertDevice → schedule → poll → setupDevice → getEnergy → EnergyStore`, with no HomeKit handler.
- Hidden S112: `upsertDevice → schedule → poll → RelayBox.setup/build → next poll → RelayBox.poll/readEnergy → wrapped Relay.getEnergy → EnergyStore`, with no HomeKit tile or Matter endpoint.
- A transient KLAP timeout on a hidden S112 relay leaves meter capability undecided; a later ordinary RelayBox poll succeeds and records the sample. Hidden-only relays therefore do not rely on a one-shot setup probe.
- A valid month-only energy counter is accepted as metered data; watts/todayWh are not mandatory when monthWh is available.
- Hidden metered devices with an unsupported login method are not scheduled into a futile retry loop.

## CI verification

Verified on code commit `89b9cce6e597c91f51e713643a6e14ac8453c34b`:

- CI run `52755840945`: success on Node 20.18, 22.20, 24, and 26; 595 tests passed, 0 failed.
- ESLint, upstream runtime/UI syntax checks, Homebridge compatibility smoke test, Homebridge 2 ESM loading, and Python checks passed.
- The append-only history archive stress test (>1.5 million rows) passed.
- Matter runtime run `52755840997`: success. An independent Matter controller read cumulative imported energy `1235500 mWh` and active power `42000 mW`; unavailable voltage/current remained null.

## Remaining work — do not call this release-ready

1. Run the upstream end-to-end coverage relevant to startup-while-away, relays, hub children, cameras, and device recovery against the Energy Edition adapter.
2. Finish semantic diffs for the 32 shared paths whose blobs differ, especially device/discovery/hubwatch, transports, Matter fast lane, relay handling, and UI settings.
3. Verify hidden S112/S110E relay behavior and energy collection on real hardware, including mode changes and removal/reappearance.
4. Only after these checks, decide whether any remaining differences are intentional Energy Edition extensions or missing Tapo Hub behavior.

**Current conclusion:** the Energy Edition runtime has broad structural parity with the beta.4 development baseline, and several specific parity gaps have been fixed. Full behavioral parity is not yet proven; no beta release is approved by this audit.


### Latest beta.4 semantic pass (2026-12-30)

The current migration branch was re-audited against the exact upstream `v1-all-devices` tree at `e022f72471a9f1f0df47d82b2fd5faa943914f30`.

### Latest beta.4 semantic pass (2026-12-30)

The current migration branch was re-audited against the exact upstream `v1-all-devices` tree at `e022f72471a9f1f0df47d82b2fd5faa943914f30`.

- Base platform lifecycle: the upstream `platform.js` method flow is retained in `platform.base.js`. Differences are limited to Energy Edition identity/storage paths, discovery-result hooks for initial account baselining, continued upstream-scheduler polling for hidden energy-capable endpoints, hidden accessory suppression, Energy Edition energy collection and retry classification, and child-watcher unwatch/re-watch lifecycle.
- Accessory method inventory: no missing upstream methods were found in the compared bulb, fan, garage, plug, relay, or sensor accessory modules. H100 child accessory behavior is split across `hub-devices-base.js` and `hub-devices.js`; the upstream `send` implementation is inherited from the base module.
- Hub trigger-log watcher: upstream cursoring, event decoding (including dial rotation), pagination/catch-up, hot polling, and retry behavior remain present. Energy Edition adds child unwatch and stop/in-flight guards. Dedicated watcher tests cover button, rotation, sensor events, log reset, child removal, and stop/unwatch races.
- Relay runtime: the upstream relay method surface remains present. The upstream relay suite is retained as `test/upstream-relays.test.js`, with Energy Edition additions for S110E discovery and per-channel energy. Separate tests cover hidden-to-visible relay publication and persistent energy counters.
- KLAP: upstream local credential matching and handshake flow remain, with Energy Edition's priority queue layered around requests so control writes can precede queued background reads without interrupting an active transaction. Tests cover same-priority FIFO, control ordering, and queue recovery after a failed request.
- TPAP: stricter validation rejects fractional/unsafe PBKDF2 iteration counts and invalid 32-bit CCM sequence values before nonce truncation or reuse. This is an intentional protocol-safety hardening, with dedicated tests.
- Startup account baseline: the initial cohort now resolves only after a real cumulative energy baseline (`todayWh`, `monthWh`, or `cumulativeWh`) is received; instantaneous watts alone cannot close it. Discovery retry and late-device offset behavior are covered by adapter tests.

Latest verification for commit `1ec9983d4e0ec1108835af72a46a1669b11c3c30`:
- CI run `52786150757`: success on Node 20.18, 22.20, 24, and 26, plus archive stress.
- The TAP-reported matrix includes 613 tests with zero failures; Node 20 reports one skipped test and zero failures.
- Matter runtime run `52786150776`: success. A real Homebridge Matter server was commissioned by an independent controller, which read back cumulative imported energy and active power.
- These are automated and simulator/runtime checks. Physical-device behavior and the remaining semantic review are still outstanding.

### Matter Fast Lane, camera and UI review (2026-12-30)

- `lib/matter/fastlane.js` retains every upstream method (`readState`, `writeState`, `setStatus`, `start`, request watching, commissioning, receiver creation, hub setup, command handling, bound-state checks and stop). Energy Edition adds multi-hub setup coalescing, reconnect/decommission listeners, fabric-aware Binding reconciliation, serialized ACL updates, stable endpoint restoration, atomic state snapshots, and shutdown-race handling.
- The Fast Lane implementation has 28 dedicated test cases in `test/matter-fastlane.test.js`. Coverage includes persisted endpoint IDs, malformed state, multiple fabrics, preserving unrelated Binding destinations, hub reconnect/decommission, ACL concurrency, duplicate receiver creation and stop races. Upstream beta.4 has no dedicated Fast Lane test file, so these are Energy Edition-specific tests rather than a copied upstream suite.
- `lib/matter/load.js` matches the upstream module loader. The UI Fast Lane settings continue to use the upstream pairing/status workflow, with Energy Edition storage paths and platform labels.
- `lib/camera/manager.js` matches upstream beta.4 by line count and method inventory (324 lines; all 14 methods present). Camera streaming, ONVIF discovery, controls and lifecycle are retained.
- `homebridge-ui/public/app.js` and `homebridge-ui/public/index.html` retain the upstream UI structure and line counts; the differences are branding/readme URLs and Energy Edition-specific configuration fields. The upstream UI server is retained as `server.upstream.mjs`, subclassed by the Energy Edition `server.js` to add dashboard, history, CSV and maintenance routes without replacing upstream camera/config routes.
- No missing upstream methods were found in this review. Automated tests do not replace commissioning a real Tapo hub for Fast Lane, validating physical camera streams, or checking the UI against the user's live Homebridge installation.

### Full accessory source comparison — second pass (2026-12-30)

Compared all 16 upstream accessories/*.js source files from v1-all-devices with the migration branch:

- All 16 upstream accessory paths exist in Energy Edition. Energy Edition has three additional split/adaptation files: hub-devices-base.js, relay-base.js, and simple.js.
- Nine of the ten files in the newly completed group are byte-identical to upstream beta.4: base.js, camera-switches.js, camera.js, extras.js, lock.js, matter-plug.js, matter-vacuum.js, status-lights.js, and vacuum.js.
- plug.js differs in state availability and control scheduling: Energy Edition does not fabricate an initial Off/Not In Use value when the device has not reported device_on; it returns HomeKit communication failure for unknown state and prioritizes user control writes. Dedicated tests cover missing state, failed commands, switch-off behavior, and waiting for a fresh power sample after switch-on. The stale beta.3 comment was corrected in commit `4f127b5`.
- The other six previously compared files (bulb.js, fan.js, garage.js, hub-devices.js, relay.js, sensors.js) have broader semantic differences and require behavior-level review rather than line-level parity. Known themes include unavailable-vs-fabricated state, hub child sensor data handling, and accessory-specific Energy Edition adaptations. The method inventory review found no missing upstream method names in these six files, but method presence alone does not establish behavioral parity.
- Relevant retained/additional tests include upstream-lights, upstream-extras, upstream-status-lights, upstream-logic, upstream-shown-states, upstream-regressions, fan-accessory, and plug-accessory.

Disposition: no accessory code was changed in this pass. The nine exact matches are source-verified. The seven divergent files (plug.js plus the six above) remain subject to semantic review, especially command/state behavior during missed polls and reconnection. Do not infer release readiness from this source comparison.
### Accessory state validity follow-up

- The semantic review found one inconsistency in bulb state handling: Energy Edition's On getter correctly reports No Response before the first confirmed reading, but a later full device snapshot containing device_id without a boolean device_on could leave the previous On value cached.
- Updated BulbAccessory.update() to invalidate On only for a full device snapshot (device_id present) with no boolean device_on. Partial updates from the rotation engine remain unaffected.
- Added a regression test verifying that On becomes unavailable on the malformed full snapshot, independent valid brightness remains readable, and a later valid On reading restores the characteristic.
- This is a deliberate Energy Edition unavailable-state safeguard; the upstream beta.4 accessory defaults are not used to fabricate an On state.
### Verification after accessory state correction

Code commit 00d28f8e6c537a0439da8dccb2879692bf247553:
- CI run 52796993010: success. Node 22.20, 24, and 26 each passed 614 tests with 0 failures; Node 20.18 passed 613 with 1 skipped and 0 failures. The append-only archive stress job also passed.
- Matter runtime run 52796992995: success. Independent controller commissioning completed; it read cumulative imported energy 1,235,500 mWh and active power 42,000 mW from the Matter ElectricalMeter endpoint.
- ESLint completed with 0 errors (766 existing warnings).

Semantic notes from the accessory review:
- Fan: initial Active is unavailable until a boolean device_on reading; a full snapshot identified by device_id but missing device_on invalidates Active. A partial control update without device_id does not clear it. Tests cover initial unavailability, recovery, and failed writes preserving the last confirmed state.
- Hub sensors and battery: missing temperature, humidity, leak, contact, and battery fields remain unavailable rather than becoming 0 °C, no leak, or a fabricated 100% battery. Tests cover omitted readings and cache invalidation on later incomplete snapshots.
- Garage: the sensor lookup supports both HomeKit handler maps and both open/contact state representations used by the Energy Edition H100 child adapter; command coalescing, sensor loss, and travel timeout are covered.
- Relays/blinds: HomeKit reads require confirmed switch/position/calibration/motion data; partial relay command/event objects are not mistaken for full inventory snapshots. The retained upstream relay suite plus Energy Edition tests cover S110E child relay discovery, per-channel energy, control errors, calibrated and uncalibrated roller operation, stuck motor, and restart behavior.
- Bulb: full snapshots with absent or non-boolean device_on invalidate only the On state; other valid fields continue to update. The new regression test covers missing and null values and subsequent recovery.

These results verify automated behavior on the simulator/runtime. They do not replace testing against the user's physical H100/S112/S110E and live HomeKit installation.
### Shutdown persistence race correction

- Lifecycle review found that Energy Edition saved its final store snapshot before calling the upstream stop method. An already-running upstream poll could then complete and append a sample after the last save timer had been cleared, leaving the final reading only in memory.
- Stop now marks the upstream runtime stopped before accessory teardown and the final store save. If an already-in-flight telemetry read records after shutdown begins, recordEnergySample() immediately persists that sample; the Energy Edition poll wrapper also skips post-shutdown Matter/dashboard work.
- Added a regression test that verifies shutdown state is visible to accessory teardown and that a telemetry sample arriving after stop() is present in both energy.json and the append-only CSV.
- This protects final persistence without introducing another poller or changing Tapo Hub's device polling cadence.

### Verification after KLAP malformed-energy response regression test (2026-12-30)

- Commit `c3f69cd76dee55d1e646d0981df796b393288688` adds a KLAP parser regression test for a malformed reverse-energy `energy_mwh` value. The parser must preserve the valid power and device-state fields while replacing only the malformed numeric field with `null`.
- CI run `52842097721`: success on Node 20.18, 22.20, 24 and 26; archive-stress also passed.
- Matter runtime run `52842097722`: success.
- The focused transport comparison confirms that `aes.js`, `spake2p.js`, `http.js`, `sha-crypt.js`, `camera-login.js`, and `camera-tpap.js` are byte-identical to upstream beta.4. KLAP retains the upstream handshake and adds request priority serialization; TPAP retains the upstream flow with stricter PBKDF2 and AES-CCM sequence validation.
- The complete upstream platform method inventory is present in `platform.base.js`; the Energy Edition adapter remains in `platform.energy-base.js`. Hidden standalone devices and hidden metered relay children are accounted through the existing upstream scheduler and RelayBox lifecycle, without a second energy poller. Dedicated adapter tests cover hidden standalone endpoints, hidden S112 relay children, retry after transient child transport failure, and exclusion from individual HomeKit/Matter publication.
- These results are automated CI and simulator/runtime checks. Commissioning on the user's physical devices and the remaining semantic review are still outstanding.
