process.env.CHARACTER_DM_USER_IDS = 'dm-test';
process.env.CHARACTER_DEFINITIONS =
  'Kasane:E74C3C,Shiki:F1C40F,Conrad:000000,Guava:E67E22,Arsene:3498DB,Mello:795548,NPC:2ECC71';

import fs from 'fs';
import os from 'os';
import path from 'path';

const {
  TranscriptionService,
  resolveCharacterLabel,
  resolveSegmentSpeaker,
} = require('../src/services/transcription-service');

const { CharacterModeService } = require('../src/services/character-mode-service');

const BYTES_PER_SECOND = 48000 * 2 * 2;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  console.log(`  ✅ ${message}`);
}

/**
 * 1) DM at t=0 -> NPC at t=10s -> Kasane at t=20s labels each utterance with
 *    the mode active at that instant.
 */
function testTimelineProgression(): void {
  console.log('Timeline progression:');
  const sessionStartedAt = 1_700_000_000_000;
  const timeline = [
    { at: sessionStartedAt, label: 'DM / Narrador' },
    { at: sessionStartedAt + 10_000, label: 'NPC' },
    { at: sessionStartedAt + 20_000, label: 'Kasane' },
  ];

  const labelAt = (seconds: number): string =>
    resolveCharacterLabel(
      timeline,
      'Fallback',
      sessionStartedAt + seconds * 1000,
    );

  assert(labelAt(5) === 'DM / Narrador', 'Speaking at 5s is labelled DM');
  assert(labelAt(15) === 'NPC', 'Speaking at 15s is labelled NPC');
  assert(labelAt(25) === 'Kasane', 'Speaking at 25s is labelled Kasane');

  // Unsorted input must resolve identically: the resolver picks by timestamp,
  // not by array position.
  const shuffled = [timeline[2], timeline[0], timeline[1]];
  assert(
    resolveCharacterLabel(shuffled, 'Fallback', sessionStartedAt + 15_000) === 'NPC',
    'Unsorted timeline resolves by timestamp',
  );
}

/**
 * 2) A switch exactly at the utterance start applies the NEW label.
 */
function testBoundarySwitch(): void {
  console.log('\nBoundary switch:');
  const sessionStartedAt = 1_700_000_000_000;
  const timeline = [
    { at: sessionStartedAt, label: 'DM / Narrador' },
    { at: sessionStartedAt + 10_000, label: 'Kasane' },
  ];

  assert(
    resolveCharacterLabel(timeline, 'Fallback', sessionStartedAt + 9_999) ===
      'DM / Narrador',
    'Utterance 1ms before the switch keeps the old label',
  );
  assert(
    resolveCharacterLabel(timeline, 'Fallback', sessionStartedAt + 10_000) ===
      'Kasane',
    'Utterance exactly at the switch uses the new label',
  );
}

/**
 * 3) Speech before the first recorded entry falls back to the display name.
 */
function testBeforeFirstEntry(): void {
  console.log('\nBefore first entry:');
  const sessionStartedAt = 1_700_000_000_000;
  const timeline = [
    { at: sessionStartedAt + 10_000, label: 'NPC' },
  ];

  assert(
    resolveCharacterLabel(timeline, 'DungeonMaster', sessionStartedAt + 5_000) ===
      'DungeonMaster',
    'Speech before the first timeline entry uses the fallback label',
  );
}

/**
 * 4) No timeline (or an empty one) reproduces the old single-label output.
 */
function testNoTimeline(): void {
  console.log('\nNo timeline:');
  const sessionStartedAt = 1_700_000_000_000;

  assert(
    resolveCharacterLabel(undefined, 'Conrad', sessionStartedAt + 123_456) ===
      'Conrad',
    'Undefined timeline keeps the speaker name',
  );
  assert(
    resolveCharacterLabel([], 'Conrad', sessionStartedAt + 123_456) === 'Conrad',
    'Empty timeline keeps the speaker name',
  );
}

/**
 * 5) Two tracks with different offsets: each track's labels are resolved
 *    against its own absolute time, so one label cannot leak into the other
 *    user's track.
 */
