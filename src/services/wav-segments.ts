import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createReadStream, createWriteStream } from 'fs';
import { Writable } from 'stream';
import { SessionLock, withSessionLock } from './session-lock';

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
export const BITS_PER_SAMPLE = 16;
export const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;
export const FRAME_BYTES = CHANNELS * BYTES_PER_SAMPLE; // 4
export const BYTES_PER_SECOND = SAMPLE_RATE * FRAME_BYTES; // 192000
export const BYTES_PER_MS = BYTES_PER_SECOND / 1000; // 192
export const WAV_HEADER_BYTES = 44;
export const MAX_RIFF_DATA_BYTES = 0xffffffff - 36; // 4 294 967 259

/** 30 minutes at 192 KB/s ≈ 329.6 MiB — 12x below the uint32 ceiling. */
export const DEFAULT_SEGMENT_SECONDS = 30 * 60;
export const MANIFEST_NAME = 'session.manifest.json';
export const LEGACY_WAV_NAME = 'recording.wav';

const GENERATION_PATTERN = /^gen-[a-z0-9]+-[a-z0-9]+$/;
const STAGING_PATTERN = /^\.staging-/;

export class ManifestInvalidError extends Error {
  constructor(
    readonly sessionDir: string,
    readonly reason: string,
  ) {
    super(`Invalid session manifest in ${sessionDir}: ${reason}`);
    this.name = 'ManifestInvalidError';
  }
}

export class AmbiguousSessionError extends Error {
  constructor(readonly sessionDir: string) {
    super(
      `Session ${sessionDir} contains both a v2 manifest and ${LEGACY_WAV_NAME}. ` +
      'Refusing to read or write; resolve manually (no automatic deletion).',
    );
    this.name = 'AmbiguousSessionError';
  }
}

export class SessionContentMismatchError extends Error {
  constructor(
    readonly sessionDir: string,
    readonly reason: string,
  ) {
    super(`Session content does not match its manifest in ${sessionDir}: ${reason}`);
    this.name = 'SessionContentMismatchError';
  }
}

export class LegacySessionError extends Error {
  constructor(
    readonly sessionDir: string,
    readonly recordingWav: string,
  ) {
    super(`Session ${sessionDir} is legacy (${LEGACY_WAV_NAME}); no segments are generated`);
    this.name = 'LegacySessionError';
  }
}

export interface SegmentPlanEntry {
  index: number;
  offsetBytes: number;
  dataSize: number;
  startMs: number;
  durationMs: number;
}

export interface SegmentPlan {
  alignedBytes: number;
  discardedBytes: number;
  segmentBytes: number;
  entries: SegmentPlanEntry[];
}

export interface WavPart {
  index: number;
  /** Path relative to the session directory, POSIX separators. */
  file: string;
  /** Absolute path on disk. */
  path: string;
  startMs: number;
  durationMs: number;
  bytes: number;
  /** SHA-256 of the complete WAV file (header + PCM). */
  sha256: string;
}

export interface WavSegmentResult {
  parts: WavPart[];
  sourceBytes: number;
  alignedBytes: number;
  discardedBytes: number;
  sourceSha256: string;
  generation: string;
  reused: boolean;
}

interface ManifestPart {
  file: string;
  startMs: number;
  durationMs: number;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  schemaVersion: 2;
  audio: {
    format: 'pcm_s16le_48k_stereo';
    combinedPcm: string;
    sourceBytes: number;
    alignedBytes: number;
    discardedBytes: number;
    segmentSeconds: number;
    sourceSha256: string;
    generation: string;
    parts: ManifestPart[];
  };
}

export type SessionClassification =
  | { status: 'absent' }
  | { status: 'valid'; manifest: Manifest }
  | { status: 'invalid'; reason: string }
  | { status: 'legacy'; recordingWav: string }
  | { status: 'ambiguous'; manifest: Manifest; recordingWav: string };

export interface WriteWavOptions {
  segmentSeconds?: number;
  /**
   * Fault-injection hook used only by tests. Runs after the parts are written
   * and before the generation is published. Never set by production code and
   * never exposed through Config, environment variables, Discord or the API.
   */
  onBeforePublish?: () => Promise<void> | void;
  /** Test seam: inject a failing part stream. Never set in production. */
  createPartStream?: (filePath: string) => Writable;
}

