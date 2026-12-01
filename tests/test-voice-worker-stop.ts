import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VoiceWorker } from '../src/workers/voice-worker';
import { RecordingSink } from '../src/services/recording-sink';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

interface SeededWorker {
  worker: VoiceWorker;
  seed: () => Promise<void>;
}

function makeWorker(root: string, closeImpl: () => Promise<void>): SeededWorker {
  const worker = new VoiceWorker({
    guildId: 'guild-1',
    channelId: 'channel-1',
    outputDir: root,
    client: {} as never,
  });

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const sink = {
    close: closeImpl,
    detach: () => undefined,
  } as unknown as RecordingSink;

  const decoder = {
    readableEnded: true,
    destroy: () => undefined,
  };

  const opusStream = {
    destroy: () => undefined,
  };

  (worker as unknown as { sinks: Map<string, RecordingSink> }).sinks.set('alice', sink);
  (worker as unknown as { userStreams: Map<string, unknown> }).userStreams.set('alice', {
    filePath: path.join(root, 'alice.pcm'),
    sink,
    decoder,
    opusStream,
    done,
    userId: 'alice',
    startedAt: Date.now(),
  });

  return {
    worker,
    seed: async () => { resolveDone(); },
  };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-stop-'));

  try {
    // 1. A speaking.start during stop() must not create a sink.
    const ok = makeWorker(root, async () => undefined);
    const stopPromise = ok.worker.stop();

    (ok.worker as unknown as {
      startUserStream: (userId: string, receiver: unknown) => void;
    }).startUserStream('bob', {});

    const sinks = (ok.worker as unknown as { sinks: Map<string, unknown> }).sinks;
    const streams = (ok.worker as unknown as { userStreams: Map<string, unknown> }).userStreams;

    assert(!sinks.has('bob'), 'a sink was created after stopping');
    assert(!streams.has('bob'), 'a user stream was created after stopping');

    await ok.seed();
    const first = await stopPromise;
    assert(first.writeErrors.length === 0, `unexpected write errors: ${first.writeErrors.join(', ')}`);

    // 2. stop() is memoized: same promise, no second teardown.
    const secondCall = ok.worker.stop();
    assert(secondCall === stopPromise, 'stop() must return the same promise');

    // 3. A failed sink is reported, not swallowed.
    const failing = makeWorker(root, async () => { throw new Error('disk gone'); });
    const failingStop = failing.worker.stop();
    await failing.seed();
    const failedResult = await failingStop;
    assert(failedResult.writeErrors.length === 1, 'write error was not reported');
    assert(/disk gone/.test(failedResult.writeErrors[0]), 'write error message missing');

    console.log('✅ voice worker stop: stopping guard, shared promise, write error reporting');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