function testTrackIsolationWithOffsets(): void {
  console.log('\nTrack isolation with offsets:');
  const sessionStartedAt = 1_700_000_000_000;

  const trackA = {
    filePath: 'a.pcm',
    userId: 'user-a',
    speakerName: 'Alice',
    startedAt: sessionStartedAt,
    characterTimeline: [
      { at: sessionStartedAt, label: 'DM / Narrador' },
      { at: sessionStartedAt + 30_000, label: 'Kasane' },
    ],
  };

  const trackB = {
    filePath: 'b.pcm',
    userId: 'user-b',
    speakerName: 'Bob',
    startedAt: sessionStartedAt + 60_000,
    characterTimeline: [
      { at: sessionStartedAt + 60_000, label: 'Shiki' },
    ],
  };

  // Segment starts already include the track offset (see extractSegments).
  assert(
    resolveSegmentSpeaker(trackA, sessionStartedAt, 10) === 'DM / Narrador',
    'Track A at 10s uses its own DM label',
  );
  assert(
    resolveSegmentSpeaker(trackA, sessionStartedAt, 35) === 'Kasane',
    'Track A at 35s uses its own Kasane label',
  );
  assert(
    resolveSegmentSpeaker(trackB, sessionStartedAt, 70) === 'Shiki',
    'Track B at absolute 70s uses its own Shiki label',
  );
  assert(
    resolveSegmentSpeaker(trackB, sessionStartedAt, 70) !== 'Kasane',
    "Track A's Kasane label does not leak into track B",
  );
}

/**
 * 6) A timeline recorded for one user does not affect another user, even when
 *    both speak at the same instant.
 */
function testUserTimelineIsolation(): void {
  console.log('\nUser timeline isolation:');
  const sessionStartedAt = 1_700_000_000_000;

  const trackWithTimeline = {
    filePath: 'c.pcm',
    userId: 'user-c',
    speakerName: 'Carol',
    startedAt: sessionStartedAt,
    characterTimeline: [
      { at: sessionStartedAt, label: 'NPC' },
      { at: sessionStartedAt + 5_000, label: 'Arsene' },
    ],
  };

  const trackWithoutTimeline = {
    filePath: 'd.pcm',
    userId: 'user-d',
    speakerName: 'Dave',
    startedAt: sessionStartedAt,
  };

  assert(
    resolveSegmentSpeaker(trackWithTimeline, sessionStartedAt, 6) === 'Arsene',
    'User with a timeline gets their own label',
  );
  assert(
    resolveSegmentSpeaker(trackWithoutTimeline, sessionStartedAt, 6) === 'Dave',
    "Another user's timeline does not relabel a user without one",
  );
}

/**
 * CharacterModeService must record the DM's label history in setMode and stop
 * recording it when the session is cleared.
 */
function testModeServiceTimeline(): void {
  console.log('\nCharacter mode timeline snapshot:');
  const guildId = 'guild-timeline';
  const voiceChannelId = 'voice-timeline';
  const dmUserId = 'dm-test';
  const realNow = Date.now;

  let fakeNow = 2_000_000;
  Date.now = () => fakeNow;

  try {
    CharacterModeService.clearSession(guildId, voiceChannelId);

    CharacterModeService.setMode(guildId, voiceChannelId, dmUserId, 'dm', null);
    fakeNow += 10_000;
    CharacterModeService.setMode(guildId, voiceChannelId, dmUserId, 'npc', 'NPC');
    fakeNow += 10_000;
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      dmUserId,
      'character',
      'Kasane',
    );

    const snapshot = CharacterModeService.getTimelineSnapshot(
      guildId,
      voiceChannelId,
    );
    const entries = snapshot.get(dmUserId);

    assert(Array.isArray(entries) && entries.length === 3, 'setMode records one entry per label change');
    assert(
      entries[0].label === 'DM / Narrador' &&
        entries[0].at === 2_000_000 &&
        entries[0].color === '#FFFFFF',
      'First entry captures the DM label, timestamp and color',
    );
    assert(
      entries[1].label === 'NPC' && entries[1].at === 2_010_000,
      'Second entry captures the NPC label at its switch time',
    );
    assert(
      entries[2].label === 'Kasane' && entries[2].at === 2_020_000,
      'Third entry captures the Kasane label at its switch time',
    );

    // Re-pressing the active mode is not a new event.
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      dmUserId,
      'character',
      'Kasane',
    );
    assert(
      CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId).get(
        dmUserId,
      ).length === 3,
      'Repeating the active mode does not add a duplicate entry',
    );

    // A non-DM button press never changes their presentation, so it must not
    // record a label that the transcript would then use.
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      'player-x',
      'character',
      'Shiki',
    );
    assert(
      !CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId).has(
        'player-x',
      ),
      'Non-DM mode changes are not recorded in the timeline',
    );

    // Snapshot is a copy: mutating it must not corrupt live state.
    entries[0].label = 'mutated';
    assert(
      CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId).get(
        dmUserId,
      )[0].label === 'DM / Narrador',
      'Timeline snapshot is an isolated copy',
    );

    // An explicit `at` (as sent by the control bridge) is used verbatim.
    // The snapshot is sorted by `at`, so locate the entry by label.
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      dmUserId,
      'character',
      'Conrad',
      1_234_567,
    );
    assert(
      CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId)
        .get(dmUserId)
        .find((entry) => entry.label === 'Conrad')?.at === 1_234_567,
      'setMode stamps the timeline with an explicit `at`',
    );

    // An unusable `at` falls back to the bot clock.
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      dmUserId,
      'character',
      'Guava',
      0,
    );
    assert(
      CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId)
        .get(dmUserId)
        .find((entry) => entry.label === 'Guava')?.at === fakeNow,
      'setMode falls back to Date.now() for a zero/non-finite `at`',
    );

    CharacterModeService.clearSession(guildId, voiceChannelId);
    assert(
      CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId).size === 0,
      'clearSession drops the timeline with the session state',
    );
  } finally {
    Date.now = realNow;
    CharacterModeService.clearSession(guildId, voiceChannelId);
  }
}

