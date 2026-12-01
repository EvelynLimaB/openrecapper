import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Writable } from 'stream';
import { once } from 'events';
import { RecordingSink, RecordingSinkError } from '../src/services/recording-sink';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function assertRejectsMessage(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  return promise.then(
    () => { throw new Error('expected rejection, got resolution'); },
    (err) => {
      const message = err instanceof Error ? err.message : String(err);
      assert(pattern.test(message), `unexpected rejection: ${message}`);
    },
  );
}

const FIXED_CLOCK = () => 1_000_000;

async function ticks(times = 2): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 200 reconnections; byte-for-byte comparison against the expected buffer. */
async function testReconnections(file: string): Promise<void> {
  let factoryCalls = 0;
  const sink = new RecordingSink({
    filePath: file,
    now: FIXED_CLOCK,
    createStream: (target) => {
      factoryCalls += 1;
      return fs.createWriteStream(target, { flags: 'a' });
    },
  });

  const chunk = 3840; // 20 ms of 48 kHz stereo s16le
  const cycles = 200;
  const expected = Buffer.alloc(chunk * cycles);

  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const value = cycle % 251;
    const block = Buffer.alloc(chunk, value);
    block.copy(expected, cycle * chunk);

    const decoder = new PassThrough();
    sink.writeFrom(decoder);
    decoder.write(block);
    await ticks(1);

    const ended = once(decoder, 'end');
    decoder.end();
    await ended;
    sink.detach(decoder);
  }

  await sink.close();

  const actual = fs.readFileSync(file);
  assert(actual.length === expected.length, `length: ${actual.length} != ${expected.length}`);
  assert(actual.equals(expected), 'file content differs from the expected buffer');
  assert(factoryCalls === 1, `factory must be called once, got ${factoryCalls}`);
}

/** Backpressure: full content, 16 MiB. */
async function testBackpressure(file: string): Promise<void> {
  const sink = new RecordingSink({ filePath: file, now: FIXED_CLOCK });
  const decoder = new PassThrough({ highWaterMark: 64 * 1024 });
  sink.writeFrom(decoder);

  const block = Buffer.alloc(256 * 1024, 9);
  const blocks = 64;
  for (let i = 0; i < blocks; i += 1) {
    if (!decoder.write(block)) {
      await once(decoder, 'drain');
    }
  }

  const ended = once(decoder, 'end');
  decoder.end();
  await ended;
  await sink.close();

  const expected = Buffer.concat(Array.from({ length: blocks }, () => block));
  const actual = fs.readFileSync(file);
  assert(actual.equals(expected), 'backpressure lost or reordered bytes');
}

/** Pending data already accepted by the sink is flushed on close. */
async function testFlushWithPendingData(file: string): Promise<void> {
  const sink = new RecordingSink({ filePath: file, now: FIXED_CLOCK });
  const decoder = new PassThrough();
  sink.writeFrom(decoder);

  const payload = Buffer.alloc(8192, 3);
  decoder.write(payload);

  // Wait until the pipe actually delivered the chunk to the filler (the fixed
  // clock records 1_000_000 on the first chunk). Do NOT attach a 'data'
  // listener: that would switch the decoder to flowing mode and steal the
  // bytes from the pipe under test.
  for (let i = 0; i < 100 && sink.getLastChunkTime() === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(sink.getLastChunkTime() !== 0, 'the sink never received the pending chunk');

  await sink.close();

  const actual = fs.readFileSync(file);
  assert(actual.length >= payload.length, `pending data lost: ${actual.length}`);
  assert(actual.subarray(0, payload.length).equals(payload), 'pending payload corrupted');
}

/** Write error surfaces immediately, with reason 'write-error'. */
async function testWriteError(root: string): Promise<void> {
  const flaky = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error('simulated disk full'));
    },
  });

  const sink = new RecordingSink({
    filePath: path.join(root, 'flaky.pcm'),
    now: FIXED_CLOCK,
    createStream: () => flaky,
  });

  const decoder = new PassThrough();
  sink.writeFrom(decoder);
  decoder.write(Buffer.alloc(4096));
  await ticks(4);

  await assertRejectsMessage(sink.close(), /disk full/);
  const repeated = await sink.close().catch((err) => err);
  assert(repeated instanceof RecordingSinkError, 'repeat close must return the same failure');
  assert(repeated.reason === 'write-error', `reason: ${repeated.reason}`);
}

