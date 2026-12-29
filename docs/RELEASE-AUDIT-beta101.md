# Beta 0.1.10-beta.101 — archive performance and release audit

## Scope

This audit follows beta.100 and addresses archive-read performance and CSV export pagination. It preserves the append-only source archive, energy calculations, account identity, Matter measurement clusters and cumulative counter behavior.

## Archive and export behavior

- `energy-history.csv` remains the complete append-only sample archive. Normal polling does not truncate or rewrite it.
- The UI server builds a compact in-memory per-device/15-minute index from the CSV on first chart request after process start. Later chart refreshes consume only bytes appended since the previous index update.
- The index retains 15-minute energy segments for 400 days, which covers the longest 12-calendar-month chart window plus a recovery margin. It retains each device's first valid baseline and latest cumulative reading separately.
- A first sample inside the retained window establishes the in-window baseline. The index does not attribute the entire pre-window cumulative gap to that first sample.
- The interval journal remains authoritative for any device-hour it contains; matching indexed CSV segments are fallback data and are not added a second time.
- If the CSV is truncated or replaced, the in-memory index is rebuilt from the new file. An incomplete final append is left unindexed until its newline arrives.
- The index is in memory only. After a Homebridge restart it is reconstructed from the CSV once; no persistent index file is required and the CSV remains the recovery source of truth.
- CSV export pagination uses byte-position cursors rather than raw row counts. Each page resumes from the previous byte position instead of rescanning all earlier rows.
- The first export page captures the archive byte length. Rows appended while a download is in progress are excluded from that export and included in the next one.
- An incomplete final CSV row is excluded until its newline is written.
- CSV date formatting reuses an `Intl.DateTimeFormat` instance instead of constructing a formatter for every row.

## Counter and Matter invariants

- No changes are made to per-device cumulative counter calculations, account offsets, interval creation, reset semantics or recovery logic.
- The production Matter meter remains one account-scoped `ElectricalMeter`; per-device energy values are aggregated into the account meter.
- The account-scoped Matter UUID migration from beta.100 remains in place. Apple Home re-pairing is required when migrating from the former installation-scoped identity.
- No changes are made to Matter energy or power measurement units, cluster declarations, or publication rules.

## Automated verification completed

- Node.js CI matrix passed on 22.20.0, 24 and 26, including unit tests, Homebridge plugin loading, Python checks and npm package packing.
- Matter runtime integration passed with an independent Matter controller commissioning the Homebridge node and reading cumulative energy (1,235,500 mWh) and active power (42,000 mW).
- Large-archive stress test passed with 1,500,003 rows across nine devices (113,000,361 source bytes): initial index 3,187 ms; no-append refresh 12 ms; 1,001 CSV pages at 1,500 rows; all 1,500,003 rows exported in 6,435 ms.
- Regression tests cover incremental append, incomplete CSV tails, truncation rebuild, retained-window baselines, selected range/device filtering, raw-versus-indexed weekly chart equivalence across a range boundary and counter reset, and annual baseline equivalence.

The stress test uses a generated temporary archive and does not touch a user's Homebridge data.

## Remaining verification before stable release

1. Perform a clean Homebridge restart on a physical installation and confirm that the index rebuilds while all existing `tapo-energy/` data files remain untouched.
2. On physical Tapo devices, verify monotonic aggregate energy and the account-scoped Matter meter after migration.
3. Verify the Energy presentation and required re-pairing in Apple Home. CI cannot prove Apple's visual UI or a real controller's migration behavior.

This beta is not a stable release until the physical Homebridge/Tapo/Apple Home smoke tests are complete.
