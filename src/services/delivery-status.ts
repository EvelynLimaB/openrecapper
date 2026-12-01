import * as fs from 'fs';
import * as path from 'path';

export type AudioDelivery = 'complete' | 'partial' | 'not-attempted' | 'not-applicable';
export type StatusPersistence = 'written' | 'failed';

export interface DeliveryStatus {
  audioDelivery: AudioDelivery;
  audioMessages: number;
  audioMessagesExpected: number;
  audioParts: number;
  legacyRecording: boolean;
  manifest: string | null;
  reason: string;
}

export interface PersistedDeliveryStatus extends DeliveryStatus {
  statusPersistence: StatusPersistence;
  at: string;
}

/**
 * Audio delivery and local status persistence are independent outcomes.
 * Only a partial/delivered-audio problem deserves a user-facing warning; a
 * failure to write the local status file does not mean the links were lost.
 */
export function shouldWarnAudioIncomplete(
  status: Pick<DeliveryStatus, 'audioDelivery'>,
): boolean {
  return status.audioDelivery === 'partial';
}

/**
 * Writes delivery-status.json atomically. Returns whether the status file was
 * actually persisted; it never throws.
 */
export function writeDeliveryStatus(
  sessionDir: string,
  status: DeliveryStatus,
): StatusPersistence {
  try {
    const target = path.join(sessionDir, 'delivery-status.json');
    const tmp = `${target}.tmp.${process.pid}`;
    const payload: PersistedDeliveryStatus = {
      ...status,
      statusPersistence: 'written',
      at: new Date().toISOString(),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
    return 'written';
  } catch (err) {
    console.error(
      '[DeliveryStatus] Failed to persist delivery-status.json:',
      err instanceof Error ? err.message : err,
    );
    return 'failed';
  }
}
