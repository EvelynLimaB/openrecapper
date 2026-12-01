import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkerManager } from '../src/services/worker-manager';

// The ESM namespace above is a copy; the worker uses the real CommonJS module.
declare const require: (id: string) => unknown;
const realFs = require('fs') as typeof fs;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

interface FakeSession {
  guildId: string;
  channelId: string;
  requesterId: string;
  textChannelId: string;
  callName: string;
  worker: unknown;
  liveTranscription: null;
  finalSpeakerPresentations: null;
  startedAt: number;
  stoppedAt?: number;
  stopping?: boolean;
  stopPromise?: Promise<unknown> | null;
  silenceCheckTimer: null;
  sessionDir: string;
  activeMarkerPath: string;
  lease: unknown;
}

function makeSession(
  sessionDir: string,
  channelId: string,
  stopImpl?: () => Promise<void>,
): FakeSession {
  const worker = {
    hasReceivedAudio: () => false,
    stop: async () => {
      if (stopImpl) await stopImpl();
      return {
        files: [],
        userMap: new Map<string, string>(),
        userStartTimes: new Map<string, number>(),
        sessionStartedAt: Date.now() - 1000,
        sessionDir,
        writeErrors: [],
      };
    },
  };

  return {
    guildId: 'guild-1',
    channelId,
    requesterId: 'requester',
    textChannelId: 'text-1',
    callName: 'empty',
    worker,
    liveTranscription: null,
    finalSpeakerPresentations: null,
    startedAt: Date.now() - 1000,
    silenceCheckTimer: null,
    sessionDir,
    activeMarkerPath: path.join(sessionDir, 'session.active'),
    lease: { client: {}, guildId: 'guild-1', label: 'test' },
  };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-empty-'));
  const manager = WorkerManager.getInstance() as unknown as {
    sessions: Map<string, unknown>;
    stopSession: (session: unknown, reason: string) => Promise<{ finalized: boolean }>;
    transcribeAndDeliver: unknown;
  };

  const originalTranscribe = manager.transcribeAndDeliver;
  manager.transcribeAndDeliver = async () => undefined;

  try {
    // 1. Manual stop of an empty session writes the marker and deletes nothing.
    {
      const dir = path.join(root, 'manual');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'combined.pcm'), Buffer.alloc(0));
      fs.writeFileSync(path.join(dir, 'recording.wav'), Buffer.alloc(16));

      const session = makeSession(dir, 'channel-manual');
      manager.sessions.set(session.channelId, session);

      const result = await manager.stopSession(session, 'manual');
      assert(result.finalized === true, 'manual stop must finalize');
      assert(fs.existsSync(path.join(dir, 'session.empty.json')), 'manual marker missing');
      assert(fs.existsSync(path.join(dir, 'recording.wav')), 'manual stop deleted audio');
      assert(fs.existsSync(path.join(dir, 'combined.pcm')), 'manual stop deleted combined.pcm');
    }

    // 2. Automatic stop produces the same marker.
    {
      const dir = path.join(root, 'auto');
      fs.mkdirSync(dir);
      const session = makeSession(dir, 'channel-auto');
      manager.sessions.set(session.channelId, session);

      const result = await manager.stopSession(session, 'silence');
      assert(result.finalized === true, 'automatic stop must finalize');
      assert(fs.existsSync(path.join(dir, 'session.empty.json')), 'automatic marker missing');
    }

    // 3. Manual/automatic race: one marker write, one stoppedAt, one promise.
    {
      const dir = path.join(root, 'race');
      fs.mkdirSync(dir);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const session = makeSession(dir, 'channel-race', async () => { await gate; });
      manager.sessions.set(session.channelId, session);

      const originalWrite = realFs.writeFileSync;
      let markerWrites = 0;
      (realFs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((
        file: fs.PathOrFileDescriptor,
        ...rest: unknown[]
      ) => {
        if (String(file).endsWith('session.empty.json')) markerWrites += 1;
        return (originalWrite as unknown as (...args: unknown[]) => void)(file, ...rest);
      }) as typeof fs.writeFileSync;

      try {
        const manual = manager.stopSession(session, 'manual');
        const automatic = manager.stopSession(session, 'silence');
        assert(manual === automatic, 'concurrent stops must share one promise');

        const stoppedAt = session.stoppedAt;
        release();
        await manual;

        assert(session.stoppedAt === stoppedAt, 'stoppedAt changed during the race');
        assert(markerWrites === 1, `marker written ${markerWrites} times`);
        assert(fs.existsSync(path.join(dir, 'session.empty.json')), 'race marker missing');
      } finally {
        (realFs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWrite;
      }
    }

    console.log('✅ session empty: manual/auto parity, single marker, no deletion, single-flight');
  } finally {
    manager.transcribeAndDeliver = originalTranscribe;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
