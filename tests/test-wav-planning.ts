import {
  BYTES_PER_MS,
  BYTES_PER_SECOND,
  CHANNELS,
  DEFAULT_SEGMENT_SECONDS,
  FRAME_BYTES,
  MAX_RIFF_DATA_BYTES,
  SAMPLE_RATE,
  planSegments,
} from '../src/services/wav-segments';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const EIGHT_HOURS_BYTES = 8 * 60 * 60 * BYTES_PER_SECOND; // 5 529 600 000

function main(): void {
  // The rate is derived from the real format: 48k stereo 16-bit.
  assert(SAMPLE_RATE === 48000, 'sample rate');
  assert(CHANNELS === 2, 'channels');
  assert(FRAME_BYTES === 4, 'frame bytes');
  assert(BYTES_PER_SECOND === 192000, `bytes per second: ${BYTES_PER_SECOND}`);
  assert(BYTES_PER_MS === 192, 'bytes per ms');

  // Eight hours at 30-minute segments: exactly 16 parts, none near the limit.
  const plan = planSegments(EIGHT_HOURS_BYTES);
  assert(plan.entries.length === 16, `expected 16 parts, got ${plan.entries.length}`);
  assert(plan.discardedBytes === 0, '8h is frame aligned');
  assert(plan.alignedBytes === EIGHT_HOURS_BYTES, 'aligned bytes');
  assert(plan.segmentBytes === 30 * 60 * BYTES_PER_SECOND, 'segment size derives from 30 min');

  let total = 0;
  for (const entry of plan.entries) {
    total += entry.dataSize;
    assert(entry.dataSize <= MAX_RIFF_DATA_BYTES, `part ${entry.index} exceeds uint32`);
    assert(entry.durationMs <= DEFAULT_SEGMENT_SECONDS * 1000, 'part duration exceeds 30min');
  }
  assert(total === plan.alignedBytes, `sum mismatch: ${total} != ${plan.alignedBytes}`);
  assert(plan.entries[15].startMs === 15 * 30 * 60 * 1000, 'last part start offset');

  // Sub-frame remainder is recorded, never silently dropped.
  const odd = planSegments(1001, 1);
  assert(odd.alignedBytes === 1000, 'aligned');
  assert(odd.discardedBytes === 1, 'discarded');

  // Invalid inputs are rejected, not clamped.
  let threw = false;
  try {
    planSegments(1000, 0);
  } catch {
    threw = true;
  }
  assert(threw, 'zero segment duration must throw');

  threw = false;
  try {
    planSegments(1000, 10_000_000);
  } catch {
    threw = true;
  }
  assert(threw, 'segment larger than RIFF must throw');

  console.log('✅ wav planning: 192000 B/s from real format, 16 parts for 8h, RIFF bounds');
}

main();