/**
 * Plan segments from the real PCM format: 48 kHz, stereo, 16-bit.
 * One second is 1000 ms; do not multiply seconds directly by BYTES_PER_MS.
 */
export function planSegments(
  sourceBytes: number,
  segmentSeconds: number = DEFAULT_SEGMENT_SECONDS,
): SegmentPlan {
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) {
    throw new Error(`Invalid segment duration: ${segmentSeconds}`);
  }

  const segmentDurationMs = Math.round(segmentSeconds * 1000);
  const rawSegmentBytes = segmentDurationMs * BYTES_PER_MS;
  const segmentBytes = Math.floor(rawSegmentBytes / FRAME_BYTES) * FRAME_BYTES;

  if (segmentBytes <= 0 || segmentBytes > MAX_RIFF_DATA_BYTES) {
    throw new Error(`Segment size out of RIFF range: ${segmentBytes}`);
  }

  const alignedBytes = Math.floor(sourceBytes / FRAME_BYTES) * FRAME_BYTES;
  const entries: SegmentPlanEntry[] = [];

  let offset = 0;
  let index = 0;
  while (offset < alignedBytes) {
    const dataSize = Math.min(segmentBytes, alignedBytes - offset);
    entries.push({
      index,
      offsetBytes: offset,
      dataSize,
      startMs: Math.round(offset / BYTES_PER_MS),
      durationMs: Math.round(dataSize / BYTES_PER_MS),
    });
    offset += dataSize;
    index += 1;
  }

  return {
    alignedBytes,
    discardedBytes: sourceBytes - alignedBytes,
    segmentBytes,
    entries,
  };
}

export function wavHeader(dataSize: number): Buffer {
  if (dataSize > MAX_RIFF_DATA_BYTES) {
    throw new Error(`WAV data exceeds 32-bit RIFF limit: ${dataSize}`);
  }

  const byteRate = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE;
  const blockAlign = CHANNELS * BYTES_PER_SAMPLE;
  const header = Buffer.alloc(WAV_HEADER_BYTES);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return header;
}

export function partFileName(index: number): string {
  return `recording-${String(index + 1).padStart(3, '0')}.wav`;
}

async function sha256Range(filePath: string, limitBytes?: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  const stream = createReadStream(filePath);
  let remaining = limitBytes ?? Number.POSITIVE_INFINITY;

  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    if (remaining <= 0) break;
    const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
    hash.update(slice);
    remaining -= slice.length;
  }

  return hash.digest('hex');
}

/**
 * Serializes writes to one part stream and keeps a single permanent error
 * listener for the stream lifetime.
 *
 * The write callback is the completion signal: it fires after the chunk was
 * flushed (which also covers backpressure). We deliberately do NOT resolve on
 * `drain`, because a later callback error would then be lost. A permanent
 * listener also prevents an async 'error' between two writes from becoming an
 * unhandled event.
 */
export class WavStreamWriter {
  private error: Error | null = null;
  private closed = false;
  private pendingReject: ((error: Error) => void) | null = null;

  constructor(private readonly stream: Writable) {
    stream.on('error', (err: Error) => {
      if (!this.error) this.error = err;
      const reject = this.pendingReject;
      this.pendingReject = null;
      reject?.(err);
    });

    stream.on('close', () => {
      this.closed = true;
      if (!this.error) {
        const reject = this.pendingReject;
        this.pendingReject = null;
        reject?.(new Error('Stream closed before the operation completed'));
      }
    });
  }

