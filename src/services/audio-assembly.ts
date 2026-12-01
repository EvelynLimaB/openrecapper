import * as fs from 'fs';
import * as path from 'path';
import {
  AmbiguousSessionError,
  LEGACY_WAV_NAME,
  MANIFEST_NAME,
  ManifestInvalidError,
  WavPart,
  classifySession,
  writeWavSegments,
} from './wav-segments';

/** 30 minutes: far below the 4 GiB RIFF ceiling and resumable part-by-part. */
export const WAV_SEGMENT_SECONDS = 30 * 60;

export type MixdownFn = (
  files: string[],
  userStartTimes: Map<string, number>,
  sessionStartedAt: number,
  outputPath: string,
) => Promise<void>;

export interface AssembleAudioOptions {
  files: string[];
  userStartTimes: Map<string, number>;
  sessionStartedAt: number;
  sessionDir: string;
  mixdown: MixdownFn;
  segmentSeconds?: number;
}

export interface AssembleAudioResult {
  parts: WavPart[];
  /** Non-empty when assembly was skipped or failed; never a reason to stop transcription. */
  warning: string;
  manifestPath: string;
  generation: string;
  /** Present when the session predates the v2 manifest (single recording.wav). */
  legacyRecordingPath?: string;
  /** Present when the session manifest is corrupt/ambiguous; no write happened. */
  manifestError?: string;
}

/**
 * Mixdown + WAV segmentation, isolated from transcription.
 *
 * - legacy session: returns the existing recording.wav, writes nothing;
 * - invalid/ambiguous manifest: returns an error and writes nothing;
 * - mixdown/segmentation failure: warning, no parts, no throw;
 * - audio-parts.txt failure: warning, parts preserved.
 */
export async function assembleAudio(
  options: AssembleAudioOptions,
): Promise<AssembleAudioResult> {
  const combinedPcmPath = path.join(options.sessionDir, 'combined.pcm');
  const manifestPath = path.join(options.sessionDir, MANIFEST_NAME);

  const classification = await classifySession(options.sessionDir);

  if (classification.status === 'legacy') {
    console.log(
      `[AudioAssembly] Legacy session detected; keeping ${LEGACY_WAV_NAME} (${options.sessionDir})`,
    );
    return {
      parts: [],
      warning: '',
      manifestPath,
      generation: '',
      legacyRecordingPath: classification.recordingWav,
    };
  }

  if (classification.status === 'invalid') {
    console.error(
      `[AudioAssembly] Invalid manifest; refusing to write (${options.sessionDir}): ${classification.reason}`,
    );
    return {
      parts: [],
      warning:
        `⚠️ Session manifest is invalid (${classification.reason}). No new audio was written; ` +
        'resolve the manifest manually before reprocessing.',
      manifestPath,
      generation: '',
      manifestError: classification.reason,
    };
  }

  if (classification.status === 'ambiguous') {
    console.error(
      `[AudioAssembly] Ambiguous session (manifest + ${LEGACY_WAV_NAME}); refusing to write (${options.sessionDir})`,
    );
    return {
      parts: [],
      warning:
        `⚠️ Session contains both a v2 manifest and ${LEGACY_WAV_NAME}. No new audio was written; ` +
        'resolve the conflict manually.',
      manifestPath,
      generation: '',
      manifestError: 'ambiguous',
    };
  }

  try {
    await options.mixdown(
      options.files,
      options.userStartTimes,
      options.sessionStartedAt,
      combinedPcmPath,
    );

    const result = await writeWavSegments(combinedPcmPath, options.sessionDir, {
      segmentSeconds: options.segmentSeconds ?? WAV_SEGMENT_SECONDS,
    });

    let warning = '';

    // Secondary artifact: a failure here must not discard the parts.
    try {
      fs.writeFileSync(
        path.join(options.sessionDir, 'audio-parts.txt'),
        [
          `Audio generation: ${result.generation}`,
          `Parts: ${result.parts.length}, WAV s16le 48k stereo, ${options.segmentSeconds ?? WAV_SEGMENT_SECONDS}s each`,
          `Source PCM: ${result.sourceBytes} bytes; aligned: ${result.alignedBytes}; discarded: ${result.discardedBytes}`,
          `Source SHA-256 (aligned prefix): ${result.sourceSha256}`,
          '',
          ...result.parts.map(
            (part) =>
              `${part.file}\t${part.durationMs}ms\t${part.bytes}B\tsha256:${part.sha256}`,
          ),
        ].join('\n') + '\n',
        'utf8',
      );
    } catch (err) {
      warning =
        `⚠️ audio-parts.txt could not be written ` +
        `(${err instanceof Error ? err.message : String(err)}); ` +
        'the WAV parts themselves are intact and listed in session.manifest.json.';
      console.error('[AudioAssembly] audio-parts.txt failed:', err);
    }

    return { parts: result.parts, warning, manifestPath, generation: result.generation };
  } catch (err) {
    if (err instanceof ManifestInvalidError) {
      return {
        parts: [],
        warning: `⚠️ Session manifest is invalid (${err.reason}). No new audio was written.`,
        manifestPath,
        generation: '',
        manifestError: err.reason,
      };
    }
    if (err instanceof AmbiguousSessionError) {
      return {
        parts: [],
        warning:
          `⚠️ Session contains both a v2 manifest and ${LEGACY_WAV_NAME}. No new audio was written.`,
        manifestPath,
        generation: '',
        manifestError: 'ambiguous',
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[AudioAssembly] Mixdown/segmentation failed for ${options.sessionDir}:`,
      err,
    );
    return {
      parts: [],
      warning:
        `⚠️ Audio assembly failed (${message}). Per-speaker PCM tracks are preserved and ` +
        'transcription continues; the mixdown can be regenerated later.',
      manifestPath,
      generation: '',
    };
  }
}