/**
 * End-to-end check through transcribeUserTracks: per-utterance labels reach
 * the SRT/TXT and two tracks keep their own labels.
 */
async function testPipelineApplication(): Promise<void> {
  console.log('\nTranscription pipeline labels:');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-timeline-'));
  const sessionStartedAt = 1_700_000_000_000;
  const originalFetch = globalThis.fetch;

  try {
    const fileA = path.join(tmpDir, 'user-a.pcm');
    const fileB = path.join(tmpDir, 'user-b.pcm');
    // 4 seconds of silence is enough for the chunker and above the size floor.
    fs.writeFileSync(fileA, Buffer.alloc(BYTES_PER_SECOND * 4));
    fs.writeFileSync(fileB, Buffer.alloc(BYTES_PER_SECOND * 4));

    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      // The service streams the PCM request body; consume it so the read
      // stream closes before this test removes the temporary directory.
      if (init?.body) {
        for await (const _chunk of init.body as AsyncIterable<unknown>) {
          // discard
        }
      }

      return new Response(JSON.stringify({
        metadata: { duration: 4 },
        results: {
          utterances: [{
            start: 0.5,
            end: 1,
            transcript: 'mock-line',
            speaker: 0,
          }],
          channels: [{ alternatives: [{ transcript: 'mock-line', words: [] }] }],
        },
      }), { status: 200 });
    }) as typeof fetch;

    const service = new TranscriptionService('test-key', {
      chunkSeconds: 300,
      overlapSeconds: 0,
    });

    const result = await service.transcribeUserTracks(
      [
        {
          filePath: fileA,
          userId: 'user-a',
          speakerName: 'Alice',
          startedAt: sessionStartedAt,
          characterTimeline: [
            { at: sessionStartedAt, label: 'DM / Narrador' },
            { at: sessionStartedAt + 1_000, label: 'Kasane' },
          ],
        },
        {
          filePath: fileB,
          userId: 'user-b',
          speakerName: 'Bob',
          startedAt: sessionStartedAt + 60_000,
          characterTimeline: [
            { at: sessionStartedAt + 60_000, label: 'Shiki' },
          ],
        },
      ],
      sessionStartedAt,
      path.join(tmpDir, 'progress'),
    );

    const labelA = result.segments.find((segment: { speaker: string }) => segment.speaker !== 'Shiki');
    const labelB = result.segments.find((segment: { speaker: string }) => segment.speaker === 'Shiki');

    assert(result.segments.length === 2, 'Both tracks produced a segment');
    assert(Boolean(labelA) && labelA.speaker === 'DM / Narrador', 'Track A segment uses its 0.5s DM label, not the later Kasane one');
    assert(Boolean(labelB), 'Track B segment uses its own Shiki label');
    assert(
      result.srt.includes('[DM / Narrador]:') && result.srt.includes('[Shiki]:'),
      'SRT carries the per-utterance labels',
    );
    assert(
      result.text.includes('[DM / Narrador]:') && result.text.includes('[Shiki]:'),
      'TXT carries the per-utterance labels',
    );
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * The session-start seed: the label active when recording began must land on
 * the timeline even though the DM never pressed a button, and it must not
 * override a switch that happened afterwards.
 */
