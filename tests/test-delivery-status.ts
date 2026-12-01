import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  shouldWarnAudioIncomplete,
  writeDeliveryStatus,
  DeliveryStatus,
} from '../src/services/delivery-status';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function baseStatus(overrides: Partial<DeliveryStatus> = {}): DeliveryStatus {
  return {
    audioDelivery: 'complete',
    audioMessages: 2,
    audioMessagesExpected: 2,
    audioParts: 16,
    legacyRecording: false,
    manifest: 'https://example/session.manifest.json',
    reason: 'delivered',
    ...overrides,
  };
}

function main(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-delivery-status-'));

  try {
    // 1. Complete delivery + status written.
    {
      const dir = path.join(root, 'written');
      fs.mkdirSync(dir);

      const persistence = writeDeliveryStatus(dir, baseStatus());
      assert(persistence === 'written', `expected written, got ${persistence}`);

      const persisted = JSON.parse(
        fs.readFileSync(path.join(dir, 'delivery-status.json'), 'utf8'),
      );
      assert(persisted.audioDelivery === 'complete', 'audioDelivery lost');
      assert(persisted.audioMessages === 2, 'delivered count lost');
      assert(persisted.audioMessagesExpected === 2, 'expected count lost');
      assert(persisted.statusPersistence === 'written', 'statusPersistence missing');
      assert(typeof persisted.at === 'string', 'timestamp missing');
      assert(!fs.existsSync(path.join(dir, `delivery-status.json.tmp.${process.pid}`)), 'temp left behind');
    }

    // 2. Partial delivery + status written.
    {
      const dir = path.join(root, 'partial');
      fs.mkdirSync(dir);
      const persistence = writeDeliveryStatus(
        dir,
        baseStatus({ audioDelivery: 'partial', audioMessages: 1 }),
      );
      assert(persistence === 'written', 'partial status not written');
      assert(shouldWarnAudioIncomplete({ audioDelivery: 'partial' }), 'partial must warn');
    }

    // 3. No destination: not-attempted, no warning.
    {
      const dir = path.join(root, 'no-destination');
      fs.mkdirSync(dir);
      const persistence = writeDeliveryStatus(
        dir,
        baseStatus({ audioDelivery: 'not-attempted', reason: 'no-destination', audioMessages: 0 }),
      );
      assert(persistence === 'written', 'not-attempted status not written');
      assert(!shouldWarnAudioIncomplete({ audioDelivery: 'not-attempted' }), 'not-attempted must not warn');
    }

    // 4. Complete delivery, status persistence fails: still complete, no warning.
    {
      const dir = path.join(root, 'persist-failure');
      fs.mkdirSync(dir);
      fs.mkdirSync(path.join(dir, 'delivery-status.json')); // forces EISDIR

      const persistence = writeDeliveryStatus(dir, baseStatus());
      assert(persistence === 'failed', 'persistence failure not reported');
      assert(
        !shouldWarnAudioIncomplete({ audioDelivery: 'complete' }),
        'persistence failure must not warn about audio',
      );
    }

    // 5. Partial delivery and persistence failure are independent.
    {
      const dir = path.join(root, 'partial-and-failure');
      fs.mkdirSync(dir);
      fs.mkdirSync(path.join(dir, 'delivery-status.json'));

      const persistence = writeDeliveryStatus(
        dir,
        baseStatus({ audioDelivery: 'partial' }),
      );
      assert(persistence === 'failed', 'persistence failure not reported');
      assert(
        shouldWarnAudioIncomplete({ audioDelivery: 'partial' }),
        'partial must warn even if status failed',
      );
    }

    // 6. Warning truth table.
    assert(shouldWarnAudioIncomplete({ audioDelivery: 'complete' }) === false, 'complete warns');
    assert(shouldWarnAudioIncomplete({ audioDelivery: 'partial' }) === true, 'partial does not warn');
    assert(shouldWarnAudioIncomplete({ audioDelivery: 'not-attempted' }) === false, 'not-attempted warns');
    assert(shouldWarnAudioIncomplete({ audioDelivery: 'not-applicable' }) === false, 'not-applicable warns');

    console.log('✅ delivery status: complete/partial/not-attempted and persistence are independent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
