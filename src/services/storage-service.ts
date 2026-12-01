import { S3Client, PutObjectCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import * as crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PassThrough, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { Config } from '../config';
import {
  AmbiguousSessionError,
  LEGACY_WAV_NAME,
  MANIFEST_NAME,
  ManifestInvalidError,
  classifySession,
  validateManifestCoverage,
} from './wav-segments';
import { withSessionLock } from './session-lock';

export interface RemoteFile {
  logical: string;
  key: string;
  bytes: number;
  contentType: string;
  sha256: string;
}

export interface RemotePart {
  index: number;
  logical: string;
  key: string;
  startMs: number;
  durationMs: number;
  sha256: string;
}

export interface PublicationResult {
  prefix: string;
  publicationId: string;
  manifestKey: string;
  uploadedFiles: string[];
  files: RemoteFile[];
  parts: RemotePart[];
  publicBase: string;
}

export class FileChangedDuringUploadError extends Error {
  constructor(readonly logical: string, detail: string) {
    super(`File changed during upload (${detail}): ${logical}`);
    this.name = 'FileChangedDuringUploadError';
  }
}

export class StorageIntegrityError extends Error {
  constructor(
    readonly key: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`SHA-256 mismatch for ${key}: expected ${expected}, got ${actual}`);
    this.name = 'StorageIntegrityError';
  }
}

export interface StorageServiceOptions {
  /** Test seam. Defaults to a real S3Client built from Config. */
  client?: S3Client;
  /**
   * Test seam used to simulate a swap between validation and open. It runs
   * immediately before the descriptor is opened. Never set in production.
   */
  beforeOpen?: (logical: string) => Promise<void> | void;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeMs: number;
}

interface SourceEntry {
  logical: string;
  absolute: string;
  /** Filled by resolveSafe before any upload. */
  realPath?: string;
  /** Filled by resolveSafe before any upload. */
  identity?: FileIdentity;
  size: number;
  contentType: string;
  expectedSha256?: string;
  isAudioPart: boolean;
  index?: number;
  startMs?: number;
  durationMs?: number;
}

