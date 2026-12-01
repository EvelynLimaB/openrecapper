'use strict';

// Records the argv it received and (by default) kills the requested PID, so
// the watchdog's tree-termination path can be exercised without taskkill.
const fs = require('fs');

const argv = process.argv.slice(2);
const marker = process.env.OCR_TASKKILL_MARKER;

if (marker) {
  fs.appendFileSync(marker, JSON.stringify({ pid: process.pid, argv }) + '\n', 'ascii');
}

if (process.env.OCR_TASKKILL_MODE === 'hang') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  process.exit(0);
}

if (process.env.OCR_TASKKILL_MODE === 'fail') {
  process.exit(1);
}

const pidIndex = argv.indexOf('/PID');
if (pidIndex >= 0) {
  const target = Number(argv[pidIndex + 1]);
  if (Number.isInteger(target) && target > 0) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

process.exit(0);