  write(chunk: Buffer): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.closed) return Promise.reject(new Error('Stream is already closed'));

    return new Promise<void>((resolve, reject) => {
      this.pendingReject = reject;
      this.stream.write(chunk, (err) => {
        this.pendingReject = null;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  finish(): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.closed) return Promise.reject(new Error('Stream is already closed'));

    return new Promise<void>((resolve, reject) => {
      this.pendingReject = reject;
      this.stream.once('finish', () => {
        this.pendingReject = null;
        resolve();
      });
      this.stream.end();
    });
  }
}

async function validateWavFile(filePath: string, expectedDataBytes: number): Promise<void> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const header = Buffer.alloc(WAV_HEADER_BYTES);
    const { bytesRead } = await handle.read(header, 0, WAV_HEADER_BYTES, 0);
    if (bytesRead !== WAV_HEADER_BYTES) throw new Error(`Short WAV header: ${filePath}`);
    if (header.toString('ascii', 0, 4) !== 'RIFF') throw new Error(`Bad RIFF tag: ${filePath}`);
    if (header.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`Bad WAVE tag: ${filePath}`);
    if (header.toString('ascii', 36, 40) !== 'data') throw new Error(`Bad data chunk: ${filePath}`);
    if (header.readUInt32LE(40) !== expectedDataBytes) {
      throw new Error(`WAV data size mismatch: ${filePath}`);
    }
    if (header.readUInt32LE(4) !== expectedDataBytes + 36) {
      throw new Error(`RIFF size mismatch: ${filePath}`);
    }
  } finally {
    await handle.close();
  }
}

function isInsideSession(sessionDir: string, relative: string): boolean {
  if (!relative || path.isAbsolute(relative)) return false;
  if (relative.includes('\\')) return false; // manifest paths are POSIX
  const root = path.resolve(sessionDir);
  const absolute = path.resolve(root, relative);
  return absolute === root || absolute.startsWith(root + path.sep);
}

function isManifestShape(value: unknown): value is Manifest {
  if (!value || typeof value !== 'object') return false;
  const manifest = value as Partial<Manifest>;
  if (manifest.schemaVersion !== 2) return false;
  const audio = manifest.audio as Partial<Manifest['audio']> | undefined;
  if (!audio || typeof audio !== 'object') return false;

  if (audio.format !== 'pcm_s16le_48k_stereo') return false;
  if (typeof audio.sourceBytes !== 'number' || !Number.isFinite(audio.sourceBytes)) return false;
  if (typeof audio.alignedBytes !== 'number' || !Number.isFinite(audio.alignedBytes)) return false;
  if (typeof audio.discardedBytes !== 'number' || !Number.isFinite(audio.discardedBytes)) return false;
  if (typeof audio.segmentSeconds !== 'number' || !Number.isFinite(audio.segmentSeconds)) return false;
  if (typeof audio.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(audio.sourceSha256)) return false;
  if (typeof audio.generation !== 'string' || !GENERATION_PATTERN.test(audio.generation)) return false;
  if (!Array.isArray(audio.parts) || audio.parts.length === 0) return false;

  return audio.parts.every((part) => {
    if (!part || typeof part !== 'object') return false;
    const entry = part as Partial<ManifestPart>;
    return (
      typeof entry.file === 'string' &&
      entry.file.startsWith(`segments/${audio.generation}/`) &&
      typeof entry.startMs === 'number' &&
      typeof entry.durationMs === 'number' &&
      typeof entry.bytes === 'number' &&
      typeof entry.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(entry.sha256)
    );
  });
}

/**
 * Structural coverage check for a manifest. Returns a reason string when the
 * manifest cannot describe the complete aligned PCM, or null when it is sound.
 *
 * This is intentionally independent of the filesystem: it validates the
 * arithmetic, ordering and generation binding. File size/hash checks happen in
 * manifestPartsAreValid/upload.
 */
