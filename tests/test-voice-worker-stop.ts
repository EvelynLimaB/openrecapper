import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Writable } from 'stream';
import { VoiceWorker } from '../src/workers/voice-worker';
import { RecordingSink } from '../src/services/recording-sink';
import { SubscriptionDrain } from '../src/services/subscription-drain';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

interface Fixture {
  worker: VoiceWorker;
  opus: PassThrough;
  decoder: PassThrough;
  collected: () => Buffer;
  writeErrors: () => Promise<string[]>;
}

/**
 * Seeds the worker with REAL streams: an objectMode PassThrough as the opus
 * subscription, a PassThrough as the decoder, and a Writable collector so the
 * decoder is actually consumed and can emit 'end'.
 */
function makeWorker(
  root: string,
  options: { decoderDrainTimeoutMs?: number } = {},
): Fixture {
  const worker = new VoiceWorker({
    guildId: 'guild-1',
    channelId: 'channel-1',
    outputDir: root,
    client: {} as never,
    decoderDrainTimeoutMs: options.decoderDrainTimeoutMs ?? 5_000,
  });

  const opus = new PassThrough({ objectMode: true });
  const decoder = new PassThrough();
  const chunks: Buffer[] = [];

  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });

  opus.pipe(decoder);
  decoder.pipe(collector);

  const sink = {
    close: async () => undefined,
    detach: () => undefined,
  } as unknown as RecordingSink;

  const drain = new SubscriptionDrain(
    opus as unknown as PassThrough & { push: (chunk: unknown) => boolean },
    decoder,
    () => undefined,
  );

  (worker as unknown as { sinks: Map<string, RecordingSink> }).sinks.set('alice', sink);
  (worker as unknown as { userStreams: Map<string, unknown> }).userStreams.set('alice', {
    filePath: path.join(root, 'alice.pcm'),
    sink,
    decoder,
    drain,
    userId: 'alice',
    startedAt: Date.now(),
  });

  return {
    worker,
    opus,
    decoder,
    collected: () => Buffer.concat(chunks),
    writeErrors: async () => {
      const result = await worker.stop();
      return result.writeErrors;
    },
  };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-stop-'));

  try {
    // 1. Packets accepted before stop are drained to the decoder, in order.
    {
      const fixture = makeWorker(root);
      const first = Buffer.alloc(1024, 1);
      const second = Buffer.alloc(1024, 2);
      fixture.opus.write(first);
      fixture.opus.write(second);

      const result = await fixture.worker.stop();
      assert(result.writeErrors.length === 0, `unexpected errors: ${result.writeErrors.join(', ')}`);

      const collected = fixture.collected();
      assert(collected.length === 2048, `expected 2048 bytes, got ${collected.length}`);
      assert(collected.equals(Buffer.concat([first, second])), 'drained bytes differ from accepted bytes');
    }

    // 2. The last chunk written immediately before stop is not lost.
    {
      const fixture = makeWorker(root);
      const last = Buffer.alloc(3840, 7);
      fixture.opus.write(last);
      const result = await fixture.worker.stop();
      assert(result.writeErrors.length === 0, `unexpected errors: ${result.writeErrors.join(', ')}`);
      assert(fixture.collected().equals(last), 'last chunk was lost');
    }

    // 3. close before end is an explicit failure, not silent success.
    {
      const fixture = makeWorker(root);
      fixture.opus.write(Buffer.alloc(256, 3));
      fixture.opus.destroy(); // no EOF
      const errors = await fixture.writeErrors();
      assert(errors.length >= 1, 'premature close was not reported');
      assert(/closed before end|did not drain/i.test(errors.join(' ')), `unexpected: ${errors.join(', ')}`);
    }

    // 4. Decoder error during drain is reported.
    {
      const fixture = makeWorker(root);
      fixture.opus.write(Buffer.alloc(256, 4));
      const stopping = fixture.worker.stop();
      fixture.decoder.destroy(new Error('decoder exploded'));
      const result = await stopping;
      assert(
        result.writeErrors.some((message) => /decoder exploded|closed before end|decoder error/i.test(message)),
        `error not reported: ${result.writeErrors.join(', ')}`,
      );
    }

    // 5. Drain timeout is reported (and bounded).
    {
      const fixture = makeWorker(root, { decoderDrainTimeoutMs: 50 });
      // Detach the collector so the decoder never reaches 'end'.
      fixture.decoder.unpipe();
      fixture.opus.write(Buffer.alloc(256, 5));

      const started = Date.now();
      const result = await fixture.worker.stop();
      const elapsed = Date.now() - started;

      assert(elapsed < 2000, `timeout not bounded: ${elapsed}ms`);
      assert(
        result.writeErrors.some((message) => /timed out|did not drain/i.test(message)),
        `timeout not reported: ${result.writeErrors.join(', ')}`,
      );
    }

    // 6. A new subscription during stop() is refused.
    {
      const fixture = makeWorker(root);
      const stopPromise = fixture.worker.stop();
      (fixture.worker as unknown as {
        startUserStream: (userId: string, receiver: unknown) => void;
      }).startUserStream('bob', {});

      const sinks = (fixture.worker as unknown as { sinks: Map<string, unknown> }).sinks;
      const streams = (fixture.worker as unknown as { userStreams: Map<string, unknown> }).userStreams;
      assert(!sinks.has('bob'), 'a sink was created after stopping');
      assert(!streams.has('bob'), 'a user stream was created after stopping');
      await stopPromise;
    }

    // 7. Concurrent stop() calls share one promise and one teardown.
    {
      const fixture = makeWorker(root);
      const first = fixture.worker.stop();
      const second = fixture.worker.stop();
      assert(first === second, 'stop() must return the same promise');
      await first;
      assert(fixture.worker.stop() === first, 'late stop() must return the same promise');
    }

    // 8. A failing sink is reported through StopResult.writeErrors.
    {
      const worker = new VoiceWorker({
        guildId: 'g',
        channelId: 'c',
        outputDir: root,
        client: {} as never,
      });
      const sink = {
        close: async () => { throw new Error('disk gone'); },
        detach: () => undefined,
      } as unknown as RecordingSink;
      (worker as unknown as { sinks: Map<string, RecordingSink> }).sinks.set('alice', sink);

      const result = await worker.stop();
      assert(result.writeErrors.length === 1, 'sink failure not reported');
      assert(/disk gone/.test(result.writeErrors[0]), 'sink failure message missing');
    }

    console.log('✅ voice worker stop: real-stream drain, EOF, premature close, error, timeout, single-flight');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
