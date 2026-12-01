import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assembleAudio } from '../src/services/audio-assembly';
import { LEGACY_WAV_NAME, MANIFEST_NAME } from '../src/services/wav-segments';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-assembly-'));
  try {
    // 1. Mixdown failure: warning, no parts, no throw.
    const failedDir = path.join(root, 'failed');
    fs.mkdirSync(failedDir);

    const failed = await assembleAudio({
      files: ['a.pcm'],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: failedDir,
      mixdown: async () => {
        throw new Error('simulated mixdown failure');
      },
    });
    assert(failed.parts.length === 0, 'failed assembly must return no parts');
    assert(/simulated mixdown failure/.test(failed.warning), 'warning must carry the cause');

    // 2. Success: parts + manifest + audio-parts.txt.
    const okDir = path.join(root, 'ok');
    fs.mkdirSync(okDir);

    const ok = await assembleAudio({
      files: ['a.pcm'],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: okDir,
      segmentSeconds: 1,
      mixdown: async (_files, _starts, _startedAt, outputPath) => {
        fs.writeFileSync(outputPath, Buffer.alloc(192000 * 2, 1));
      },
    });
    assert(ok.parts.length === 2, `expected 2 parts, got ${ok.parts.length}`);
    assert(ok.warning === '', 'successful assembly must not warn');
    assert(fs.existsSync(path.join(okDir, MANIFEST_NAME)), 'manifest missing');
    assert(fs.existsSync(path.join(okDir, 'audio-parts.txt')), 'audio-parts.txt missing');

    // 3. The secondary text file must not destroy a completed assembly.
    const blockedDir = path.join(root, 'blocked');
    fs.mkdirSync(blockedDir);
    fs.mkdirSync(path.join(blockedDir, 'audio-parts.txt'));

    const blocked = await assembleAudio({
      files: ['a.pcm'],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: blockedDir,
      segmentSeconds: 1,
      mixdown: async (_files, _starts, _startedAt, outputPath) => {
        fs.writeFileSync(outputPath, Buffer.alloc(192000, 1));
      },
    });
    assert(blocked.parts.length === 1, 'audio-parts.txt failure discarded the parts');
    assert(/audio-parts\.txt could not be written/.test(blocked.warning), 'warning must mention the text file');
    assert(fs.existsSync(path.join(blockedDir, MANIFEST_NAME)), 'manifest must survive');

    // 4. Legacy session: no writes, recording.wav is returned.
    const legacyDir = path.join(root, 'legacy');
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(path.join(legacyDir, LEGACY_WAV_NAME), Buffer.alloc(128));
    const legacy = await assembleAudio({
      files: [],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: legacyDir,
      mixdown: async () => {
        throw new Error('must not run for a legacy session');
      },
    });
    assert(legacy.parts.length === 0, 'legacy must not produce parts');
    assert(legacy.legacyRecordingPath?.endsWith(LEGACY_WAV_NAME), 'legacy path not returned');
    assert(!fs.existsSync(path.join(legacyDir, 'segments')), 'legacy session got segments');

    // 5. Invalid manifest: error, no parts, no writes.
    const invalidDir = path.join(root, 'invalid');
    fs.mkdirSync(invalidDir);
    fs.writeFileSync(path.join(invalidDir, MANIFEST_NAME), '{not json');
    const invalid = await assembleAudio({
      files: [],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: invalidDir,
      mixdown: async () => undefined,
    });
    assert(invalid.parts.length === 0, 'invalid manifest produced parts');
    assert(Boolean(invalid.manifestError), 'invalid manifest error missing');
    assert(!fs.existsSync(path.join(invalidDir, 'segments')), 'invalid session was written');

    // 6. Ambiguous session: error, no parts, no writes.
    const ambiguousDir = path.join(root, 'ambiguous');
    fs.mkdirSync(ambiguousDir);
    fs.writeFileSync(path.join(ambiguousDir, MANIFEST_NAME), JSON.stringify({
      schemaVersion: 2,
      audio: {
        format: 'pcm_s16le_48k_stereo',
        combinedPcm: 'combined.pcm',
        sourceBytes: 0,
        alignedBytes: 0,
        discardedBytes: 0,
        segmentSeconds: 1800,
        sourceSha256: 'a'.repeat(64),
        generation: 'gen-x-y',
        parts: [
          {
            file: 'segments/gen-x-y/recording-001.wav',
            startMs: 0,
            durationMs: 0,
            bytes: 0,
            sha256: 'b'.repeat(64),
          },
        ],
      },
    }));
    fs.writeFileSync(path.join(ambiguousDir, LEGACY_WAV_NAME), Buffer.alloc(64));
    const ambiguous = await assembleAudio({
      files: [],
      userStartTimes: new Map(),
      sessionStartedAt: 0,
      sessionDir: ambiguousDir,
      mixdown: async () => undefined,
    });
    assert(ambiguous.parts.length === 0, 'ambiguous session produced parts');
    assert(ambiguous.manifestError === 'ambiguous', 'ambiguous error missing');
    assert(!fs.existsSync(path.join(ambiguousDir, 'segments')), 'ambiguous session was written');

    console.log('✅ audio assembly: failure isolation, secondary write isolation, legacy/invalid/ambiguous');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
