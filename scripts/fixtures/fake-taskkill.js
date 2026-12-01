'use strict';

// Simulates a taskkill that never finishes within the watchdog budget.
const fs = require('fs');

const marker = process.env.OCR_TASKKILL_MARKER;
if (marker) {
  fs.appendFileSync(marker, `${process.pid}\n`, 'ascii');
}

Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
process.exit(0);
