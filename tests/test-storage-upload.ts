import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  FileChangedDuringUploadError,
  StorageIntegrityError,
  StorageService,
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

interface StoredObject {
  bytes: Buffer;
  contentType: string;
  sha256: string;
}

interface FakeClient {
  client: never;
  objects: Map<string, StoredObject>;
  puts: Array<{ key: string; bytes: number; sha256: string; contentType: string }>;
  deletes: string[];
  state: {
    failWhen?: (key: string) => boolean;
    onChunk?: (key: string, total: number) => void;
    failAfterBytes?: number;
  };
}

function makeFakeClient(): FakeClient {
  const objects = new Map<string, StoredObject>();
  const puts: FakeClient['puts'] = [];
  const deletes: string[] = [];
  const state: FakeClient['state'] = {};

  const client = {
    async send(command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) {
      const name = command.constructor.name;

      if (name === 'DeleteObjectCommand') {
        deletes.push(String(command.input.Key));
        return {};
      }
      if (name !== 'PutObjectCommand') return {};

      const key = String(command.input.Key);
      if (state.failWhen?.(key)) {
        throw new Error('injected put failure');
      }

      const body = command.input.Body as Buffer | AsyncIterable<Buffer>;
      let bytes: Buffer;

      if (Buffer.isBuffer(body)) {
        bytes = body;
      } else {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of body) {
          const buf = Buffer.from(chunk);
          chunks.push(buf);
          total += buf.length;
          state.onChunk?.(key, total);
          if (state.failAfterBytes && total >= state.failAfterBytes) {
            throw new Error('simulated interrupted body');
          }
        }
        bytes = Buffer.concat(chunks);
      }

      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const contentType = String(command.input.ContentType);

      objects.set(key, { bytes, contentType, sha256 });
      puts.push({ key, bytes: bytes.length, sha256, contentType });
      return {};
    },
  };

  return { client: client as never, objects, puts, deletes, state };
}

