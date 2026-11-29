import fs from 'fs';
import os from 'os';
import path from 'path';
import { Config } from '../src/config';
import { cleanupOldRecordings } from '../src/services/recording-cleanup';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  console.log(`  ✅ ${message}`);
}

const originalDir = Config.RECORDINGS_DIR;
const originalRetention = Config.RECORDING_RETENTION_DAYS;
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openrecapper-cleanup-'));

function createOldProcessedSession(name: string): string {
  const timestamp = Date.now() - 40 * 24 * 60 * 60 * 1000;
  const sessionDir = path.join(temporaryRoot, `${name}_${timestamp}`);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'transcript.txt'), 'completed transcript');
  fs.writeFileSync(path.join(sessionDir, 'speaker.pcm'), Buffer.alloc(32));
  fs.writeFileSync(path.join(sessionDir, 'recording.wav'), Buffer.alloc(32));
  return sessionDir;
}

try {
  console.log('\n── Test: cleanup disabled by default/zero preserves old audio ──');
  const protectedSession = createOldProcessedSession('100_200');
  Config.RECORDINGS_DIR = temporaryRoot;
  Config.RECORDING_RETENTION_DAYS = 0;

  const disabledResult = cleanupOldRecordings();
  assert(disabledResult.cleaned === 0, 'disabled cleanup reports no cleaned sessions');
  assert(fs.existsSync(path.join(protectedSession, 'speaker.pcm')), 'zero retention keeps original PCM');
  assert(fs.existsSync(path.join(protectedSession, 'recording.wav')), 'zero retention keeps WAV');

  console.log('\n── Test: positive retention keeps previous cleanup behavior ──');
  const eligibleSession = createOldProcessedSession('300_400');
  Config.RECORDING_RETENTION_DAYS = 30;

  const enabledResult = cleanupOldRecordings();
  assert(enabledResult.cleaned === 2, 'positive retention cleans both old processed sessions');
  assert(!fs.existsSync(path.join(eligibleSession, 'speaker.pcm')), 'positive retention removes PCM from eligible sessions');
  assert(fs.existsSync(path.join(eligibleSession, 'transcript.txt')), 'transcript remains preserved');

  console.log('\nAll recording-cleanup tests passed.');
} finally {
  Config.RECORDINGS_DIR = originalDir;
  Config.RECORDING_RETENTION_DAYS = originalRetention;
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