function newPublicationId(): string {
  return `pub-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

export class StorageService {
  private client: S3Client;
  private bucket: string;
  private readonly beforeOpen?: (logical: string) => Promise<void> | void;

  constructor(options: StorageServiceOptions = {}) {
    this.bucket = Config.R2_BUCKET;
    this.beforeOpen = options.beforeOpen;
    this.client =
      options.client ??
      new S3Client({
        region: 'auto',
        endpoint: Config.R2_ENDPOINT,
        credentials: {
          accessKeyId: Config.R2_ACCESS_KEY_ID,
          secretAccessKey: Config.R2_SECRET_ACCESS_KEY,
        },
      });
  }

  static isConfigured(): boolean {
    return !!(
      Config.R2_BUCKET &&
      Config.R2_ACCESS_KEY_ID &&
      Config.R2_SECRET_ACCESS_KEY &&
      Config.R2_ENDPOINT
    );
  }

  async probe(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  async uploadSession(
    sessionDir: string,
    meetingFolder?: string,
  ): Promise<PublicationResult> {
    // Same lock as generation: an upload must not race a new generation.
    return withSessionLock(sessionDir, 'storage-upload', () =>
      this.uploadSessionLocked(sessionDir, meetingFolder),
    );
  }

  private async uploadSessionLocked(
    sessionDir: string,
    meetingFolder?: string,
  ): Promise<PublicationResult> {
    const dirName = path.basename(sessionDir);
    const parts = dirName.split('_');
    const timestamp = parseInt(parts[parts.length - 1], 10);
    const date = new Date(timestamp);
    const dateStr = date.toISOString().split('T')[0];

    const prefix = meetingFolder
      ? `recordings/${meetingFolder}/${dateStr}/${dirName}`
      : `recordings/${dateStr}/${dirName}`;

    const classification = await classifySession(sessionDir);

    if (classification.status === 'invalid') {
      throw new ManifestInvalidError(sessionDir, classification.reason);
    }
    if (classification.status === 'ambiguous') {
      throw new AmbiguousSessionError(sessionDir);
    }

    if (classification.status === 'valid') {
      await this.verifySourcePcm(sessionDir, classification.manifest);
    }

    const entries =
      classification.status === 'valid'
        ? await this.entriesFromManifest(sessionDir, classification.manifest)
        : this.entriesLegacy(sessionDir);

    // Validate the whole plan BEFORE the first PUT. This rejects traversal,
    // absolute paths, UNC/drive letters and symlinks with zero network calls.
    // The identity captured here is the one the upload must open.
    for (const entry of entries) {
      const resolved = await this.resolveSafe(sessionDir, entry.logical);
      entry.absolute = resolved.absolute;
      entry.realPath = resolved.realPath;
      entry.identity = resolved.identity;
      entry.size = resolved.size;
    }

    const publicationId = newPublicationId();
    const objectPrefix = `${prefix}/_objects/${publicationId}`;
    const publicBase = Config.R2_PUBLIC_URL || '';

    const uploadedFiles: string[] = [];
    const remoteFiles: RemoteFile[] = [];
    const remoteParts: RemotePart[] = [];

    const audioEntries = entries.filter((entry) => entry.isAudioPart);
    const documentEntries = entries.filter((entry) => !entry.isAudioPart);

    // 1. Audio parts, each hashed on the exact bytes sent to R2.
    for (const entry of audioEntries) {
      const key = `${objectPrefix}/${entry.logical}`;
      const sha256 = await this.putVerified(entry, key, entry.expectedSha256);
      uploadedFiles.push(key);
      remoteFiles.push({
        logical: entry.logical,
        key,
        bytes: entry.size,
        contentType: entry.contentType,
        sha256,
      });
      remoteParts.push({
        index: entry.index ?? remoteParts.length,
        logical: entry.logical,
        key,
        startMs: entry.startMs ?? 0,
        durationMs: entry.durationMs ?? 0,
        sha256,
      });
    }

    // 2. Documents.
    for (const entry of documentEntries) {
      const key = `${objectPrefix}/${entry.logical}`;
      const sha256 = await this.putVerified(entry, key, undefined);
      uploadedFiles.push(key);
      remoteFiles.push({
        logical: entry.logical,
        key,
        bytes: entry.size,
        contentType: entry.contentType,
        sha256,
      });
    }

    // 3. Stable remote manifest — the publication point, always last.
    const manifestKey = `${prefix}/${MANIFEST_NAME}`;
    const remoteManifest = {
      schemaVersion: 1,
      publicationId,
      generatedAt: new Date().toISOString(),
      session: {
        dirName,
        generation:
          classification.status === 'valid' ? classification.manifest.audio.generation : null,
        legacy: classification.status === 'legacy',
      },
      files: remoteFiles,
      parts: remoteParts,
    };

    const manifestBody = Buffer.from(JSON.stringify(remoteManifest, null, 2) + '\n', 'utf8');
    await this.putBufferVerified(
      manifestBody,
      manifestKey,
      'application/json',
      crypto.createHash('sha256').update(manifestBody).digest('hex'),
    );
    uploadedFiles.push(manifestKey);

    return {
      prefix,
      publicationId,
      manifestKey,
      uploadedFiles,
      files: remoteFiles,
      parts: remoteParts,
      publicBase,
    };
  }

  /**
   * The manifest must describe the PCM that is actually in the session. A
   * truncated or replaced source would otherwise republish an old generation
   * as if it were current.
   */
  private async verifySourcePcm(
    sessionDir: string,
    manifest: import('./wav-segments').Manifest,
  ): Promise<void> {
    const coverage = validateManifestCoverage(manifest);
    if (coverage) {
      throw new ManifestInvalidError(sessionDir, coverage);
    }

    const logical = manifest.audio.combinedPcm;

    if (
      !logical ||
      logical.includes('/') ||
      logical.includes('\\') ||
      logical === '.' ||
      logical === '..'
    ) {
      throw new ManifestInvalidError(sessionDir, 'combined PCM name is not a bare filename');
    }

    const pcmPath = path.join(sessionDir, logical);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(pcmPath);
    } catch {
      throw new ManifestInvalidError(sessionDir, 'combined PCM is missing');
    }

    if (!stat.isFile() || stat.size !== manifest.audio.sourceBytes) {
      throw new ManifestInvalidError(
        sessionDir,
        `combined PCM size (${stat.size}) does not match the manifest (${manifest.audio.sourceBytes})`,
      );
    }

    const hash = crypto.createHash('sha256');
    let remaining = manifest.audio.alignedBytes;
    const stream = fs.createReadStream(pcmPath);

    for await (const chunk of stream) {
      if (remaining <= 0) break;
      const buf = chunk as Buffer;
      const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
      hash.update(slice);
      remaining -= slice.length;
    }

    if (hash.digest('hex') !== manifest.audio.sourceSha256) {
      throw new ManifestInvalidError(
        sessionDir,
        'combined PCM hash does not match the manifest',
      );
    }
  }

  private async entriesFromManifest(
    sessionDir: string,
    manifest: import('./wav-segments').Manifest,
  ): Promise<SourceEntry[]> {
    const entries: SourceEntry[] = [];

    for (const part of manifest.audio.parts) {
      entries.push({
        logical: part.file,
        absolute: '',
        size: 0,
        contentType: 'audio/wav',
        expectedSha256: part.sha256,
        isAudioPart: true,
        index: entries.length,
        startMs: part.startMs,
        durationMs: part.durationMs,
      });
    }

    for (const logical of [
      'audio-parts.txt',
      'transcript.txt',
      'transcript.srt',
      'metadata.json',
      'summary.md',
      'delivery-status.json',
    ]) {
      const absolute = path.join(sessionDir, logical);
      if (!fs.existsSync(absolute)) continue;
      entries.push({
        logical,
        absolute,
        size: 0,
        contentType: this.getContentType(logical),
        isAudioPart: false,
      });
    }

    return entries;
  }

  /**
   * Legacy sessions (no v2 manifest) keep the old behaviour: upload the single
   * `recording.wav` and the known documents. Never segments/orphans.
   */
  private entriesLegacy(sessionDir: string): SourceEntry[] {
    const entries: SourceEntry[] = [];

    const recordingWav = path.join(sessionDir, LEGACY_WAV_NAME);
    if (fs.existsSync(recordingWav)) {
      entries.push({
        logical: LEGACY_WAV_NAME,
        absolute: recordingWav,
        size: 0,
        contentType: 'audio/wav',
        isAudioPart: false,
      });
    }

    for (const file of fs.readdirSync(sessionDir)) {
      if (file === LEGACY_WAV_NAME) continue;
      if (!/\.(txt|srt|json|md)$/.test(file)) continue;
      if (file === MANIFEST_NAME) continue;
      const absolute = path.join(sessionDir, file);
      const stat = fs.statSync(absolute);
      if (!stat.isFile()) continue;
      entries.push({
        logical: file,
        absolute,
        size: 0,
        contentType: this.getContentType(file),
        isAudioPart: false,
      });
    }

    return entries;
  }

  /**
   * Rejects absolute paths, drive letters, UNC, backslashes, '.'/'..' segments
   * and symlinks in any component. Returns the real file size.
   */
  private async resolveSafe(
    sessionDir: string,
    logical: string,
  ): Promise<{
    absolute: string;
    realPath: string;
    size: number;
    identity: FileIdentity;
  }> {
    if (!logical || typeof logical !== 'string') {
      throw new Error('Empty path in publication plan');
    }
    if (path.isAbsolute(logical) || logical.includes(':')) {
      throw new Error(`Absolute or drive-qualified path rejected: ${logical}`);
    }
    if (logical.includes('\\')) {
      throw new Error(`Backslash path rejected: ${logical}`);
    }

    const components = logical.split('/');
    if (components.some((component) => component === '' || component === '.' || component === '..')) {
      throw new Error(`Path traversal rejected: ${logical}`);
    }

    const root = await fs.promises.realpath(sessionDir);
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    let current = root;

    for (let i = 0; i < components.length; i += 1) {
      current = path.join(current, components[i]);
      // bigint stats give a stable inode identity on both platforms.
      const stat = await fs.promises.lstat(current, { bigint: true });
      if (stat.isSymbolicLink()) {
        // On Windows this also covers directory junctions, which Node reports
        // as symbolic links.
        throw new Error(`Symlink/reparse point rejected: ${logical}`);
      }
      if (i < components.length - 1 && !stat.isDirectory()) {
        throw new Error(`Not a directory in path: ${logical}`);
      }
    }

    const finalStat = await fs.promises.lstat(current, { bigint: true });
    if (!finalStat.isFile()) {
      throw new Error(`Not a regular file: ${logical}`);
    }

    const realParent = await fs.promises.realpath(path.dirname(current));
    if (realParent !== root && !realParent.startsWith(rootPrefix)) {
      throw new Error(`Resolved path escapes the session: ${logical}`);
    }

    const realPath = await fs.promises.realpath(current);
    const expectedReal = path.resolve(root, ...components);
    const caseInsensitive = process.platform === 'win32';
    const samePath = caseInsensitive
      ? realPath.toLowerCase() === expectedReal.toLowerCase()
      : realPath === expectedReal;
    if (!samePath) {
      throw new Error(`Resolved path does not match the validated path: ${logical}`);
    }

    if (process.platform === 'win32') {
      if (!realPath.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
        throw new Error(`Resolved path escapes the session: ${logical}`);
      }
    } else if (!realPath.startsWith(rootPrefix)) {
      throw new Error(`Resolved path escapes the session: ${logical}`);
    }

    return {
      absolute: current,
      realPath,
      size: Number(finalStat.size),
      identity: {
        dev: finalStat.dev,
        ino: finalStat.ino,
        size: finalStat.size,
        mtimeMs: Number(finalStat.mtimeMs),
      },
    };
  }

  private async putVerified(
    entry: SourceEntry,
    key: string,
    expectedSha256?: string,
  ): Promise<string> {
    return this.withRetries(async () => {
      const identity = entry.identity;
      const realPath = entry.realPath;
      if (!identity || !realPath) {
        throw new Error(`Unresolved file identity: ${entry.logical}`);
      }

      if (this.beforeOpen) {
        await this.beforeOpen(entry.logical);
      }

      const noFollow =
        process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
      // The descriptor is opened exactly once and every byte comes from it.
      const handle = await fs.promises.open(
        entry.absolute,
        fs.constants.O_RDONLY | noFollow,
      );

      try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile()) {
          throw new Error(`Not a regular file: ${entry.logical}`);
        }

        // Bind the opened descriptor to the identity captured during
        // validation. A swapped file or directory fails here, before any PUT.
        if (
          before.dev !== identity.dev ||
          before.ino !== identity.ino ||
          before.size !== identity.size ||
          Number(before.mtimeMs) !== identity.mtimeMs
        ) {
          throw new FileChangedDuringUploadError(
            entry.logical,
            'validated identity differs from the opened descriptor',
          );
        }

        // Linux: the kernel tells us which path the descriptor really opened.
        if (process.platform !== 'win32') {
          try {
            const fdPath = await fs.promises.readlink(`/proc/self/fd/${handle.fd}`);
            if (fdPath !== realPath) {
              throw new FileChangedDuringUploadError(
                entry.logical,
                'opened descriptor resolves to a different path',
              );
            }
          } catch (err) {
            if (err instanceof FileChangedDuringUploadError) throw err;
            // /proc is unavailable: the inode identity check above still holds.
          }
        }

        if (Number(before.size) !== entry.size) {
          throw new FileChangedDuringUploadError(entry.logical, 'size changed before upload');
        }

        const hash = crypto.createHash('sha256');
        let transmitted = 0;

        const hasher = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            hash.update(chunk);
            transmitted += chunk.length;
            callback(null, chunk);
          },
        });

        // Keep the descriptor open so it can be revalidated with fstat after
        // the read; the finally block closes it.
        const source = handle.createReadStream({ autoClose: false });
        const output = new PassThrough();
        const finished = pipeline(source, hasher, output);

        try {
          await Promise.all([
            this.client.send(
              new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: output,
                ContentType: entry.contentType,
                ContentLength: entry.size,
              }),
            ),
            finished,
          ]);
        } catch (err) {
          output.destroy(err as Error);
          await finished.catch(() => undefined);
          throw err;
        }

        const sha256 = hash.digest('hex');

        if (transmitted !== entry.size) {
          throw new FileChangedDuringUploadError(
            entry.logical,
            `transmitted ${transmitted} bytes, expected ${entry.size}`,
          );
        }

        // The descriptor is the only source of truth: revalidate it after the
        // read instead of trusting the path metadata from before the upload.
        const after = await handle.stat({ bigint: true });
        if (
          after.size !== before.size ||
          Number(after.mtimeMs) !== Number(before.mtimeMs) ||
          after.ino !== before.ino ||
          after.dev !== before.dev
        ) {
          throw new FileChangedDuringUploadError(
            entry.logical,
            'size/mtime/inode changed',
          );
        }

        if (expectedSha256 && sha256 !== expectedSha256) {
          // No DeleteObject: objects of a previous publication must never be
          // removed. This key is an unpublished orphan.
          console.error(
            `[Storage] Integrity mismatch for ${entry.logical}: expected ${expectedSha256}, ` +
            `got ${sha256}. Orphan key: ${key} (publication not published).`,
          );
          throw new StorageIntegrityError(key, expectedSha256, sha256);
        }

        return sha256;
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  }

  private async putBufferVerified(
    body: Buffer,
    key: string,
    contentType: string,
    expectedSha256: string,
  ): Promise<void> {
    const actual = crypto.createHash('sha256').update(body).digest('hex');
    if (actual !== expectedSha256) {
      throw new StorageIntegrityError(key, expectedSha256, actual);
    }

    await this.withRetries(async () => {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.length,
        }),
      );
    });
  }

  private async withRetries<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        if (err instanceof StorageIntegrityError) throw err;
        if (err instanceof FileChangedDuringUploadError) throw err;
        lastError = err;
        if (attempt === 3) break;
        console.warn(`[Storage] Upload attempt ${attempt}/3 failed; retrying:`, err);
        await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
      }
    }

    throw lastError;
  }

  private getContentType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    switch (ext) {
      case '.wav': return 'audio/wav';
      case '.txt': return 'text/plain';
      case '.srt': return 'text/plain';
      case '.json': return 'application/json';
      case '.md': return 'text/markdown';
      default: return 'application/octet-stream';
    }
  }
}


