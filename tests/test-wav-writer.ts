import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Writable } from 'stream';
import {
  MANIFEST_NAME,
  WavStreamWriter,
  wavHeader,
  writeWavSegments,
} from '../src/services/wav-segments';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function expectReject(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    assert(pattern.test(message), `unexpected rejection: ${message}`);
    return;
  }
  throw new Error('expected a rejection');
}

class LateErrorStream extends Writable {
  writeReturned: boolean | null = null;

  write(chunk: unknown, callback?: (error?: Error | null) => void): boolean {
    const returned = super.write(chunk as Buffer, callback);
    this.writeReturned = returned;
    return returned;
  }

  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    setTimeout(() => callback(new Error('late write failure')), 10);
  }
}

class SlowSuccessStream extends Writable {
  writeReturned: boolean | null = null;

  constructor() {
    super({ highWaterMark: 1 });
  }

  write(chunk: unknown, callback?: (error?: Error | null) => void): boolean {
    const returned = super.write(chunk as Buffer, callback);
    this.writeReturned = returned;
    return returned;
  }

  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    setTimeout(() => callback(), 10);
  }
}

class BackpressureErrorStream extends Writable {
  writeReturned: boolean | null = null;

  constructor() {
    super({ highWaterMark: 1 });
  }

  write(chunk: unknown, callback?: (error?: Error | null) => void): boolean {
    const returned = super.write(chunk as Buffer, callback);
    this.writeReturned = returned;
    return returned;
  }

  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    setTimeout(() => callback(new Error('backpressure failure')), 10);
  }
}

class NeverCallbackStream extends Writable {
  _write(_chunk: Buffer, _encoding: BufferEncoding, _callback: (error?: Error | null) => void): void {
    // Never calls back: the test destroys the stream instead.
  }
}

class FailingFinalStream extends Writable {
  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    callback();
  }

  _final(callback: (error?: Error | null) => void): void {
    callback(new Error('final failed'));
  }
}

class FailingPartStream extends Writable {
  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    callback(new Error('simulated disk failure'));
  }
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-writer-'));

  try {
    // 1. write() returns true, callback fails later: must reject.
    {
      const stream = new LateErrorStream();
      const writer = new WavStreamWriter(stream);
      await expectReject(writer.write(Buffer.alloc(64)), /late write failure/);
      assert(stream.writeReturned === true, 'test setup: expected write() to return true');
    }

    // 2. write() returns false, then error, no drain: must reject and not hang.
    {
      const stream = new BackpressureErrorStream();
      const writer = new WavStreamWriter(stream);
      await expectReject(writer.write(Buffer.alloc(1024)), /backpressure failure/);
      assert(stream.writeReturned === false, 'test setup: expected write() to return false');
    }

    // 3. write() returns false, then drain/flush: must resolve.
    {
      const stream = new SlowSuccessStream();
      const writer = new WavStreamWriter(stream);
      await writer.write(Buffer.alloc(1024, 7));
      assert(stream.writeReturned === false, 'test setup: expected write() to return false');
    }

    // 4. Premature close before the callback: must reject.
    {
      const stream = new NeverCallbackStream();
      const writer = new WavStreamWriter(stream);
      const pending = writer.write(Buffer.alloc(64));
      stream.destroy();
      await expectReject(pending, /closed before/i);
    }

    // 5. Failure during finish: must reject.
    {
      const stream = new FailingFinalStream();
      const writer = new WavStreamWriter(stream);
      await expectReject(writer.finish(), /final failed/);
    }

    // 6. Byte-for-byte WAV output.
    {
      const sessionDir = path.join(root, 'bytes');
      fs.mkdirSync(sessionDir);
      const pcm = path.join(sessionDir, 'combined.pcm');
      const payload = Buffer.alloc(1000, 9);
      fs.writeFileSync(pcm, payload);

      const result = await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
      assert(result.parts.length === 1, `expected 1 part, got ${result.parts.length}`);
      const written = fs.readFileSync(path.join(sessionDir, result.parts[0].file));
      const expected = Buffer.concat([wavHeader(payload.length), payload]);
      assert(written.equals(expected), 'WAV bytes differ from header+payload');
    }

    // 7. A disk error during a part prevents manifest publication.
    {
      const sessionDir = path.join(root, 'disk');
      fs.mkdirSync(sessionDir);
      const pcm = path.join(sessionDir, 'combined.pcm');
      fs.writeFileSync(pcm, Buffer.alloc(1000, 4));

      let failed = false;
      try {
        await writeWavSegments(pcm, sessionDir, {
          segmentSeconds: 1,
          createPartStream: () => new FailingPartStream(),
        });
      } catch (err) {
        failed = true;
        assert(/simulated disk failure/.test(String(err)), `unexpected: ${String(err)}`);
      }
      assert(failed, 'disk failure must abort generation');
      assert(
        !fs.existsSync(path.join(sessionDir, MANIFEST_NAME)),
        'manifest was published despite the disk failure',
      );
      const segmentsDir = path.join(sessionDir, 'segments');
      const leftovers = fs.existsSync(segmentsDir)
        ? fs.readdirSync(segmentsDir).filter((entry) => entry.startsWith('.staging-'))
        : [];
      assert(leftovers.length === 0, `staging left behind: ${leftovers.join(', ')}`);
    }

    console.log('✅ wav writer: callback errors, backpressure, premature close, finish, bytes, manifest safety');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
