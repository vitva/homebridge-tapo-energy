'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { HistoryArchive } = require('../lib/history-archive');

const ROWS = 1_500_003;
const DEVICES = 9;
const INTERVAL_MS = 30_000;
const HEADER = 'timestamp,device_id,power_w,voltage_v,today_wh,month_wh,lifetime_wh,current_a\n';

async function writeLargeArchive(file) {
  const output = fs.createWriteStream(file);
  output.write(HEADER);
  const start = Date.parse('2026-10-01T00:00:00.000Z');
  const totals = Array(DEVICES).fill(0);
  for (let i = 0; i < ROWS; i++) {
    const device = i % DEVICES;
    const timestamp = new Date(start + Math.floor(i / DEVICES) * INTERVAL_MS).toISOString();
    totals[device] += 1;
    const line = `"${timestamp}","device-${device}","120","230","1","100","${totals[device]}","0.52"\n`;
    if (!output.write(line)) await once(output, 'drain');
  }
  output.end();
  await once(output, 'finish');
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tapo-archive-stress-'));
  const file = path.join(directory, 'energy-history.csv');
  try {
    console.log(`Generating ${ROWS.toLocaleString('en-US')} CSV rows across ${DEVICES} devices...`);
    await writeLargeArchive(file);
    const bytes = fs.statSync(file).size;
    // Keep "now" close enough to the final generated sample for the 24-hour
    // query window to contain data (the archive spans about 58 days).
    const now = Date.parse('2026-11-28T12:00:00.000Z');
    const archive = new HistoryArchive({ retentionDays: 400 });

    const started = Date.now();
    const first = await archive.read(file, now, now - 24 * 60 * 60 * 1000);
    const buildMs = Date.now() - started;
    if (first.indexedBytes !== bytes) throw new Error(`Index stopped at ${first.indexedBytes} of ${bytes} bytes`);
    if (first.baselines.length !== DEVICES) throw new Error(`Expected ${DEVICES} baselines, got ${first.baselines.length}`);
    if (!first.segments.length) throw new Error('Expected non-empty indexed energy segments');

    const refreshStarted = Date.now();
    const second = await archive.read(file, now, now - 24 * 60 * 60 * 1000);
    const refreshMs = Date.now() - refreshStarted;
    if (second.indexedBytes !== bytes) throw new Error('No-op refresh changed the indexed byte position');

    console.log(JSON.stringify({
      rows: ROWS,
      devices: DEVICES,
      archiveBytes: bytes,
      segmentsReturnedFor24h: first.segments.length,
      baselines: first.baselines.length,
      initialIndexMs: buildMs,
      noAppendRefreshMs: refreshMs,
      result: 'PASS',
    }, null, 2));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
