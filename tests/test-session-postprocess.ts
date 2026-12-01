import { runPostProcess } from '../src/services/session-postprocess';
import { WavPart } from '../src/services/wav-segments';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function part(): WavPart {
  return {
    index: 0,
    file: 'segments/gen-x/recording-001.wav',
    path: '/tmp/recording-001.wav',
    startMs: 0,
    durationMs: 1000,
    bytes: 100,
    sha256: 'a'.repeat(64),
  };
}

async function main(): Promise<void> {
  // 1. Audio failed, transcription must still run and be preserved.
  let transcribeCalls = 0;
  const audioFailed = await runPostProcess({
    assembleAudio: async () => ({ parts: [], warning: 'mixdown exploded' }),
    transcribe: async () => {
      transcribeCalls += 1;
      return { ok: true, text: 'hello', srt: 'srt', segmentCount: 3 };
    },
  });

  assert(transcribeCalls === 1, 'transcription must run even when audio failed');
  assert(audioFailed.audio.available === false, 'audio must be marked unavailable');
  assert(audioFailed.audio.warning === 'mixdown exploded', 'warning lost');
  assert(audioFailed.transcription.ok === true, 'transcription result lost');
  assert(audioFailed.transcription.ok && audioFailed.transcription.text === 'hello', 'text lost');

  // 2. Audio succeeded but transcription failed: audio state is still correct.
  const transcriptionFailed = await runPostProcess({
    assembleAudio: async () => ({ parts: [part()], warning: '' }),
    transcribe: async () => ({ ok: false, error: 'deepgram down' }),
  });
  assert(transcriptionFailed.audio.available === true, 'audio availability must not depend on transcription');
  assert(transcriptionFailed.audio.parts.length === 1, 'parts lost');
  assert(transcriptionFailed.transcription.ok === false, 'failure must be preserved');
  assert(!transcriptionFailed.transcription.ok && transcriptionFailed.transcription.error === 'deepgram down', 'error lost');

  // 3. Legacy audio counts as available.
  const legacy = await runPostProcess({
    assembleAudio: async () => ({ parts: [], warning: '', legacyRecordingPath: '/tmp/recording.wav' }),
    transcribe: async () => ({ ok: true, text: '', srt: '', segmentCount: 0 }),
  });
  assert(legacy.audio.available === true, 'legacy recording must count as available');
  assert(legacy.audio.legacyRecordingPath === '/tmp/recording.wav', 'legacy path lost');

  // 4. Order: assembly completes before transcription starts.
  const order: string[] = [];
  await runPostProcess({
    assembleAudio: async () => {
      order.push('assemble-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('assemble-end');
      return { parts: [], warning: '' };
    },
    transcribe: async () => {
      order.push('transcribe');
      return { ok: true, text: '', srt: '', segmentCount: 0 };
    },
  });
  assert(order.join(',') === 'assemble-start,assemble-end,transcribe', `order: ${order.join(',')}`);

  console.log('✅ session post-process: transcription independent of audio assembly');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