/** close without error and without finish is 'premature-close'. */
async function testPrematureClose(root: string): Promise<void> {
  const stream = new Writable({ write(_c, _e, cb) { cb(); } });
  const sink = new RecordingSink({
    filePath: path.join(root, 'premature.pcm'),
    now: FIXED_CLOCK,
    createStream: () => stream,
  });

  stream.destroy();

  const failure = await sink.close().catch((err) => err);
  assert(failure instanceof RecordingSinkError, 'premature close must reject');
  assert(failure.reason === 'premature-close', `reason: ${failure.reason}`);
}

/** finish followed by close resolves exactly once, and close() is memoized. */
async function testNormalCloseAndIdempotency(file: string): Promise<void> {
  const sink = new RecordingSink({ filePath: file, now: FIXED_CLOCK });
  const decoder = new PassThrough();
  sink.writeFrom(decoder);
  decoder.write(Buffer.alloc(1024, 1));

  const ended = once(decoder, 'end');
  decoder.end();
  await ended;

  const first = sink.close();
  const second = sink.close();
  assert(first === second, 'close() must return the same promise');
  await first;
  await sink.close();

  assert(fs.statSync(file).size === 1024, 'normal close changed the file size');
}

/** writeFrom after close throws 'invalid-state'. */
async function testWriteAfterClose(root: string): Promise<void> {
  const sink = new RecordingSink({ filePath: path.join(root, 'closed.pcm'), now: FIXED_CLOCK });
  await sink.close();

  let failure: unknown;
  try {
    sink.writeFrom(new PassThrough());
  } catch (err) {
    failure = err;
  }
  assert(failure instanceof RecordingSinkError, 'writeFrom after close must throw');
  assert((failure as RecordingSinkError).reason === 'invalid-state', 'reason must be invalid-state');
}

/** Two decoders cannot share one sink. */
async function testTwoDecoders(root: string): Promise<void> {
  const sink = new RecordingSink({ filePath: path.join(root, 'two.pcm'), now: FIXED_CLOCK });
  sink.writeFrom(new PassThrough());

  let failure: unknown;
  try {
    sink.writeFrom(new PassThrough());
  } catch (err) {
    failure = err;
  }
  assert(failure instanceof RecordingSinkError, 'second decoder must be rejected');
  assert((failure as RecordingSinkError).reason === 'invalid-state', 'reason must be invalid-state');
}

/** A stale detach must not clear the newer decoder. */
async function testStaleDetach(root: string): Promise<void> {
  const sink = new RecordingSink({ filePath: path.join(root, 'stale.pcm'), now: FIXED_CLOCK });
  const first = new PassThrough();
  const second = new PassThrough();

  sink.writeFrom(first);
  sink.detach(first);
  sink.writeFrom(second);
  sink.detach(first); // stale

  assert(sink.attachedDecoder === second, 'stale detach removed the current decoder');
  sink.detach(second);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sink-'));
  try {
    await testReconnections(path.join(root, 'reconnections.pcm'));
    await testBackpressure(path.join(root, 'backpressure.pcm'));
    await testFlushWithPendingData(path.join(root, 'pending.pcm'));
    await testNormalCloseAndIdempotency(path.join(root, 'normal.pcm'));
    await testWriteError(root);
    await testPrematureClose(root);
    await testWriteAfterClose(root);
    await testTwoDecoders(root);
    await testStaleDetach(root);
    console.log('✅ recording sink: exact bytes, backpressure, failure reasons, state guards');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