export function validateManifestCoverage(manifest: Manifest): string | null {
  const audio = manifest.audio;

  const isSafeInteger = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

  if (!isSafeInteger(audio.sourceBytes)) return 'sourceBytes is not a safe integer';
  if (!isSafeInteger(audio.alignedBytes)) return 'alignedBytes is not a safe integer';
  if (!isSafeInteger(audio.discardedBytes)) return 'discardedBytes is not a safe integer';
  if (typeof audio.segmentSeconds !== 'number' || !Number.isFinite(audio.segmentSeconds) || audio.segmentSeconds <= 0) {
    return 'segmentSeconds is invalid';
  }

  if (audio.alignedBytes <= 0) return 'alignedBytes must be positive';
  if (audio.alignedBytes % FRAME_BYTES !== 0) return 'alignedBytes is not frame aligned';
  if (audio.sourceBytes !== audio.alignedBytes + audio.discardedBytes) {
    return 'sourceBytes != alignedBytes + discardedBytes';
  }
  if (audio.discardedBytes >= FRAME_BYTES) return 'discardedBytes exceeds the frame remainder';

  if (!GENERATION_PATTERN.test(audio.generation)) return 'generation is invalid';
  if (!Array.isArray(audio.parts) || audio.parts.length === 0) return 'parts is empty';
  if (!/^[0-9a-f]{64}$/.test(audio.sourceSha256)) return 'sourceSha256 is invalid';

  let bytesSoFar = 0;

  for (let index = 0; index < audio.parts.length; index += 1) {
    const part = audio.parts[index];

    if (!isSafeInteger(part.bytes) || part.bytes <= 0) return `part ${index} has invalid bytes`;
    if (part.bytes > MAX_RIFF_DATA_BYTES) return `part ${index} exceeds the RIFF limit`;
    if (typeof part.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(part.sha256)) {
      return `part ${index} has an invalid sha256`;
    }

    const expectedFile = `segments/${audio.generation}/${partFileName(index)}`;
    if (part.file !== expectedFile) return `part ${index} file does not match the generation/order`;

    const expectedStartMs = Math.round(bytesSoFar / BYTES_PER_MS);
    if (part.startMs !== expectedStartMs) return `part ${index} startMs is not continuous`;
    if (part.durationMs !== Math.round(part.bytes / BYTES_PER_MS)) {
      return `part ${index} durationMs does not match its bytes`;
    }

    bytesSoFar += part.bytes;
  }

  if (bytesSoFar !== audio.alignedBytes) {
    return `parts cover ${bytesSoFar} bytes, expected ${audio.alignedBytes}`;
  }

  return null;
}

/**
 * Classifies a session without writing anything:
 * absent | valid | invalid | legacy | ambiguous.
 *
 * Absent and invalid are deliberately distinct: corruption must never be
 * treated as "no manifest" and fall through to the legacy path.
 */
export async function classifySession(sessionDir: string): Promise<SessionClassification> {
  const manifestPath = path.join(sessionDir, MANIFEST_NAME);
  const recordingWav = path.join(sessionDir, LEGACY_WAV_NAME);

  let raw: string;
  try {
    raw = await fs.promises.readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { status: 'invalid', reason: `cannot read manifest: ${(err as Error).message}` };
    }
    if (fs.existsSync(recordingWav)) {
      return { status: 'legacy', recordingWav };
    }
    return { status: 'absent' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { status: 'invalid', reason: `manifest is not valid JSON: ${(err as Error).message}` };
  }

  if (!isManifestShape(parsed)) {
    return { status: 'invalid', reason: 'manifest does not match schema v2' };
  }

  for (const part of parsed.audio.parts) {
    if (!isInsideSession(sessionDir, part.file)) {
      return { status: 'invalid', reason: `part path escapes the session: ${part.file}` };
    }
  }

  const coverage = validateManifestCoverage(parsed);
  if (coverage) {
    return { status: 'invalid', reason: coverage };
  }

  if (fs.existsSync(recordingWav)) {
    return { status: 'ambiguous', manifest: parsed, recordingWav };
  }

  return { status: 'valid', manifest: parsed };
}

async function writeManifestAtomic(sessionDir: string, manifest: Manifest): Promise<void> {
  const target = path.join(sessionDir, MANIFEST_NAME);
  const tmp = `${target}.tmp.${process.pid}`;
  await fs.promises.writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fs.promises.rename(tmp, target);
}

async function manifestPartsAreValid(
  sessionDir: string,
  manifest: Manifest,
  sourceBytes: number,
  segmentSeconds: number,
  sourceSha256: string,
): Promise<boolean> {
  if (validateManifestCoverage(manifest) !== null) return false;

  const audio = manifest.audio;
  if (audio.sourceBytes !== sourceBytes) return false;
  if (audio.segmentSeconds !== segmentSeconds) return false;
  if (audio.sourceSha256 !== sourceSha256) return false;
  if (!GENERATION_PATTERN.test(audio.generation)) return false;

  for (const part of audio.parts) {
    if (!isInsideSession(sessionDir, part.file)) return false;
    const absolute = path.resolve(sessionDir, part.file);
    try {
      const stat = await fs.promises.stat(absolute);
      if (stat.size !== part.bytes + WAV_HEADER_BYTES) return false;
      if ((await sha256Range(absolute)) !== part.sha256) return false;
    } catch {
      return false;
    }
  }

  return true;
}

