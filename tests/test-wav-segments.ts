import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AmbiguousSessionError,
  FRAME_BYTES,
  LEGACY_WAV_NAME,
  LegacySessionError,
  MANIFEST_NAME,
  ManifestInvalidError,
  SessionContentMismatchError,
  classifySession,
  validateManifestCoverage,
  writeWavSegments,
} from '../src/services/wav-segments';
import { acquireSessionLock } from '../src/services/session-lock';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readHeader(file: string) {
  const buf = fs.readFileSync(file);
  return {
    riff: buf.toString('ascii', 0, 4),
    riffSize: buf.readUInt32LE(4),
    wave: buf.toString('ascii', 8, 12),
    data: buf.toString('ascii', 36, 40),
    dataSize: buf.readUInt32LE(40),
    fileSize: buf.length,
  };
}

function readManifest(sessionDir: string) {
  return JSON.parse(fs.readFileSync(path.join(sessionDir, MANIFEST_NAME), 'utf8'));
}

function writeManifest(sessionDir: string, manifest: unknown): void {
  fs.writeFileSync(path.join(sessionDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
}

function seedSession(root: string): { sessionDir: string; pcm: string; rawBytes: number } {
  const sessionDir = path.join(root, 'g_1_1000');
  fs.mkdirSync(sessionDir, { recursive: true });
  const pcm = path.join(sessionDir, 'combined.pcm');
  const rawBytes = 192000 * 3 + 123;
  fs.writeFileSync(pcm, Buffer.alloc(rawBytes, 7));
  return { sessionDir, pcm, rawBytes };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wav-'));
  try {
    // 1. Generation, manifest, hashes, headers.
    const { sessionDir, pcm, rawBytes } = seedSession(root);
    fs.mkdirSync(path.join(sessionDir, 'segments'), { recursive: true });
    fs.mkdirSync(path.join(sessionDir, 'segments', '.staging-stale'));

    const before = await classifySession(sessionDir);
    assert(before.status === 'absent', `expected absent, got ${before.status}`);

    const first = await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
    assert(first.parts.length === 4, `expected 4 parts, got ${first.parts.length}`);
    assert(first.reused === false, 'first run must generate');
    assert(first.sourceBytes === rawBytes, 'sourceBytes');
    assert(first.alignedBytes === Math.floor(rawBytes / FRAME_BYTES) * FRAME_BYTES, 'alignedBytes');
    assert(first.discardedBytes === rawBytes - first.alignedBytes, 'discardedBytes');

    const manifest = readManifest(sessionDir);
    assert(manifest.schemaVersion === 2, 'manifest schema');
    assert(manifest.audio.generation === first.generation, 'generation recorded');

    let total = 0;
    for (const part of first.parts) {
      total += part.bytes;
      const absolute = path.join(sessionDir, part.file);
      assert(fs.existsSync(absolute), `missing part ${part.file}`);
      assert(part.file.startsWith(`segments/${first.generation}/`), 'part path not versioned');

      const header = readHeader(absolute);
      assert(header.riff === 'RIFF' && header.wave === 'WAVE', 'bad RIFF/WAVE');
      assert(header.data === 'data', 'missing data chunk');
      assert(header.dataSize === header.fileSize - 44, 'data size mismatch');
      assert(header.riffSize === header.dataSize + 36, 'RIFF size mismatch');

      // Single hash definition: the complete WAV file, header included.
      assert(part.sha256 === sha256File(absolute), `hash mismatch for ${part.file}`);
      const manifestPart = manifest.audio.parts.find(
        (entry: { file: string }) => entry.file === part.file,
      );
      assert(manifestPart.sha256 === part.sha256, 'manifest hash differs from result');
    }
    assert(total === first.alignedBytes, `sum mismatch: ${total}`);
    assert(
      !fs.existsSync(path.join(sessionDir, 'segments', '.staging-stale')),
      'stale staging not removed',
    );

    const valid = await classifySession(sessionDir);
    assert(valid.status === 'valid', `expected valid, got ${valid.status}`);

    // 2. Idempotent reuse, same generation and totals.
    const second = await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
    assert(second.reused === true, 'second run must reuse');
    assert(second.generation === first.generation, 'reuse changed the generation');
    assert(second.alignedBytes === first.alignedBytes, 'alignedBytes diverged');
    assert(second.discardedBytes === first.discardedBytes, 'discardedBytes diverged');
    assert(second.sourceSha256 === first.sourceSha256, 'source hash diverged');

    // 3. Corrupt one part: regeneration, new generation, old generation removed.
    fs.truncateSync(path.join(sessionDir, second.parts[1].file), 100);
    const third = await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
    assert(third.reused === false, 'corrupt part must force regeneration');
    assert(third.generation !== first.generation, 'generation must change');
    assert(!fs.existsSync(path.join(sessionDir, 'segments', first.generation)), 'old generation kept');
    assert(fs.statSync(path.join(sessionDir, third.parts[1].file)).size > 100, 'part not regenerated');

    // 4. Injected failure before publish: old manifest and parts survive.
    const beforeFailure = readManifest(sessionDir);
    fs.appendFileSync(pcm, Buffer.alloc(FRAME_BYTES, 1));

    let failed = false;
    try {
      await writeWavSegments(pcm, sessionDir, {
        segmentSeconds: 1,
        onBeforePublish: () => {
          throw new Error('injected publish failure');
        },
      });
    } catch (err) {
      failed = true;
      assert(/injected publish failure/.test(String(err)), 'unexpected failure cause');
    }
    assert(failed, 'injected failure must reject');

    const afterFailure = readManifest(sessionDir);
    assert(afterFailure.audio.generation === beforeFailure.audio.generation, 'manifest changed on failure');
    for (const part of afterFailure.audio.parts) {
      assert(fs.existsSync(path.join(sessionDir, part.file)), `previous part lost: ${part.file}`);
    }
    const stagingLeft = fs
      .readdirSync(path.join(sessionDir, 'segments'))
      .filter((entry) => entry.startsWith('.staging-'));
    assert(stagingLeft.length === 0, `staging not cleaned: ${stagingLeft.join(', ')}`);

    // 5. Source mutation after the reads is detected.
    let mutated = false;
    try {
      await writeWavSegments(pcm, sessionDir, {
        segmentSeconds: 1,
        onBeforePublish: () => {
          fs.appendFileSync(pcm, Buffer.alloc(FRAME_BYTES, 2));
        },
      });
    } catch (err) {
      mutated = true;
      assert(/changed while it was being segmented/.test(String(err)), `unexpected: ${String(err)}`);
    }
    assert(mutated, 'source mutation must be detected');

    // 6. Zero-byte source: no manifest, no generation, no invalid v2 schema.
    {
      const emptyDir = path.join(root, 'empty_1_1000');
      fs.mkdirSync(emptyDir, { recursive: true });
      const emptyPcm = path.join(emptyDir, 'combined.pcm');
      fs.writeFileSync(emptyPcm, Buffer.alloc(0));

      const empty = await writeWavSegments(emptyPcm, emptyDir, { segmentSeconds: 1 });
      assert(empty.parts.length === 0, 'zero-byte source produced parts');
      assert(empty.alignedBytes === 0, 'zero-byte alignedBytes');
      assert(!fs.existsSync(path.join(emptyDir, MANIFEST_NAME)), 'empty manifest was published');
      assert(!fs.existsSync(path.join(emptyDir, 'segments')), 'empty session got segments');
      const classification = await classifySession(emptyDir);
      assert(classification.status === 'absent', `empty session classified as ${classification.status}`);
    }

    // 6b. A valid manifest plus an emptied source must fail closed instead of
    // silently keeping the old generation as if it were current.
    {
      const staleRoot = path.join(root, 'stale_1_1000');
      fs.mkdirSync(staleRoot, { recursive: true });
      const stalePcm = path.join(staleRoot, 'combined.pcm');
      fs.writeFileSync(stalePcm, Buffer.alloc(192000, 3));
      await writeWavSegments(stalePcm, staleRoot, { segmentSeconds: 1 });

      const beforeStale = readManifest(staleRoot);
      fs.truncateSync(stalePcm, 0);

      let staleFailed = false;
      try {
        await writeWavSegments(stalePcm, staleRoot, { segmentSeconds: 1 });
      } catch (err) {
        staleFailed = err instanceof SessionContentMismatchError;
      }
      assert(staleFailed, 'emptied source with a valid manifest must fail closed');

      const afterStale = readManifest(staleRoot);
      assert(
        afterStale.audio.generation === beforeStale.audio.generation,
        'manifest changed after the stale-source failure',
      );
      for (const part of afterStale.audio.parts) {
        assert(fs.existsSync(path.join(staleRoot, part.file)), `old part removed: ${part.file}`);
      }
    }

    // 6c. Crash residue: a stale staging directory is removed on the next run
    // and the new generation is published; the old one is replaced only after.
    {
      const crashRoot = path.join(root, 'crash_1_1000');
      fs.mkdirSync(crashRoot, { recursive: true });
      const crashPcm = path.join(crashRoot, 'combined.pcm');
      fs.writeFileSync(crashPcm, Buffer.alloc(192000, 6));

      const first = await writeWavSegments(crashPcm, crashRoot, { segmentSeconds: 1 });
      const staging = path.join(crashRoot, 'segments', '.staging-crash');
      fs.mkdirSync(staging, { recursive: true });
      fs.writeFileSync(path.join(staging, 'partial.wav'), Buffer.alloc(16));

      fs.appendFileSync(crashPcm, Buffer.alloc(FRAME_BYTES, 1));
      const second = await writeWavSegments(crashPcm, crashRoot, { segmentSeconds: 1 });

      assert(!fs.existsSync(staging), 'stale staging survived');
      assert(second.generation !== first.generation, 'generation did not change');
      const manifest = readManifest(crashRoot);
      assert(manifest.audio.generation === second.generation, 'manifest not republished');
      for (const part of manifest.audio.parts) {
        assert(fs.existsSync(path.join(crashRoot, part.file)), `new part missing: ${part.file}`);
      }
    }

    // 6d. Concurrent generation is refused by the session lock.
    {
      const lockedRoot = path.join(root, 'locked_1_1000');
      fs.mkdirSync(lockedRoot, { recursive: true });
      const lockedPcm = path.join(lockedRoot, 'combined.pcm');
      fs.writeFileSync(lockedPcm, Buffer.alloc(192000, 2));

      const lock = await acquireSessionLock(lockedRoot, 'test-holder');
      let blocked = false;
      try {
        await writeWavSegments(lockedPcm, lockedRoot, { segmentSeconds: 1 });
      } catch (err) {
        blocked = err instanceof Error && /locked/i.test(err.message);
      } finally {
        await lock.release();
      }
      assert(blocked, 'concurrent generation was not refused');
      assert(!fs.existsSync(path.join(lockedRoot, MANIFEST_NAME)), 'locked run published a manifest');
    }

    // 6e. Manifest coverage: incomplete or inconsistent segment lists are
    // rejected before reuse or publication.
    {
      const mutations: Array<{ name: string; mutate: (manifest: any) => void }> = [
        { name: 'remove first segment', mutate: (m) => m.audio.parts.shift() },
        { name: 'remove middle segment', mutate: (m) => m.audio.parts.splice(1, 1) },
        { name: 'remove last segment', mutate: (m) => m.audio.parts.pop() },
        { name: 'duplicate an entry', mutate: (m) => m.audio.parts.push({ ...m.audio.parts[0] }) },
        { name: 'reorder entries', mutate: (m) => { const [a, b] = [m.audio.parts[0], m.audio.parts[1]]; m.audio.parts[0] = b; m.audio.parts[1] = a; } },
        { name: 'change alignedBytes', mutate: (m) => { m.audio.alignedBytes += FRAME_BYTES; } },
        { name: 'change discardedBytes', mutate: (m) => { m.audio.discardedBytes += 1; } },
        { name: 'zero alignedBytes', mutate: (m) => { m.audio.alignedBytes = 0; } },
        { name: 'inconsistent duration', mutate: (m) => { m.audio.parts[0].durationMs += 1000; } },
        { name: 'sum mismatch', mutate: (m) => { m.audio.parts[0].bytes += FRAME_BYTES; } },
      ];

      for (const [mutationIndex, mutation] of mutations.entries()) {
        const coverageDir = path.join(root, `coverage_${mutationIndex}_1000`);
        fs.mkdirSync(coverageDir, { recursive: true });
        const coveragePcm = path.join(coverageDir, 'combined.pcm');
        fs.writeFileSync(coveragePcm, Buffer.alloc(192000 * 3, 8));
        const valid = await writeWavSegments(coveragePcm, coverageDir, { segmentSeconds: 1 });

        const manifest = readManifest(coverageDir);
        mutation.mutate(manifest);
        writeManifest(coverageDir, manifest);

        assert(
          validateManifestCoverage(manifest) !== null,
          `mutation not detected by the validator: ${mutation.name}`,
        );

        let failed = false;
        try {
          await writeWavSegments(coveragePcm, coverageDir, { segmentSeconds: 1 });
        } catch {
          failed = true;
        }
        assert(failed, `writeWavSegments accepted an incomplete manifest: ${mutation.name}`);

        for (const part of valid.parts) {
          assert(
            fs.existsSync(path.join(coverageDir, part.file)),
            `generation removed on rejection: ${mutation.name}`,
          );
        }
      }
    }

    // 7. Legacy session: no generation, explicit refusal.
    const legacyDir = path.join(root, 'legacy_1_1000');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, LEGACY_WAV_NAME), Buffer.alloc(100));
    const legacyPcm = path.join(legacyDir, 'combined.pcm');
    fs.writeFileSync(legacyPcm, Buffer.alloc(1000));

    const legacyClassification = await classifySession(legacyDir);
    assert(legacyClassification.status === 'legacy', `expected legacy, got ${legacyClassification.status}`);
    let legacyRefused = false;
    try {
      await writeWavSegments(legacyPcm, legacyDir, { segmentSeconds: 1 });
    } catch (err) {
      legacyRefused = err instanceof LegacySessionError;
    }
    assert(legacyRefused, 'legacy session must be refused');
    assert(!fs.existsSync(path.join(legacyDir, 'segments')), 'legacy session got segments');

    // 7. Corrupt manifest is invalid, never absent/legacy.
    const invalidDir = path.join(root, 'invalid_1_1000');
    fs.mkdirSync(invalidDir, { recursive: true });
    fs.writeFileSync(path.join(invalidDir, MANIFEST_NAME), '{not json');
    fs.writeFileSync(path.join(invalidDir, 'combined.pcm'), Buffer.alloc(1000));
    const invalidClassification = await classifySession(invalidDir);
    assert(invalidClassification.status === 'invalid', `expected invalid, got ${invalidClassification.status}`);
    let invalidRefused = false;
    try {
      await writeWavSegments(path.join(invalidDir, 'combined.pcm'), invalidDir, { segmentSeconds: 1 });
    } catch (err) {
      invalidRefused = err instanceof ManifestInvalidError;
    }
    assert(invalidRefused, 'invalid manifest must fail before writing');

    // 8. Ambiguous session (manifest + recording.wav) is refused.
    const ambiguousDir = path.join(root, 'ambiguous_1_1000');
    fs.mkdirSync(ambiguousDir, { recursive: true });
    fs.copyFileSync(path.join(sessionDir, MANIFEST_NAME), path.join(ambiguousDir, MANIFEST_NAME));
    fs.writeFileSync(path.join(ambiguousDir, LEGACY_WAV_NAME), Buffer.alloc(100));
    fs.writeFileSync(path.join(ambiguousDir, 'combined.pcm'), Buffer.alloc(1000));
    const ambiguous = await classifySession(ambiguousDir);
    assert(ambiguous.status === 'ambiguous', `expected ambiguous, got ${ambiguous.status}`);
    let ambiguousRefused = false;
    try {
      await writeWavSegments(path.join(ambiguousDir, 'combined.pcm'), ambiguousDir, { segmentSeconds: 1 });
    } catch (err) {
      ambiguousRefused = err instanceof AmbiguousSessionError;
    }
    assert(ambiguousRefused, 'ambiguous session must be refused');

    console.log('✅ wav segments: transactional publish, full-file hashes, legacy/invalid/ambiguous guards');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
