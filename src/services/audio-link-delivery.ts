export const DISCORD_MESSAGE_BUDGET = 1900;
export const DISCORD_HARD_LIMIT = 2000;

export interface AudioLinkPart {
  file: string;
  url: string;
  durationMs: number;
}

export class AudioLinkDeliveryError extends Error {
  constructor(
    readonly delivered: number,
    readonly total: number,
    readonly cause: unknown,
  ) {
    super(
      `Audio link delivery failed after ${delivered}/${total} messages: ` +
      (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = 'AudioLinkDeliveryError';
  }
}

/**
 * Builds the messages that list EVERY audio part. Each message stays within
 * the 1900-character budget (2000 is Discord's hard limit). The manifest is
 * appended as the canonical index; no link is dropped.
 */
export function buildAudioLinkMessages(
  parts: AudioLinkPart[],
  manifestUrl: string,
): string[] {
  if (parts.length === 0) return [];

  const header = `🎧 **Audio parts (${parts.length})**`;
  const lines = parts.map(
    (part, index) => `${index + 1}. ${part.durationMs}ms — ${part.url}`,
  );
  const manifestLine = `🧾 Manifest (index + SHA-256): ${manifestUrl}`;

  const messages: string[] = [];
  let current = header;

  for (const line of lines) {
    if (line.length > DISCORD_MESSAGE_BUDGET) {
      throw new Error(`Audio link exceeds the message budget: ${line.length} chars`);
    }

    if (current.length + 1 + line.length > DISCORD_MESSAGE_BUDGET) {
      messages.push(current);
      current = line;
      continue;
    }
    current += '\n' + line;
  }

  if (current.length + 2 + manifestLine.length > DISCORD_MESSAGE_BUDGET) {
    messages.push(current);
    current = manifestLine;
  } else {
    current += '\n\n' + manifestLine;
  }
  messages.push(current);

  const unique = messages.filter((message) => message.trim().length > 0);
  for (const message of unique) {
    if (message.length > DISCORD_HARD_LIMIT) {
      throw new Error(`Audio link message exceeds Discord's limit: ${message.length} chars`);
    }
  }
  return unique;
}

/**
 * Sends every message. Throws on the first message that cannot be delivered
 * after one retry: partial delivery is never reported as success.
 *
 * Uses an explicit success flag: a rejected promise may carry `undefined`,
 * `null`, `false`, `0` or `''`, so truthiness of the error is not a result.
 */
export async function deliverAudioLinkMessages(
  send: (content: string) => Promise<unknown>,
  messages: string[],
): Promise<number> {
  let delivered = 0;

  for (const message of messages) {
    let succeeded = false;
    let lastError: unknown;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await send(message);
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
        if (attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }

    if (!succeeded) {
      throw new AudioLinkDeliveryError(delivered, messages.length, lastError);
    }
    delivered += 1;
  }

  return delivered;
}
