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
- Energy Edition files: 182
- Shared paths: 72
- Shared paths with identical Git blob: 42
- Shared paths with different Git blob: 30
- Upstream-only paths: 79 (primarily upstream docs, assets, release/build workflows, and upstream-only tests)
- Energy Edition-only paths: 110 (energy engine, archive/dashboard, adapter layers, and Energy Edition tests/docs)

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

## Hidden energy collection changes

The Energy Edition adapter now has an explicit hidden-energy hook:
- hidden metered standalone devices remain scheduled by the upstream scheduler;
- hidden parent relay boxes still discover and poll their relay inventory;
- hidden relay channels remain in the Energy Edition energy registry and are sampled by the existing RelayBox poll;
- hidden channels do not create HomeKit handlers or individual Matter outlets;
- visible siblings of a hidden child can still be published normally.

Lifecycle tests were added for a hidden P110M and a hidden S112 relay. The CI matrix passed on Node 20.18, 22.20, 24, and 26; physical-device testing is still pending.

## CI verification

Verified on code commit `f287342d069382a7ea07e616fc03cceb491f7c8f`:

- CI run `52751502235`: success on Node 20.18, 22.20, 24, and 26.
- Each runtime ran 525 tests: 524 passed, 0 failed, 1 skipped.
- ESLint, upstream runtime/UI syntax checks, Homebridge compatibility smoke test, Homebridge 2 ESM loading, and Python checks passed.
- The append-only history archive stress test (>1.5 million rows) passed.
- Matter runtime run `52751502064`: success. An independent Matter controller read cumulative imported energy `1235500 mWh` and active power `42000 mW`; unavailable voltage/current remained null.

## Remaining work — do not call this release-ready

1. Run the upstream end-to-end coverage relevant to startup-while-away, relays, hub children, cameras, and device recovery against the Energy Edition adapter.
2. Finish semantic diffs for the 30 shared paths whose blobs differ, especially device/discovery/hubwatch, transports, Matter fast lane, relay handling, and UI settings.
3. Verify hidden S112/S110E relay behavior and energy collection on real hardware, including mode changes and removal/reappearance.
4. Only after these checks, decide whether any remaining differences are intentional Energy Edition extensions or missing Tapo Hub behavior.

**Current conclusion:** the Energy Edition runtime has broad structural parity with the beta.4 development baseline, and several specific parity gaps have been fixed. Full behavioral parity is not yet proven; no beta release is approved by this audit.
