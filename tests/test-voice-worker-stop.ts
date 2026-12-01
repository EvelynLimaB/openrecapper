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

interface SubscriptionHandle {
  opus: PassThrough;
  decoder: PassThrough;
  collected: () => Buffer;
}

/** Registers a real subscription through the worker's own release path. */
function subscribe(
  worker: VoiceWorker,
  root: string,
  userId: string,
  sink: RecordingSink,
): SubscriptionHandle {
  const opus = new PassThrough({ objectMode: true });
  const decoder = new PassThrough();
  const chunks: Buffer[] = [];
  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  decoder.pipe(collector);

  (worker as unknown as { sinks: Map<string, RecordingSink> }).sinks.set(userId, sink);
  (worker as unknown as {
    registerSubscription: (
      userId: string,
      filePath: string,
      opusStream: PassThrough,
      decoder: PassThrough,
      sink: RecordingSink,
    ) => void;
  }).registerSubscription(userId, path.join(root, `${userId}.pcm`), opus, decoder, sink);

  return { opus, decoder, collected: () => Buffer.concat(chunks) };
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

    // 9. Decoder error BEFORE stop() is preserved in StopResult.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 100,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;
      const sub = subscribe(worker, root, 'alice', sink);
      sub.opus.write(Buffer.alloc(256, 1));
      await new Promise((resolve) => setImmediate(resolve));
      sub.decoder.destroy(new Error('early decoder error'));
      await new Promise((resolve) => setImmediate(resolve));

      const result = await worker.stop();
      assert(
        result.writeErrors.some((message) => /early decoder error/.test(message)),
        `pre-stop decoder error lost: ${result.writeErrors.join(', ')}`,
      );
      assert(
        result.writeErrors.filter((message) => /early decoder error/.test(message)).length === 1,
        'pre-stop error reported more than once',
      );
    }

    // 10. Decoder close before end, before stop(), is preserved.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 100,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;
      const sub = subscribe(worker, root, 'bob', sink);
      sub.opus.write(Buffer.alloc(256, 2));
      await new Promise((resolve) => setImmediate(resolve));
      sub.decoder.destroy();
      await new Promise((resolve) => setImmediate(resolve));

      const result = await worker.stop();
      assert(
        result.writeErrors.some((message) => /closed before end|did not reach end/i.test(message)),
        `pre-stop close lost: ${result.writeErrors.join(', ')}`,
      );
    }

    // 11. Opus stream failure before stop() is preserved.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 50,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;
      const sub = subscribe(worker, root, 'carol', sink);
      sub.opus.write(Buffer.alloc(256, 3));
      sub.opus.destroy(new Error('opus boom'));
      await new Promise((resolve) => setImmediate(resolve));

      const result = await worker.stop();
      assert(
        result.writeErrors.some((message) => /opus boom/.test(message)),
        `pre-stop opus error lost: ${result.writeErrors.join(', ')}`,
      );
    }

    // 12. A second subscription after a failed one keeps the earlier error.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 100,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;

      const first = subscribe(worker, root, 'dave', sink);
      first.opus.write(Buffer.alloc(128, 4));
      await new Promise((resolve) => setImmediate(resolve));
      first.decoder.destroy(new Error('first subscription failed'));
      await new Promise((resolve) => setImmediate(resolve));

      const second = subscribe(worker, root, 'dave', sink);
      second.opus.write(Buffer.alloc(128, 5));
      const ended = new Promise<void>((resolve) => second.opus.once('end', resolve));
      second.opus.end();
      await ended;

      const result = await worker.stop();
      const matches = result.writeErrors.filter((message) => /first subscription failed/.test(message));
      assert(matches.length === 1, `earlier failure lost or duplicated: ${result.writeErrors.join(', ')}`);
      assert(
        !result.writeErrors.some((message) => /second|dave: decoder did not reach end/.test(message)),
        `normal second subscription produced a false positive: ${result.writeErrors.join(', ')}`,
      );
    }

    // 13. Multiple pre-stop failures are all reported, once each.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 100,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;

      const a = subscribe(worker, root, 'erin', sink);
      const b = subscribe(worker, root, 'frank', sink);
      a.opus.write(Buffer.alloc(64, 1));
      b.opus.write(Buffer.alloc(64, 2));
      await new Promise((resolve) => setImmediate(resolve));
      a.decoder.destroy(new Error('erin failed'));
      b.decoder.destroy(new Error('frank failed'));
      await new Promise((resolve) => setImmediate(resolve));

      const result = await worker.stop();
      assert(result.writeErrors.some((message) => /erin failed/.test(message)), 'erin lost');
      assert(result.writeErrors.some((message) => /frank failed/.test(message)), 'frank lost');
    }

    // 14. Normal subscription ending before stop() produces no false positive.
    {
      const worker = new VoiceWorker({
        guildId: 'g', channelId: 'c', outputDir: root, client: {} as never,
        decoderDrainTimeoutMs: 100,
      });
      const sink = { close: async () => undefined, detach: () => undefined } as unknown as RecordingSink;
      const sub = subscribe(worker, root, 'gina', sink);
      sub.opus.write(Buffer.alloc(128, 6));
      const ended = new Promise<void>((resolve) => sub.opus.once('end', resolve));
      sub.opus.end();
      await ended;

      const result = await worker.stop();
      assert(result.writeErrors.length === 0, `normal subscription reported errors: ${result.writeErrors.join(', ')}`);
      assert(sub.collected().length === 128, 'normal subscription bytes lost');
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
