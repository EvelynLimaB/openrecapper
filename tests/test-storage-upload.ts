import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  StorageService,
  StorageIntegrityError,
} from '../src/services/storage-service';
import {
  AmbiguousSessionError,
  LEGACY_WAV_NAME,
  MANIFEST_NAME,
  ManifestInvalidError,
  writeWavSegments,
} from '../src/services/wav-segments';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

interface RecordedPut {
  key: string;
  bytes: number;
  sha256: string;
}

function makeFakeClient(options: { failOnKey?: string; failAfterBytes?: number } = {}) {
  const puts: RecordedPut[] = [];

  const client = {
    async send(command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) {
      if (command.constructor.name !== 'PutObjectCommand') return {};

      const key = String(command.input.Key);

      if (options.failOnKey && key.includes(options.failOnKey)) {
        throw new Error('simulated network failure');
      }

      const body = command.input.Body as AsyncIterable<Buffer> | Buffer;
      const hash = crypto.createHash('sha256');
      let bytes = 0;

      if (Buffer.isBuffer(body)) {
        hash.update(body);
        bytes = body.length;
      } else {
        for await (const chunk of body) {
          hash.update(chunk);
          bytes += chunk.length;
          if (options.failAfterBytes && bytes >= options.failAfterBytes) {
            throw new Error('simulated read failure');
          }
        }
      }

      puts.push({ key, bytes, sha256: hash.digest('hex') });
      return {};
    },
  };

  return { client: client as never, puts };
}

async function seedSession(root: string, name = 'g_1_1000'): Promise<string> {
  const sessionDir = path.join(root, name);
  fs.mkdirSync(sessionDir, { recursive: true });

  const pcm = path.join(sessionDir, 'combined.pcm');
  fs.writeFileSync(pcm, Buffer.alloc(192000 * 2 + 12, 5));

  await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
  fs.writeFileSync(path.join(sessionDir, 'transcript.txt'), 'hello\n');
  fs.writeFileSync(path.join(sessionDir, 'metadata.json'), '{}\n');
  return sessionDir;
}

function readManifest(sessionDir: string) {
  return JSON.parse(fs.readFileSync(path.join(sessionDir, MANIFEST_NAME), 'utf8'));
}

