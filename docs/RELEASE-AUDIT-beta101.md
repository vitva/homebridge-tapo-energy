# Beta 0.1.10-beta.101 — archive performance and release audit

## Scope

This audit follows beta.100 and addresses archive-read performance and CSV export pagination. It preserves the append-only source archive, energy calculations, account identity, Matter measurement clusters and cumulative counter behavior.

## Archive and export behavior

- \`energy-history.csv\` remains the complete append-only sample archive. Normal polling does not truncate or rewrite it.
- The UI server builds a compact in-memory per-device/15-minute index from the CSV on first chart request after process start. Later chart refreshes consume only bytes appended since the previous index update.
- The index retains 15-minute energy segments for 400 days, which covers the longest 12-calendar-month chart window plus a recovery margin. It retains each device's first valid baseline and latest cumulative reading separately.
- The interval journal remains authoritative for any device-hour it contains; matching indexed CSV segments are fallback data and are not added a second time.
- If the CSV is truncated or replaced, the in-memory index is rebuilt from the new file. An incomplete final append is left unindexed until its newline arrives.
- The index is in memory only. After a Homebridge restart it is reconstructed from the CSV once; no persistent index file is required and the CSV remains the recovery source of truth.
- CSV export pagination now uses byte-position cursors rather than raw row counts. Each page resumes from the previous byte position instead of rescanning all earlier rows.
- The first export page captures the archive byte length. Rows appended while a download is in progress are excluded from that export and included in the next one.

## Counter and Matter invariants

- No changes are made to per-device cumulative counter calculations, account offsets, interval creation, reset semantics or recovery logic.
- The production Matter meter remains one account-scoped \`ElectricalMeter\`; per-device energy values are aggregated into the account meter.
- The account-scoped Matter UUID migration from beta.100 remains in place. Apple Home re-pairing is required when migrating from the former installation-scoped identity.
- No changes are made to Matter energy or power measurement units, cluster declarations, or publication rules.

## Runtime compatibility

The declared Node.js engine range is aligned with the CI minimum: Node.js 22.20.0, 24 and 26. Node 20 and Node 22 releases older than 22.20 are no longer declared as supported.

## Remaining verification

1. Run the full Node.js CI matrix and Matter runtime workflow.
2. Exercise a large archive with more than 1.5 million source rows, including short-period exports, device filtering, and pages spanning appends.
3. Verify that chart values are identical before and after the index path, including baseline handling, interval-journal precedence, DST and calendar boundaries.
4. Perform a clean Homebridge restart and confirm that the index rebuilds while all existing \`tapo-energy/\` data files remain untouched.
5. On physical Tapo devices, verify monotonic aggregate energy and the account-scoped Matter meter after migration.
6. Verify the Energy presentation and required re-pairing in Apple Home. CI cannot prove Apple's visual UI.

This beta is not a stable release until CI, archive stress tests and physical Homebridge/Apple Home smoke tests are complete.