function testSeedTimeline(): void {
  console.log('\nSeed timeline at session start:');
  const guildId = 'guild-seed';
  const voiceChannelId = 'voice-seed';
  const dmUserId = 'dm-test';
  const t0 = 1_650_000_000_000;
  const realNow = Date.now;

  try {
    CharacterModeService.clearSession(guildId, voiceChannelId);

    CharacterModeService.seedTimeline(guildId, voiceChannelId, dmUserId, t0);

    let entries = CharacterModeService.getTimelineSnapshot(
      guildId,
      voiceChannelId,
    ).get(dmUserId);

    assert(
      Array.isArray(entries) && entries.length === 1,
      'seedTimeline creates exactly one entry',
    );
    assert(
      entries[0].at === t0,
      'Seed entry uses exactly the `at` it was given (not Date.now())',
    );
    assert(
      entries[0].label === 'DM / Narrador' && entries[0].color === '#FFFFFF',
      'Seed entry carries the default DM presentation',
    );

    CharacterModeService.seedTimeline(
      guildId,
      voiceChannelId,
      dmUserId,
      t0 + 5_000,
    );
    entries = CharacterModeService.getTimelineSnapshot(
      guildId,
      voiceChannelId,
    ).get(dmUserId);

    assert(
      entries.length === 1 && entries[0].at === t0,
      'Seeding again does not add a duplicate entry',
    );

    // A non-DM user never owns a label timeline.
    CharacterModeService.seedTimeline(
      guildId,
      voiceChannelId,
      'player-x',
      t0,
    );
    assert(
      !CharacterModeService.getTimelineSnapshot(guildId, voiceChannelId).has(
        'player-x',
      ),
      'seedTimeline ignores non-DM users',
    );

    // DM switches to Kasane 60s into the session (setMode stamps Date.now()).
    Date.now = () => t0 + 60_000;
    CharacterModeService.setMode(
      guildId,
      voiceChannelId,
      dmUserId,
      'character',
      'Kasane',
    );
    Date.now = realNow;

    entries = CharacterModeService.getTimelineSnapshot(
      guildId,
      voiceChannelId,
    ).get(dmUserId);

    assert(
      entries.length === 2 && entries[1].label === 'Kasane',
      'The post-seed switch appends a second entry',
    );

    // `speakerName` mirrors the production bug: it is the FINAL presentation
    // (Kasane), so only the timeline can recover the earlier DM label.
    const track = {
      filePath: 'seed.pcm',
      userId: dmUserId,
      speakerName: 'Kasane',
      startedAt: t0,
      characterTimeline: entries,
    };

    assert(
      resolveSegmentSpeaker(track, t0, 5) === 'DM / Narrador',
      'Speech at start+5s resolves to DM / Narrador, not the final label',
    );
    assert(
      resolveSegmentSpeaker(track, t0, 70) === 'Kasane',
      'Speech at start+70s resolves to Kasane',
    );
  } finally {
    Date.now = realNow;
    CharacterModeService.clearSession(guildId, voiceChannelId);
  }

  // No DM configured at all: nothing is recorded and the old fallback stands.
  const { Config } = require('../src/config');
  const savedDmUserIds = Config.CHARACTER_DM_USER_IDS;
  const noDmGuildId = 'guild-seed-no-dm';

  try {
    Config.CHARACTER_DM_USER_IDS = [];
    CharacterModeService.clearSession(noDmGuildId, voiceChannelId);

    CharacterModeService.seedTimeline(
      noDmGuildId,
      voiceChannelId,
      'someone',
      t0,
    );

    assert(
      CharacterModeService.getTimelineSnapshot(noDmGuildId, voiceChannelId)
        .size === 0,
      'Without a configured DM, seedTimeline records no entry',
    );
    assert(
      resolveSegmentSpeaker(
        {
          filePath: 'no-dm.pcm',
          userId: 'someone',
          speakerName: 'Fallback Name',
          startedAt: t0,
        },
        t0,
        5,
      ) === 'Fallback Name',
      'Without a configured DM, resolution keeps the previous fallback',
    );
  } finally {
    Config.CHARACTER_DM_USER_IDS = savedDmUserIds;
    CharacterModeService.clearSession(noDmGuildId, voiceChannelId);
  }
}

async function main(): Promise<void> {
  testTimelineProgression();
  testBoundarySwitch();
  testBeforeFirstEntry();
  testNoTimeline();
  testTrackIsolationWithOffsets();
  testUserTimelineIsolation();
  testModeServiceTimeline();
  testSeedTimeline();
  await testPipelineApplication();
  console.log('\nCharacter timeline tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