function writeManifest(sessionDir: string, manifest: unknown): void {
  fs.writeFileSync(path.join(sessionDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-upload-'));

  try {
    // 1. Happy path: every part verified, manifest last, unique publication.
    const sessionDir = await seedSession(root);
    const fake = makeFakeClient();
    const storage = new StorageService({ client: fake.client });

    const first = await storage.uploadSession(sessionDir, 'Test Meeting');
    assert(first.publicationId.startsWith('pub-'), 'publication id');
    assert(first.manifestKey === `${first.prefix}/${MANIFEST_NAME}`, 'manifest key');
    assert(fake.puts[fake.puts.length - 1].key === first.manifestKey, 'manifest must be last');

    const audioPuts = fake.puts.filter((put) => put.key.endsWith('.wav'));
    assert(audioPuts.length === 3, `expected 3 audio parts, got ${audioPuts.length}`);

    const manifest = readManifest(sessionDir);
    for (const part of manifest.audio.parts) {
      const remote = first.parts.find((entry) => entry.logical === part.file);
      assert(Boolean(remote), `part not published: ${part.file}`);
      assert(remote!.sha256 === part.sha256, `uploaded hash differs for ${part.file}`);
      assert(remote!.key.includes(`/_objects/${first.publicationId}/`), 'part key not versioned');
    }

    const remoteManifest = JSON.parse(
      fs.readFileSync(path.join(sessionDir, MANIFEST_NAME), 'utf8'),
    ) as unknown;
    assert(Boolean(remoteManifest), 'local manifest missing');
    assert(first.files.length >= 5, 'remote manifest file list incomplete');

    // 2. A second publication uses different keys and leaves the first intact.
    const before = new Set(fake.puts.map((put) => put.key));
    const second = await storage.uploadSession(sessionDir, 'Test Meeting');
    assert(second.publicationId !== first.publicationId, 'publication id reused');
    assert(second.manifestKey === first.manifestKey, 'stable manifest key changed');

    const newKeys = fake.puts
      .map((put) => put.key)
      .filter((key) => !before.has(key) && !key.endsWith(MANIFEST_NAME));
    assert(newKeys.length > 0, 'second publication produced no new keys');
    assert(
      newKeys.every((key) => key.includes(`/_objects/${second.publicationId}/`)),
      'second publication reused or mixed object keys',
    );

    // 3. Integrity mismatch: abort, no manifest, no remote deletion.
    const corruptRoot = fs.mkdtempSync(path.join(root, 'corrupt-'));
    const corruptDir = await seedSession(corruptRoot);
    const corruptManifest = readManifest(corruptDir);
    corruptManifest.audio.parts[0].sha256 = 'f'.repeat(64);
    writeManifest(corruptDir, corruptManifest);

    const corruptFake = makeFakeClient();
    const corruptStorage = new StorageService({ client: corruptFake.client });

    let integrityFailed = false;
    try {
      await corruptStorage.uploadSession(corruptDir);
    } catch (err) {
      integrityFailed = true;
      assert(err instanceof StorageIntegrityError, `expected StorageIntegrityError, got ${err}`);
    }
    assert(integrityFailed, 'hash mismatch must abort the upload');
    assert(
      !corruptFake.puts.some((put) => put.key.endsWith(MANIFEST_NAME)),
      'manifest must not be published after an integrity failure',
    );

    // 4. Read failure after partial bytes: abort, no manifest.
    const readRoot = fs.mkdtempSync(path.join(root, 'read-'));
    const readDir = await seedSession(readRoot);
    const readFake = makeFakeClient({ failAfterBytes: 10 });
    const readStorage = new StorageService({ client: readFake.client });

    let readFailed = false;
    try {
      await readStorage.uploadSession(readDir);
    } catch {
      readFailed = true;
    }
    assert(readFailed, 'partial read failure must abort');
    assert(
      !readFake.puts.some((put) => put.key.endsWith(MANIFEST_NAME)),
      'manifest must not be published after a read failure',
    );

    // 5. Path traversal / absolute / drive / UNC / symlink: zero PUT.
    const unsafePaths = ['../evil.wav', '/etc/passwd', 'C:/evil.wav', '\\\\server\\share\\evil.wav', 'segments\\..\\evil.wav'];

    for (const unsafe of unsafePaths) {
      const unsafeRoot = fs.mkdtempSync(path.join(root, 'unsafe-'));
      const unsafeDir = await seedSession(unsafeRoot);
      const unsafeManifest = readManifest(unsafeDir);
      unsafeManifest.audio.parts[0].file = unsafe;
      writeManifest(unsafeDir, unsafeManifest);

      const unsafeFake = makeFakeClient();
      const unsafeStorage = new StorageService({ client: unsafeFake.client });

      let blocked = false;
      try {
        await unsafeStorage.uploadSession(unsafeDir);
      } catch {
        blocked = true;
      }
      assert(blocked, `unsafe path must be rejected: ${unsafe}`);
      assert(unsafeFake.puts.length === 0, `unsafe path reached the network: ${unsafe}`);
    }

    // Symlink inside the session.
    const linkRoot = fs.mkdtempSync(path.join(root, 'link-'));
    const linkDir = await seedSession(linkRoot);
    const linkManifest = readManifest(linkDir);
    const generation = linkManifest.audio.generation as string;
    const outside = path.join(linkRoot, 'outside.wav');
    fs.writeFileSync(outside, Buffer.alloc(64));
    const linkPath = path.join(linkDir, 'segments', generation, 'evil.wav');

    let symlinkCreated = false;
    try {
      fs.symlinkSync(outside, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      console.log('   (symlink test skipped: creating links requires privileges on this host)');
    }

    if (symlinkCreated) {
      linkManifest.audio.parts[0].file = `segments/${generation}/evil.wav`;
      writeManifest(linkDir, linkManifest);

      const linkFake = makeFakeClient();
      const linkStorage = new StorageService({ client: linkFake.client });
      let blocked = false;
      try {
        await linkStorage.uploadSession(linkDir);
      } catch {
        blocked = true;
      }
      assert(blocked, 'symlink must be rejected');
      assert(linkFake.puts.length === 0, 'symlink reached the network');
    }

    // 6. Invalid manifest: fail before any PUT.
    const invalidRoot = fs.mkdtempSync(path.join(root, 'invalid-'));
    const invalidDir = path.join(invalidRoot, 'g_1_1000');
    fs.mkdirSync(invalidDir, { recursive: true });
    fs.writeFileSync(path.join(invalidDir, MANIFEST_NAME), '{not json');
    fs.writeFileSync(path.join(invalidDir, 'combined.pcm'), Buffer.alloc(1000));

    const invalidFake = makeFakeClient();
    const invalidStorage = new StorageService({ client: invalidFake.client });
    let invalidBlocked = false;
    try {
      await invalidStorage.uploadSession(invalidDir);
    } catch (err) {
      invalidBlocked = err instanceof ManifestInvalidError;
    }
    assert(invalidBlocked, 'invalid manifest must throw ManifestInvalidError');
    assert(invalidFake.puts.length === 0, 'invalid manifest reached the network');

    // 7. Ambiguous session: manifest + recording.wav.
    const ambiguousRoot = fs.mkdtempSync(path.join(root, 'ambiguous-'));
    const ambiguousDir = await seedSession(ambiguousRoot);
    fs.writeFileSync(path.join(ambiguousDir, LEGACY_WAV_NAME), Buffer.alloc(128));

    const ambiguousFake = makeFakeClient();
    const ambiguousStorage = new StorageService({ client: ambiguousFake.client });
    let ambiguousBlocked = false;
    try {
      await ambiguousStorage.uploadSession(ambiguousDir);
    } catch (err) {
      ambiguousBlocked = err instanceof AmbiguousSessionError;
    }
    assert(ambiguousBlocked, 'ambiguous session must throw AmbiguousSessionError');
    assert(ambiguousFake.puts.length === 0, 'ambiguous session reached the network');

    // 8. Legacy session: recording.wav + documents, never segments/.
    const legacyDir = path.join(root, 'legacy_1_1000');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, LEGACY_WAV_NAME), Buffer.alloc(2048, 1));
    fs.writeFileSync(path.join(legacyDir, 'transcript.txt'), 'legacy\n');
    fs.mkdirSync(path.join(legacyDir, 'segments', 'gen-old'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'segments', 'gen-old', 'recording-001.wav'), Buffer.alloc(64));

    const legacyFake = makeFakeClient();
    const legacyStorage = new StorageService({ client: legacyFake.client });
    const legacyPublication = await legacyStorage.uploadSession(legacyDir);

    const legacyKeys = legacyFake.puts.map((put) => put.key);
    assert(legacyKeys.some((key) => key.endsWith('/recording.wav')), 'legacy wav not uploaded');
    assert(legacyKeys.some((key) => key.endsWith('/transcript.txt')), 'legacy transcript not uploaded');
    assert(!legacyKeys.some((key) => key.includes('/segments/')), 'legacy upload leaked segments/');
    assert(
      legacyPublication.files.every((file) => !file.logical.startsWith('segments/')),
      'legacy publication lists segments',
    );

    console.log('✅ storage upload: versioned publications, streaming hashes, validation, legacy isolation');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
