import { WavPart } from './wav-segments';

export interface AssembledAudio {
  parts: WavPart[];
  warning: string;
  legacyRecordingPath?: string;
}

export type TranscriptionOutcome =
  | { ok: true; text: string; srt: string; segmentCount: number }
  | { ok: false; error: string };

export interface PostProcessStages {
  /** Must never throw: failures come back as a warning with no parts. */
  assembleAudio(): Promise<AssembledAudio>;
  transcribe(): Promise<TranscriptionOutcome>;
}

export interface PostProcessResult {
  audio: {
    available: boolean;
    parts: WavPart[];
    warning: string;
    legacyRecordingPath?: string;
  };
  transcription: TranscriptionOutcome;
}

/**
 * Ordering contract for post-processing:
 *   1. audio assembly runs and can only warn;
 *   2. transcription ALWAYS runs afterwards, from the per-speaker PCM.
 *
 * Keeping this explicit (instead of inlined in WorkerManager) is what makes
 * the independence testable.
 */
export async function runPostProcess(
  stages: PostProcessStages,
): Promise<PostProcessResult> {
  const assembled = await stages.assembleAudio();
  const transcription = await stages.transcribe();

  return {
    audio: {
      available: assembled.parts.length > 0 || Boolean(assembled.legacyRecordingPath),
      parts: assembled.parts,
      warning: assembled.warning,
      legacyRecordingPath: assembled.legacyRecordingPath,
    },
    transcription,
  };
}
