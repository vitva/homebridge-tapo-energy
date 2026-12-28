# Tapo data-source capability assessment

Updated: 2026-12-28

## Current production implementation

This document supersedes the earlier cloud-only research note below. The production plugin is the **Local Edition** and the active code path is local KLAP on the LAN.

The production collector in `platform.js` currently calls:

- `get_device_info` for device identity and metadata;
- `get_energy_usage` for daily/monthly energy and any current-power field returned by the device;
- `get_emeter_data` as an optional live power/voltage/current source.

Credentials are used for local KLAP authentication. The production polling path does not call TP-Link cloud login, Thing Cloud, Opower, or a remote relay API. The cloud diagnostic helper is not part of the npm package's published `files` list and must not be described as the production data source.

## Historical energy data

The current production plugin does **not** yet backfill historical energy intervals from Tapo. It accumulates deltas from daily/monthly counters after its initial baseline. The Evergy/Opower implementation can seed its meter from a configurable historical interval range; our current month-to-date baseline is not equivalent to that 90-day history.

Upstream research for the `tapo` Python library documents `get_energy_data(interval, timezone)` and `get_timezone()` for P110/P110M/P115. That does not establish that the current Node KLAP transport can call the same methods or that response formats and semantics are consistent across this project's supported devices. In particular, do not assume P110M behavior applies to S112 or S110E.

Before integrating historical intervals, collect sanitized raw KLAP responses and validate:
1. exact method request/response format on each supported model and firmware;
2. units and date/time semantics;
3. interval completeness and maximum history depth;
4. month/day rollover and timezone behavior;
5. import/export semantics for bidirectional devices.

Until those checks pass, the plugin must not synthesize missing history or silently mix cloud and local sources.

## Supported-device evidence

The project currently limits production support claims to devices the user has confirmed and tested: S112, P110M, S110E, and S200D. Energy support must still be evaluated per model; a device being discoverable or controllable does not prove that it returns valid energy telemetry.

## Non-goals

- No cloud login or cloud fallback in the production data path.
- No use of Opower as a Tapo data source.
- No inferred historical energy for periods where the device did not provide a verifiable counter or interval reading.
- No addition of unconfirmed device models to the supported list.

## Historical research note

The previous version of this file investigated the TP-Link Thing Cloud API and recommended a cloud-only P110M route. That was a research direction, not the current production architecture. It is superseded by the local-KLAP requirement above. The upstream references remain useful only as leads for future protocol research:

- https://github.com/mihai-dinculescu/tapo
- https://github.com/yude/tplink-tapo-power-grafana-cloud
- https://github.com/piekstra/tplink-cloud-cli