async function removeStaleStaging(sessionDir: string): Promise<void> {
  const segmentsDir = path.join(sessionDir, 'segments');
  const entries = await fs.promises.readdir(segmentsDir).catch(() => [] as string[]);
  for (const entry of entries) {
    if (STAGING_PATTERN.test(entry)) {
      await fs.promises.rm(path.join(segmentsDir, entry), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const rootEntries = await fs.promises.readdir(sessionDir).catch(() => [] as string[]);
  for (const entry of rootEntries) {
    if (entry.startsWith(`${MANIFEST_NAME}.tmp.`)) {
      await fs.promises.unlink(path.join(sessionDir, entry)).catch(() => undefined);
    }
  }
}

async function removeUnreferencedGenerations(sessionDir: string, keep: string): Promise<void> {
  const segmentsDir = path.join(sessionDir, 'segments');
  const entries = await fs.promises.readdir(segmentsDir).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry === keep) continue;
    if (STAGING_PATTERN.test(entry)) continue;
    if (!GENERATION_PATTERN.test(entry)) continue;
    await fs.promises.rm(path.join(segmentsDir, entry), { recursive: true, force: true }).catch((err) => {
      console.warn(`[WavSegments] Could not remove unreferenced generation ${entry}:`, err);
    });
  }
}

/**
 * Split a combined PCM file into WAV parts of at most `segmentSeconds`.
 *
 * Transactional publication:
 *   1. parts are written inside `segments/.staging-<id>/`;
 *   2. each file is closed, header-validated and hashed (complete WAV);
 *   3. the staging directory is renamed to `segments/gen-<id>/`;
 *   4. the root manifest is replaced atomically;
 *   5. only then are unreferenced generations removed.
 *
 * Refuses legacy sessions, invalid manifests and ambiguous sessions before
 * writing anything.
 */
export async function writeWavSegments(
  pcmPath: string,
  sessionDir: string,
  options: WriteWavOptions = {},
): Promise<WavSegmentResult> {
  return withSessionLock(sessionDir, 'wav-segments', (lock) =>
    writeWavSegmentsLocked(pcmPath, sessionDir, options, lock),
  );
}

async function writeWavSegmentsLocked(
  pcmPath: string,
  sessionDir: string,
  options: WriteWavOptions,
  lock: SessionLock,
): Promise<WavSegmentResult> {
  const heartbeatTimer = setInterval(() => {
    void lock.heartbeat().catch((err) => {
      console.warn(`[SessionLock] Heartbeat failed for ${lock.lockDir}:`, err);
    });
  }, 30_000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  try {
    const classification = await classifySession(sessionDir);
    if (classification.status === 'invalid') {
      throw new ManifestInvalidError(sessionDir, classification.reason);
    }
    if (classification.status === 'ambiguous') {
      throw new AmbiguousSessionError(sessionDir);
    }
    if (classification.status === 'legacy') {
      throw new LegacySessionError(sessionDir, classification.recordingWav);
    }

    const segmentSeconds = options.segmentSeconds ?? DEFAULT_SEGMENT_SECONDS;
    const statBefore = await fs.promises.stat(pcmPath);
    const sourceBytes = statBefore.size;
    const plan = planSegments(sourceBytes, segmentSeconds);

    await removeStaleStaging(sessionDir);

    const sourceSha256 = await sha256Range(pcmPath, plan.alignedBytes);

    // A zero-byte (or sub-frame) source has no segments. Publishing a v2
    // manifest with zero parts would be invalid, so nothing is published and
    // the empty-session marker (U2-C) handles the lifecycle instead.
    if (plan.entries.length === 0) {
      // A valid manifest plus an empty source means the PCM was emptied or
      // replaced after the generation. Publishing nothing would silently keep
      // the old generation as if it were current, so this fails closed.
      if (classification.status === 'valid') {
        throw new SessionContentMismatchError(
          sessionDir,
          `source has no aligned audio but the manifest references ` +
          `generation ${classification.manifest.audio.generation}`,
        );
      }

      console.warn(
        `[WavSegments] Source has no aligned audio (${sourceBytes} bytes); ` +
        `no manifest or generation was written (${sessionDir})`,
      );
      return {
        parts: [],
        sourceBytes,
        alignedBytes: 0,
        discardedBytes: sourceBytes,
        sourceSha256,
        generation: '',
        reused: false,
      };
    }

    if (
      classification.status === 'valid' &&
      (await manifestPartsAreValid(
        sessionDir,
        classification.manifest,
        sourceBytes,
        segmentSeconds,
        sourceSha256,
      ))
    ) {
      const manifest = classification.manifest;
      return {
        parts: manifest.audio.parts.map((part, index) => ({
          index,
          ...part,
          path: path.resolve(sessionDir, part.file),
        })),
        sourceBytes,
        alignedBytes: manifest.audio.alignedBytes,
        discardedBytes: manifest.audio.discardedBytes,
        sourceSha256,
        generation: manifest.audio.generation,
        reused: true,
      };
    }

    const generation = `gen-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const segmentsDir = path.join(sessionDir, 'segments');
    const stagingDir = path.join(segmentsDir, `.staging-${generation}`);
    const finalDir = path.join(segmentsDir, generation);

    await fs.promises.mkdir(stagingDir, { recursive: true });

    const hashWhileReading = crypto.createHash('sha256');
    const parts: WavPart[] = [];

    try {
      for (const entry of plan.entries) {
        const fileName = partFileName(entry.index);
        const absolute = path.join(stagingDir, fileName);

        const createPartStream =
          options.createPartStream ?? ((filePath: string) => createWriteStream(filePath));
        const output = createPartStream(absolute);
        const writer = new WavStreamWriter(output);

        let input: fs.ReadStream | null = null;
        try {
          await writer.write(wavHeader(entry.dataSize));

          input = createReadStream(pcmPath, {
            start: entry.offsetBytes,
            end: entry.offsetBytes + entry.dataSize - 1,
            highWaterMark: 1024 * 1024,
          });

          for await (const chunk of input) {
            const buf = chunk as Buffer;
            hashWhileReading.update(buf);
            await writer.write(buf);
          }

          await writer.finish();
        } finally {
          if (input) input.destroy();
          output.destroy();
        }

        await validateWavFile(absolute, entry.dataSize);
        const sha256 = await sha256Range(absolute);

        parts.push({
          index: entry.index,
          file: `segments/${generation}/${fileName}`,
          path: absolute,
          startMs: entry.startMs,
          durationMs: entry.durationMs,
          bytes: entry.dataSize,
          sha256,
        });
      }

      if (parts.length !== plan.entries.length) {
        throw new Error(`Segment count mismatch: ${parts.length} != ${plan.entries.length}`);
      }

      if (options.onBeforePublish) {
        await options.onBeforePublish();
      }

      const readDigest = hashWhileReading.digest('hex');
      if (readDigest !== sourceSha256) {
        throw new Error('Source PCM changed while it was being segmented (hash mismatch)');
      }

      const statAfter = await fs.promises.stat(pcmPath);
      if (statAfter.size !== statBefore.size || statAfter.mtimeMs !== statBefore.mtimeMs) {
        throw new Error('Source PCM changed while it was being segmented (stat mismatch)');
      }

      await fs.promises.rename(stagingDir, finalDir);

      await writeManifestAtomic(sessionDir, {
        schemaVersion: 2,
        audio: {
          format: 'pcm_s16le_48k_stereo',
          combinedPcm: path.basename(pcmPath),
          sourceBytes,
          alignedBytes: plan.alignedBytes,
          discardedBytes: plan.discardedBytes,
          segmentSeconds,
          sourceSha256,
          generation,
          parts: parts.map(({ file, startMs, durationMs, bytes, sha256 }) => ({
            file,
            startMs,
            durationMs,
            bytes,
            sha256,
          })),
        },
      });
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }

    // Only after the new manifest is durable may unreferenced generations go.
    await removeUnreferencedGenerations(sessionDir, generation);

    if (plan.discardedBytes > 0) {
      console.warn(
        `[WavSegments] Discarded ${plan.discardedBytes} trailing byte(s) to stay frame-aligned ` +
        `(${path.basename(pcmPath)})`,
      );
    }

    return {
      parts,
      sourceBytes,
      alignedBytes: plan.alignedBytes,
      discardedBytes: plan.discardedBytes,
      sourceSha256,
      generation,
      reused: false,
    };
  } finally {
    clearInterval(heartbeatTimer);
  }
}