function toWslPath(absolute: string): string {
  const resolved = path.resolve(absolute);
  const drive = resolved[0].toLowerCase();
  return `/mnt/${drive}/${resolved.slice(3).replace(/\\/g, '/')}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Creates a symlink. On Windows, unprivileged file symlinks are denied by the
 * OS policy; WSL (running as root) can create a real NTFS symlink, and the
 * upload itself still runs as the normal user. This only creates the fixture.
 */
function createSymlink(target: string, link: string, kind: 'file' | 'dir'): boolean {
  try {
    fs.symlinkSync(target, link, kind);
    return true;
  } catch {
    // Fall through to the WSL helper on Windows.
  }

  if (process.platform !== 'win32') return false;

  try {
    const command = `ln -s ${shellQuote(toWslPath(target))} ${shellQuote(toWslPath(link))}`;
    execFileSync('wsl', ['-d', 'Ubuntu-24.04', '--', 'bash', '-lc', command], {
      stdio: 'ignore',
    });
    return fs.lstatSync(link).isSymbolicLink();
  } catch {
    return false;
  }
}

function readManifest(sessionDir: string) {
  return JSON.parse(fs.readFileSync(path.join(sessionDir, MANIFEST_NAME), 'utf8'));
}

function writeManifest(sessionDir: string, manifest: unknown): void {
  fs.writeFileSync(path.join(sessionDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
}

function remoteManifest(fake: FakeClient, key: string): any {
  const stored = fake.objects.get(key);
  if (!stored) throw new Error(`remote manifest not found: ${key}`);
  return JSON.parse(stored.bytes.toString('utf8'));
}

interface Seeded {
  sessionDir: string;
  pcm: string;
}

async function seedSession(root: string, name: string): Promise<Seeded> {
  const sessionDir = path.join(root, name);
  fs.mkdirSync(sessionDir, { recursive: true });

  const pcm = path.join(sessionDir, 'combined.pcm');
  fs.writeFileSync(pcm, Buffer.alloc(192000 * 2 + 12, 5));

  await writeWavSegments(pcm, sessionDir, { segmentSeconds: 1 });
  fs.writeFileSync(path.join(sessionDir, 'transcript.txt'), 'hello\n');
  fs.writeFileSync(path.join(sessionDir, 'metadata.json'), '{}\n');
  return { sessionDir, pcm };
}

function validateRemoteManifest(
  fake: FakeClient,
  manifestKey: string,
  publicationId: string,
  allowEmptyParts = false,
): void {
  const remote = remoteManifest(fake, manifestKey);

  assert(remote.schemaVersion === 1, 'remote schemaVersion');
  assert(remote.publicationId === publicationId, 'publicationId mismatch');
  assert(!Number.isNaN(Date.parse(remote.generatedAt)), 'generatedAt invalid');
  assert(remote.session && typeof remote.session.dirName === 'string', 'session.dirName missing');
  assert(Array.isArray(remote.files) && remote.files.length > 0, 'files missing');
  assert(Array.isArray(remote.parts), 'parts missing');
  if (!allowEmptyParts) {
    assert(remote.parts.length > 0, 'parts empty');
  }
  assert(
    remote.files.every((file: { logical: string }) => file.logical !== MANIFEST_NAME),
    'local manifest leaked into the remote file list',
  );

  for (const file of remote.files) {
    const stored = fake.objects.get(file.key);
    assert(Boolean(stored), `missing object for ${file.logical}`);
    assert(stored!.bytes.length === file.bytes, `size mismatch for ${file.logical}`);
    assert(stored!.sha256 === file.sha256, `sha mismatch for ${file.logical}`);
    assert(stored!.contentType === file.contentType, `content-type mismatch for ${file.logical}`);
  }

  for (const part of remote.parts) {
    const stored = fake.objects.get(part.key);
    assert(Boolean(stored), `missing part object ${part.logical}`);
    const file = remote.files.find((entry: { logical: string }) => entry.logical === part.logical);
    assert(Boolean(file), `part not present in files: ${part.logical}`);
    assert(file.sha256 === part.sha256, `part hash differs from file: ${part.logical}`);
  }
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-upload-'));

  try {
    // 1. First publication: remote manifest is the body actually uploaded.
    const { sessionDir } = await seedSession(root, 'g_1_1000');
    const firstFake = makeFakeClient();
    const firstStorage = new StorageService({ client: firstFake.client });

    const first = await firstStorage.uploadSession(sessionDir, 'Test Meeting');
    assert(firstFake.puts[firstFake.puts.length - 1].key === first.manifestKey, 'manifest not last');
    validateRemoteManifest(firstFake, first.manifestKey, first.publicationId);

    const firstKeys = Array.from(firstFake.objects.keys());

    // 2. Second publication: new publication id and new object keys.
    const second = await firstStorage.uploadSession(sessionDir, 'Test Meeting');
    assert(second.publicationId !== first.publicationId, 'publication id reused');
    assert(second.manifestKey === first.manifestKey, 'stable manifest key changed');

    const newKeys = Array.from(firstFake.objects.keys()).filter((key) => !firstKeys.includes(key));
    assert(newKeys.length > 0, 'second publication produced no new objects');
    assert(
      newKeys.every((key) => key.includes(`/_objects/${second.publicationId}/`)),
      'second publication reused keys from the first',
    );
    for (const key of firstKeys) {
      assert(firstFake.objects.has(key), `first publication object removed: ${key}`);
    }
    validateRemoteManifest(firstFake, second.manifestKey, second.publicationId);

    // 3. Stable manifest PUT fails: previous manifest and objects survive.
    const stableBefore = Buffer.from(firstFake.objects.get(second.manifestKey)!.bytes);
    const keysBefore = Array.from(firstFake.objects.keys());

    firstFake.state.failWhen = (key) => key === second.manifestKey;

    let failedManifest = false;
    try {
      await firstStorage.uploadSession(sessionDir, 'Test Meeting');
    } catch {
      failedManifest = true;
    }
    assert(failedManifest, 'manifest PUT failure must abort');

    const stableAfter = firstFake.objects.get(second.manifestKey)!.bytes;
    assert(stableAfter.equals(stableBefore), 'previous stable manifest changed');

    for (const key of keysBefore) {
      assert(firstFake.objects.has(key), `previous object lost after failed publish: ${key}`);
    }

    const orphanKeys = Array.from(firstFake.objects.keys()).filter((key) => !keysBefore.includes(key));
    assert(orphanKeys.length > 0, 'failed attempt left no orphan objects to inspect');
    assert(orphanKeys.every((key) => key.includes('_objects/')), 'orphans outside _objects/');
    assert(firstFake.deletes.length === 0, 'failed publish must not delete objects');

    firstFake.state.failWhen = undefined;

    // 4. Integrity mismatch: no manifest, no DeleteObject, previous objects intact.
    const corrupt = await seedSession(root, 'g_1_1001');
    const corruptManifest = readManifest(corrupt.sessionDir);
    corruptManifest.audio.parts[0].sha256 = 'f'.repeat(64);
    writeManifest(corrupt.sessionDir, corruptManifest);

    const corruptFake = makeFakeClient();
    const corruptStorage = new StorageService({ client: corruptFake.client });

    let integrityFailed = false;
    try {
      await corruptStorage.uploadSession(corrupt.sessionDir);
    } catch (err) {
      integrityFailed = err instanceof StorageIntegrityError;
    }
    assert(integrityFailed, 'hash mismatch must throw StorageIntegrityError');
    assert(
      !corruptFake.puts.some((put) => put.key.endsWith(MANIFEST_NAME)),
      'manifest published after an integrity failure',
    );
    assert(corruptFake.deletes.length === 0, 'integrity failure issued DeleteObject');

    // 5. Path traversal / absolute / drive / UNC / symlink: zero PUT.
    const unsafePaths = [
      '../evil.wav',
      '/etc/passwd',
      'C:/evil.wav',
      '\\\\server\\share\\evil.wav',
      'segments\\..\\evil.wav',
    ];

    for (let index = 0; index < unsafePaths.length; index += 1) {
      const unsafe = unsafePaths[index];
      const seeded = await seedSession(root, `g_7_${2000 + index}`);
      const manifest = readManifest(seeded.sessionDir);
      manifest.audio.parts[0].file = unsafe;
      writeManifest(seeded.sessionDir, manifest);

      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });

      let blocked = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch {
        blocked = true;
      }
      assert(blocked, `unsafe path accepted: ${unsafe}`);
      assert(fake.puts.length === 0, `unsafe path reached the network: ${unsafe}`);
    }

    // Symlink in the final component.
    const linkSeeded = await seedSession(root, 'g_3_1000');
    const linkManifest = readManifest(linkSeeded.sessionDir);
    const linkGeneration = linkManifest.audio.generation as string;
    const outside = path.join(root, 'outside.wav');
    fs.writeFileSync(outside, Buffer.alloc(64));
    const linkPath = path.join(linkSeeded.sessionDir, 'segments', linkGeneration, 'evil.wav');

    const symlinkCreated = createSymlink(outside, linkPath, 'file');
    if (!symlinkCreated) {
      console.log('   (symlink final-component test skipped: link creation unavailable)');
    }

    if (symlinkCreated) {
      linkManifest.audio.parts[0].file = `segments/${linkGeneration}/evil.wav`;
      writeManifest(linkSeeded.sessionDir, linkManifest);

      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });
      let blocked = false;
      try {
        await storage.uploadSession(linkSeeded.sessionDir);
      } catch {
        blocked = true;
      }
      assert(blocked, 'final-component symlink accepted');
      assert(fake.puts.length === 0, 'final-component symlink reached the network');
      console.log('   (final-component symlink rejected before any PUT)');
    }

    // Symlink in an intermediate component.
    const dirSeeded = await seedSession(root, 'g_4_1000');
    const dirManifest = readManifest(dirSeeded.sessionDir);
    const dirGeneration = dirManifest.audio.generation as string;
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'evil.wav'), Buffer.alloc(64));
    const linkDirPath = path.join(dirSeeded.sessionDir, 'segments', dirGeneration, 'linkdir');

    const dirLinkCreated = createSymlink(outsideDir, linkDirPath, 'dir');
    if (!dirLinkCreated) {
      console.log('   (symlink intermediate-component test skipped: link creation unavailable)');
    }

    if (dirLinkCreated) {
      dirManifest.audio.parts[0].file = `segments/${dirGeneration}/linkdir/evil.wav`;
      writeManifest(dirSeeded.sessionDir, dirManifest);

      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });
      let blocked = false;
      try {
        await storage.uploadSession(dirSeeded.sessionDir);
      } catch {
        blocked = true;
      }
      assert(blocked, 'intermediate-component symlink accepted');
      assert(fake.puts.length === 0, 'intermediate-component symlink reached the network');
      console.log('   (intermediate-component symlink rejected before any PUT)');
    }

    // 6. File changed during upload (append / truncate).
    for (const [modeIndex, mode] of (['append', 'truncate'] as const).entries()) {
      const seeded = await seedSession(root, `g_2_${1000 + modeIndex}`);
      const manifest = readManifest(seeded.sessionDir);
      const partFile = path.join(seeded.sessionDir, manifest.audio.parts[0].file);

      const fake = makeFakeClient();
      let mutated = false;
      fake.state.onChunk = (key, total) => {
        if (mutated) return;
        if (!key.endsWith('.wav') || total <= 0) return;
        mutated = true;
        if (mode === 'append') {
          fs.appendFileSync(partFile, Buffer.alloc(4, 1));
        } else {
          fs.truncateSync(partFile, 10);
        }
      };

      const storage = new StorageService({ client: fake.client });
      let changedFailed = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch (err) {
        changedFailed = err instanceof FileChangedDuringUploadError;
      }

      assert(mutated, `mutation hook did not run (${mode})`);
      assert(changedFailed, `file change during upload not detected (${mode})`);
      assert(
        !fake.puts.some((put) => put.key.endsWith(MANIFEST_NAME)),
        `manifest published after a changed file (${mode})`,
      );
      assert(fake.deletes.length === 0, `changed file triggered DeleteObject (${mode})`);
    }

    // 7. Invalid manifest: fail before any PUT.
    const invalidDir = path.join(root, 'invalid_1_1000');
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

    // 8. Ambiguous session.
    const ambiguous = await seedSession(root, 'g_5_1000');
    fs.writeFileSync(path.join(ambiguous.sessionDir, LEGACY_WAV_NAME), Buffer.alloc(128));

    const ambiguousFake = makeFakeClient();
    const ambiguousStorage = new StorageService({ client: ambiguousFake.client });
    let ambiguousBlocked = false;
    try {
      await ambiguousStorage.uploadSession(ambiguous.sessionDir);
    } catch (err) {
      ambiguousBlocked = err instanceof AmbiguousSessionError;
    }
    assert(ambiguousBlocked, 'ambiguous session must throw AmbiguousSessionError');
    assert(ambiguousFake.puts.length === 0, 'ambiguous session reached the network');

    // 9. Legacy session: recording.wav + documents, never segments/.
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
    validateRemoteManifest(
      legacyFake,
      legacyPublication.manifestKey,
      legacyPublication.publicationId,
      true,
    );

    // 10. File swapped (same size) between validation and open: zero PUT.
    {
      const seeded = await seedSession(root, 'g_8_1000');
      const manifest = readManifest(seeded.sessionDir);
      const logical = manifest.audio.parts[0].file;
      const absolute = path.join(seeded.sessionDir, logical);
      const original = fs.readFileSync(absolute);

      let swapped = false;
      const fake = makeFakeClient();
      const storage = new StorageService({
        client: fake.client,
        beforeOpen: (entryLogical) => {
          if (entryLogical !== logical || swapped) return;
          swapped = true;
          fs.renameSync(absolute, `${absolute}.bak`);
          fs.writeFileSync(absolute, Buffer.alloc(original.length, 9));
        },
      });

      let failed = false;
      let identityFailure = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch (err) {
        failed = true;
        identityFailure = err instanceof FileChangedDuringUploadError;
      }

      assert(swapped, 'swap hook did not run');
      assert(failed, 'same-size file swap was accepted');
      assert(identityFailure, `unexpected error: ${identityFailure}`);
      assert(fake.puts.length === 0, 'a swapped file reached the network');
    }

    // 11. Directory swapped between validation and open: zero PUT.
    {
      const seeded = await seedSession(root, 'g_9_1000');
      const manifest = readManifest(seeded.sessionDir);
      const generation = manifest.audio.generation as string;
      const generationDir = path.join(seeded.sessionDir, 'segments', generation);
      const copyDir = `${generationDir}-copy`;

      let swapped = false;
      const fake = makeFakeClient();
      const storage = new StorageService({
        client: fake.client,
        beforeOpen: () => {
          if (swapped) return;
          swapped = true;
          fs.cpSync(generationDir, copyDir, { recursive: true });
          fs.renameSync(generationDir, `${generationDir}-orig`);
          fs.renameSync(copyDir, generationDir);
        },
      });

      let failed = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch (err) {
        failed = err instanceof FileChangedDuringUploadError;
      }
      assert(swapped, 'directory swap hook did not run');
      assert(failed, 'directory swap was accepted');
      assert(fake.puts.length === 0, 'a swapped directory reached the network');
    }

    // 12. Junction/reparse point in an intermediate component (Windows).
    if (process.platform === 'win32') {
      const seeded = await seedSession(root, 'g_11_1000');
      const manifest = readManifest(seeded.sessionDir);
      const generation = manifest.audio.generation as string;
      const generationDir = path.join(seeded.sessionDir, 'segments', generation);
      const realDir = `${generationDir}-real`;

      fs.renameSync(generationDir, realDir);
      let junctionCreated = false;
      try {
        fs.symlinkSync(realDir, generationDir, 'junction');
        junctionCreated = true;
      } catch {
        console.log('   (junction test skipped: junction creation failed)');
      }

      if (junctionCreated) {
        const fake = makeFakeClient();
        const storage = new StorageService({ client: fake.client });
        let blocked = false;
        try {
          await storage.uploadSession(seeded.sessionDir);
        } catch {
          blocked = true;
        }
        assert(blocked, 'junction intermediate component was accepted');
        assert(fake.puts.length === 0, 'junction reached the network');
        console.log('   (Windows junction rejected before any PUT)');
      }
    }

    // 13. Valid manifest + emptied PCM: fail closed, preserve the publication.
    {
      const seeded = await seedSession(root, 'g_10_1000');
      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });

      const first = await storage.uploadSession(seeded.sessionDir);
      const stableBefore = Buffer.from(fake.objects.get(first.manifestKey)!.bytes);
      const keysBefore = Array.from(fake.objects.keys());

      fs.truncateSync(seeded.pcm, 0);

      let failed = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch (err) {
        failed = err instanceof ManifestInvalidError;
      }

      assert(failed, 'emptied PCM was published from a stale manifest');
      assert(
        fake.objects.get(first.manifestKey)!.bytes.equals(stableBefore),
        'stable manifest changed after the stale-source failure',
      );
      for (const key of keysBefore) {
        assert(fake.objects.has(key), `previous object removed: ${key}`);
      }
      assert(fake.deletes.length === 0, 'stale source triggered DeleteObject');
    }

    // 14. Same-size PCM replacement: hash mismatch, preserve publication.
    {
      const seeded = await seedSession(root, 'g_12_1000');
      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });

      const first = await storage.uploadSession(seeded.sessionDir);
      const stableBefore = Buffer.from(fake.objects.get(first.manifestKey)!.bytes);
      const pcmSize = fs.statSync(seeded.pcm).size;
      fs.writeFileSync(seeded.pcm, Buffer.alloc(pcmSize, 0));

      let failed = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch (err) {
        failed = err instanceof ManifestInvalidError;
      }

      assert(failed, 'same-size PCM replacement was accepted');
      assert(
        fake.objects.get(first.manifestKey)!.bytes.equals(stableBefore),
        'stable manifest changed after the PCM replacement',
      );
    }

    // 15. Interrupted body during a later publication: previous publication
    // survives, no DeleteObject, stable manifest untouched.
    {
      const seeded = await seedSession(root, 'g_13_1000');
      const fake = makeFakeClient();
      const storage = new StorageService({ client: fake.client });

      const first = await storage.uploadSession(seeded.sessionDir);
      const stableBefore = Buffer.from(fake.objects.get(first.manifestKey)!.bytes);
      const keysBefore = Array.from(fake.objects.keys());

      fake.state.failAfterBytes = 10;

      let failed = false;
      try {
        await storage.uploadSession(seeded.sessionDir);
      } catch {
        failed = true;
      }

      assert(failed, 'interrupted upload must abort');
      assert(
        fake.objects.get(first.manifestKey)!.bytes.equals(stableBefore),
        'stable manifest changed after an interrupted upload',
      );
      for (const key of keysBefore) {
        assert(fake.objects.has(key), `previous object removed: ${key}`);
      }
      assert(fake.deletes.length === 0, 'interrupted upload issued DeleteObject');
    }

    // 16. Incomplete manifest coverage: no publication, stable pointer intact.
    {
      const mutations: Array<{ name: string; mutate: (manifest: any) => void }> = [
        { name: 'missing first part', mutate: (m) => m.audio.parts.shift() },
        { name: 'missing middle part', mutate: (m) => m.audio.parts.splice(1, 1) },
        { name: 'missing last part', mutate: (m) => m.audio.parts.pop() },
        { name: 'duplicated part', mutate: (m) => m.audio.parts.push({ ...m.audio.parts[0] }) },
        { name: 'reordered parts', mutate: (m) => { const [a, b] = [m.audio.parts[0], m.audio.parts[1]]; m.audio.parts[0] = b; m.audio.parts[1] = a; } },
        { name: 'alignedBytes changed', mutate: (m) => { m.audio.alignedBytes += 4; } },
        { name: 'discardedBytes changed', mutate: (m) => { m.audio.discardedBytes += 1; } },
        { name: 'sum mismatch', mutate: (m) => { m.audio.parts[0].bytes += 4; } },
      ];

      for (const [index, mutation] of mutations.entries()) {
        const seeded = await seedSession(root, `g_14_${1000 + index}`);
        const fake = makeFakeClient();
        const storage = new StorageService({ client: fake.client });

        const first = await storage.uploadSession(seeded.sessionDir);
        const stableBefore = Buffer.from(fake.objects.get(first.manifestKey)!.bytes);
        const keysBefore = Array.from(fake.objects.keys());
        const putsBefore = fake.puts.length;

        const manifest = readManifest(seeded.sessionDir);
        mutation.mutate(manifest);
        writeManifest(seeded.sessionDir, manifest);

        let failed = false;
        try {
          await storage.uploadSession(seeded.sessionDir);
        } catch (err) {
          failed = err instanceof ManifestInvalidError;
        }

        assert(failed, `incomplete manifest was published: ${mutation.name}`);
        assert(
          fake.objects.get(first.manifestKey)!.bytes.equals(stableBefore),
          `stable pointer changed: ${mutation.name}`,
        );
        for (const key of keysBefore) {
          assert(fake.objects.has(key), `previous object removed: ${mutation.name}`);
        }
        assert(fake.puts.length === putsBefore, `new objects uploaded: ${mutation.name}`);
        assert(fake.deletes.length === 0, `DeleteObject issued: ${mutation.name}`);
      }
    }

    console.log('✅ storage upload: remote manifest body, versioned keys, descriptor integrity, path safety');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

