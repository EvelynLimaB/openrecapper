import {
  buildAudioLinkMessages,
  deliverAudioLinkMessages,
  AudioLinkDeliveryError,
  DISCORD_HARD_LIMIT,
  DISCORD_MESSAGE_BUDGET,
} from '../src/services/audio-link-delivery';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const publicBase = 'https://cdn.example.com';
  const prefix =
    'recordings/A-Very-Long-Meeting-Name-For-Delivery-Tests/2026-11-30/' +
    'guild_123456789012345678_123456789012345678_1795994550414';
  const manifestUrl = `${publicBase}/${prefix}/session.manifest.json`;

  const parts = Array.from({ length: 16 }, (_, index) => ({
    file: `segments/gen-abc/recording-${String(index + 1).padStart(3, '0')}.wav`,
    url: `${publicBase}/${prefix}/_objects/pub-1/segments/gen-abc/recording-${String(index + 1).padStart(3, '0')}.wav`,
    durationMs: 1_800_000,
  }));

  const messages = buildAudioLinkMessages(parts, manifestUrl);
  assert(messages.length >= 2, `expected multiple messages, got ${messages.length}`);

  for (const message of messages) {
    assert(message.length <= DISCORD_MESSAGE_BUDGET, `message too long: ${message.length}`);
    assert(message.length <= DISCORD_HARD_LIMIT, 'message above Discord hard limit');
    assert(message.trim().length > 0, 'empty message');
  }

  const combined = messages.join('\n');
  for (const part of parts) {
    const occurrences = combined.split(part.url).length - 1;
    assert(occurrences === 1, `link for ${part.file} appears ${occurrences} times`);
  }
  assert(combined.includes(manifestUrl), 'manifest index missing');
  assert(messages[messages.length - 1].includes(manifestUrl), 'manifest must be in the last message');

  // Partial failure is reported, never counted as complete.
  const sent: string[] = [];
  let failure: AudioLinkDeliveryError | null = null;
  try {
    await deliverAudioLinkMessages(async (content) => {
      if (sent.length === 1) throw new Error('rate limited');
      sent.push(content);
    }, messages);
  } catch (err) {
    failure = err as AudioLinkDeliveryError;
  }
  assert(failure instanceof AudioLinkDeliveryError, 'partial delivery must throw');
  assert(failure!.delivered === 1, `delivered: ${failure!.delivered}`);
  assert(failure!.total === messages.length, `total: ${failure!.total}`);
  assert(/rate limited/.test(failure!.message), 'cause lost');

  // A rejection with a falsy value still counts as failure.
  let falsyFailure: AudioLinkDeliveryError | null = null;
  try {
    await deliverAudioLinkMessages(async () => {
      throw undefined;
    }, messages);
  } catch (err) {
    falsyFailure = err as AudioLinkDeliveryError;
  }
  assert(falsyFailure instanceof AudioLinkDeliveryError, 'falsy rejection must throw');
  assert(falsyFailure!.delivered === 0, `delivered: ${falsyFailure!.delivered}`);

  // Success path counts every message.
  const all: string[] = [];
  const delivered = await deliverAudioLinkMessages(async (content) => { all.push(content); }, messages);
  assert(delivered === messages.length, 'success count mismatch');
  assert(all.length === messages.length, 'not every message was sent');

  // Empty input produces nothing.
  assert(buildAudioLinkMessages([], manifestUrl).length === 0, 'empty input');

  console.log('✅ audio link delivery: all parts, budget, manifest index, partial/falsy failure semantics');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
