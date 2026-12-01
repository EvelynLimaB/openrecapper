'use strict';

/**
 * Eight-hour soak for WAV segmentation.
 *
 * NOT part of `npm test`: it writes ~5.53 GB of PCM plus ~5.53 GB of WAV parts
 * (~11 GB free required) and takes minutes. Run it on demand, against a
 * temporary directory (never recordings/):
 *
 *   npm run build
 *   node scripts/soak-wav-8h.js D:\RPG\soak-8h
 */

const fs = require('fs');
const path = require('path');
const {
  BYTES_PER_SECOND,
  DEFAULT_SEGMENT_SECONDS,
  writeWavSegments,
} = require('../dist/services/wav-segments');

const EIGHT_HOURS = 8 * 60 * 60 * BYTES_PER_SECOND; // 5 529 600 000 bytes

async function main() {
  const workdir = process.argv[2];
  if (!workdir) {
    console.error('usage: node scripts/soak-wav-8h.js <workdir>');
    process.exit(2);
  }

  fs.mkdirSync(workdir, { recursive: true });
  const sessionDir = path.join(workdir, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  const pcmPath = path.join(sessionDir, 'combined.pcm');

  console.log(`[soak] writing ${EIGHT_HOURS} bytes to ${pcmPath}`);
  const handle = fs.openSync(pcmPath, 'w');
  const block = Buffer.alloc(4 * 1024 * 1024, 0);
  let written = 0;
  try {
    while (written < EIGHT_HOURS) {
      const size = Math.min(block.length, EIGHT_HOURS - written);
      fs.writeSync(handle, block, 0, size);
      written += size;
      if (written % (512 * 1024 * 1024) === 0) {
        console.log(`[soak] ${(written / 1024 / 1024 / 1024).toFixed(2)} GiB written`);
      }
    }
  } finally {
    fs.closeSync(handle);
  }

  const started = Date.now();
  const result = await writeWavSegments(pcmPath, sessionDir, {
    segmentSeconds: DEFAULT_SEGMENT_SECONDS,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  const totalBytes = result.parts.reduce((sum, part) => sum + part.bytes, 0);
  const maxPart = Math.max(...result.parts.map((part) => part.bytes));

  if (result.parts.length !== 16) throw new Error(`expected 16 parts, got ${result.parts.length}`);
  if (totalBytes !== result.alignedBytes) throw new Error('byte sum mismatch');
  if (totalBytes !== EIGHT_HOURS) throw new Error(`expected ${EIGHT_HOURS} aligned bytes, got ${totalBytes}`);
  if (maxPart > 0xffffffff - 36) throw new Error('RIFF overflow');
  if (result.discardedBytes !== 0) throw new Error(`unexpected discard: ${result.discardedBytes}`);

  const manifest = JSON.parse(
    fs.readFileSync(path.join(sessionDir, 'session.manifest.json'), 'utf8'),
  );
  if (manifest.audio.parts.length !== 16) throw new Error('manifest part count mismatch');
  if (manifest.audio.sourceSha256 !== result.sourceSha256) throw new Error('manifest hash mismatch');

  const memory = process.memoryUsage();
  console.log(JSON.stringify({
    ok: true,
    durationSeconds: Number(seconds),
    parts: result.parts.length,
    totalBytes,
    maxPartBytes: maxPart,
    generation: result.generation,
    sourceSha256: result.sourceSha256,
    rssMiB: Math.round(memory.rss / 1024 / 1024),
    heapUsedMiB: Math.round(memory.heapUsed / 1024 / 1024),
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
