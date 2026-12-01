import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  acquireSessionLock,
  SessionLockError,
  withSessionLock,
} from '../src/services/session-lock';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '0']);
  if (typeof child.pid !== 'number') throw new Error('could not spawn a helper process');
  return child.pid;
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-lock-'));

  try {
    // 1. Exclusive acquisition, explicit release.
    const dirA = path.join(root, 'a');
    const lease = await acquireSessionLock(dirA, 'test');
    assert(lease.owner.pid === process.pid, 'owner pid');
    assert(fs.existsSync(path.join(dirA, '.lock', 'owner.json')), 'owner file missing');

    let secondFailed = false;
    try {
      await acquireSessionLock(dirA, 'test-2');
    } catch (err) {
      secondFailed = true;
      assert(err instanceof SessionLockError, 'expected SessionLockError');
      assert((err as SessionLockError).owner?.pid === process.pid, 'owner should be reported');
      assert(/locked/i.test((err as Error).message), 'message should say locked');
    }
    assert(secondFailed, 'second acquire must fail while held');

    await lease.release();
    assert(!fs.existsSync(path.join(dirA, '.lock')), 'lock not released');

    // 2. Re-acquire after release.
    const again = await acquireSessionLock(dirA, 'again');
    await again.release();

    // 3. A pre-existing lock is NEVER removed, even with a dead PID.
    const dirB = path.join(root, 'b');
    const lockDir = path.join(dirB, '.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({
        token: 'a'.repeat(32),
        pid: deadPid(),
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        reason: 'crashed',
      }),
    );

    let deadBlocked = false;
    try {
      await acquireSessionLock(dirB, 'must-not-recover');
    } catch (err) {
      deadBlocked = true;
      assert(err instanceof SessionLockError, 'expected SessionLockError');
    }
    assert(deadBlocked, 'a lock with a dead PID must still block (fail-closed)');
    assert(fs.existsSync(path.join(lockDir, 'owner.json')), 'existing lock was removed');

    // 4. Corrupt owner is never removed.
    const dirC = path.join(root, 'c');
    fs.mkdirSync(path.join(dirC, '.lock'), { recursive: true });
    fs.writeFileSync(path.join(dirC, '.lock', 'owner.json'), '{not json');
    let corruptBlocked = false;
    try {
      await acquireSessionLock(dirC, 'must-not-recover');
    } catch {
      corruptBlocked = true;
    }
    assert(corruptBlocked, 'corrupt owner must block');
    assert(fs.existsSync(path.join(dirC, '.lock')), 'corrupt lock was removed');

    // 5. Release with a replaced token must not delete the new owner.
    const dirD = path.join(root, 'd');
    const oldLease = await acquireSessionLock(dirD, 'owner-1');
    const ownerPath = path.join(dirD, '.lock', 'owner.json');
    const replaced = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    replaced.token = 'c'.repeat(32);
    fs.writeFileSync(ownerPath, JSON.stringify(replaced));

    await oldLease.release();
    assert(fs.existsSync(path.join(dirD, '.lock')), 'release deleted a token it did not own');
    const current = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    assert(current.token === 'c'.repeat(32), 'owner token changed unexpectedly');

    // 6. Heartbeat and release are serialized: release wins, no write after it.
    const dirE = path.join(root, 'e');
    const hbLease = await acquireSessionLock(dirE, 'heartbeat');
    await Promise.all([hbLease.heartbeat(), hbLease.release()]);
    assert(!fs.existsSync(path.join(dirE, '.lock')), 'lock survived heartbeat+release race');
    await hbLease.heartbeat(); // no-op after release, must not recreate anything
    assert(!fs.existsSync(path.join(dirE, '.lock')), 'heartbeat recreated the lock');

    // 7. withSessionLock releases on throw.
    const dirF = path.join(root, 'f');
    let threw = false;
    try {
      await withSessionLock(dirF, 'throwing', async () => {
        throw new Error('inner failure');
      });
    } catch {
      threw = true;
    }
    assert(threw, 'inner failure must propagate');
    assert(!fs.existsSync(path.join(dirF, '.lock')), 'lock leaked after throw');

    // 8. Heartbeat updates the owner file while held.
    const dirG = path.join(root, 'g');
    const hb = await acquireSessionLock(dirG, 'hb');
    const before = JSON.parse(fs.readFileSync(path.join(dirG, '.lock', 'owner.json'), 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await hb.heartbeat();
    const after = JSON.parse(fs.readFileSync(path.join(dirG, '.lock', 'owner.json'), 'utf8'));
    assert(after.token === before.token, 'heartbeat changed the token');
    assert(typeof after.heartbeatAt === 'string', 'heartbeatAt missing');
    await hb.release();

    console.log('✅ session lock: fail-closed exclusivity, serialized heartbeat/release, token safety');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
