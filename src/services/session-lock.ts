import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface LockOwner {
  token: string;
  pid: number;
  hostname: string;
  /** ISO timestamp when the lock was taken. */
  startedAt: string;
  /** ISO timestamp of the last heartbeat write. */
  heartbeatAt: string;
  reason: string;
}

export interface SessionLock {
  readonly lockDir: string;
  readonly owner: LockOwner;
  heartbeat(): Promise<void>;
  release(): Promise<void>;
}

export class SessionLockError extends Error {
  constructor(
    readonly lockDir: string,
    readonly owner: LockOwner | null,
    message: string,
  ) {
    super(message);
    this.name = 'SessionLockError';
  }
}

const LOCK_DIR_NAME = '.lock';
const OWNER_FILE = 'owner.json';
const HEARTBEAT_FILE = 'heartbeat';

function lockDirFor(sessionDir: string): string {
  return path.join(sessionDir, LOCK_DIR_NAME);
}

function isValidOwner(value: unknown): value is LockOwner {
  if (!value || typeof value !== 'object') return false;
  const owner = value as Partial<LockOwner>;
  return (
    typeof owner.token === 'string' &&
    owner.token.length >= 16 &&
    typeof owner.pid === 'number' &&
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    typeof owner.hostname === 'string' &&
    typeof owner.startedAt === 'string' &&
    typeof owner.heartbeatAt === 'string' &&
    typeof owner.reason === 'string'
  );
}

async function readOwner(lockDir: string): Promise<LockOwner | null> {
  try {
    const raw = await fs.promises.readFile(path.join(lockDir, OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    return isValidOwner(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeOwnerAtomic(lockDir: string, owner: LockOwner): Promise<void> {
  const target = path.join(lockDir, OWNER_FILE);
  const tmp = `${target}.tmp.${process.pid}`;
  await fs.promises.writeFile(tmp, JSON.stringify(owner, null, 2) + '\n', 'utf8');
  await fs.promises.rename(tmp, target);
}

function newOwner(reason: string): LockOwner {
  const now = new Date().toISOString();
  return {
    token: crypto.randomBytes(16).toString('hex'),
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: now,
    heartbeatAt: now,
    reason,
  };
}

/**
 * Acquires an exclusive lock for one session directory.
 *
 * Fail-closed by design: a pre-existing lock is NEVER removed or renamed
 * automatically — not even when the recorded PID looks dead. PID reuse and
 * stale reads make automatic recovery racy; a stuck lock requires an explicit
 * manual procedure (docs/session-lock-recovery.md).
 *
 * `mkdir` is the atomic primitive. If the initial owner write fails, only the
 * directory created by this call is removed.
 */
export async function acquireSessionLock(
  sessionDir: string,
  reason: string,
): Promise<SessionLock> {
  const lockDir = lockDirFor(sessionDir);
  await fs.promises.mkdir(sessionDir, { recursive: true });

  try {
    await fs.promises.mkdir(lockDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const owner = await readOwner(lockDir);
      const detail = owner
        ? `pid ${owner.pid} on ${owner.hostname}, since ${owner.startedAt}, reason "${owner.reason}", token ${owner.token}`
        : 'owner.json is missing or unreadable';
      throw new SessionLockError(
        lockDir,
        owner,
        `Session is locked (${lockDir}): ${detail}. ` +
          'Recovery is manual: see docs/session-lock-recovery.md.',
      );
    }
    throw err;
  }

  const owner = newOwner(reason);

  try {
    await writeOwnerAtomic(lockDir, owner);
  } catch (err) {
    // Remove only the directory this call created; a pre-existing lock never
    // reaches this branch because mkdir already failed with EEXIST.
    await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  // Serializes heartbeat and release so a heartbeat can never write after the
  // lock was released, and release waits for an in-flight heartbeat.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  let released = false;
  let releasePromise: Promise<void> | null = null;

  const lease: SessionLock = {
    lockDir,
    owner,
    heartbeat(): Promise<void> {
      return enqueue(async () => {
        if (released) return;

        const current = await readOwner(lockDir);
        if (!current || current.token !== owner.token) return; // not ours anymore

        const updated: LockOwner = { ...owner, heartbeatAt: new Date().toISOString() };
        owner.heartbeatAt = updated.heartbeatAt;
        await writeOwnerAtomic(lockDir, updated);
        await fs.promises
          .writeFile(path.join(lockDir, HEARTBEAT_FILE), updated.heartbeatAt + '\n', 'utf8')
          .catch(() => undefined);
      });
    },
    release(): Promise<void> {
      if (!releasePromise) {
        releasePromise = enqueue(async () => {
          released = true;
          try {
            const current = await readOwner(lockDir);
            if (!current || current.token !== owner.token) {
              // Someone else owns this path now; never delete their lock.
              console.warn(`[SessionLock] Not releasing ${lockDir}: owner token changed`);
              return;
            }
            await fs.promises.rm(lockDir, { recursive: true, force: true });
          } catch (err) {
            // Release must never mask the original operation's outcome.
            console.error(`[SessionLock] Failed to release ${lockDir}:`, err);
          }
        });
      }
      return releasePromise;
    },
  };

  return lease;
}

/** Runs `fn` under the session lock and always releases it. */
export async function withSessionLock<T>(
  sessionDir: string,
  reason: string,
  fn: (lock: SessionLock) => Promise<T>,
): Promise<T> {
  const lock = await acquireSessionLock(sessionDir, reason);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
