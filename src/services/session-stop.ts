export interface SessionStopResult {
  fileCount: number;
  requesterId: string;
  sessionDir: string;
  reason: string;
  finalized: boolean;
}

export interface StoppableSession {
  stopping?: boolean;
  stoppedAt?: number;
  stopPromise?: Promise<SessionStopResult> | null;
}

/**
 * Starts (or joins) the single teardown of a session.
 *
 * The transition is synchronous: `stopping`, `stoppedAt` and `stopPromise` are
 * assigned before `run` yields, so a second caller (manual stop, silence
 * monitor, empty-channel auto-stop) always sees the in-flight promise and can
 * never overwrite the stop timestamp or trigger a second teardown.
 */
export function beginSessionStop<T extends StoppableSession>(
  session: T,
  reason: string,
  now: () => number,
  run: (stoppedAt: number) => Promise<Omit<SessionStopResult, 'reason'>>,
): Promise<SessionStopResult> {
  if (session.stopPromise) {
    return session.stopPromise;
  }

  session.stopping = true;
  session.stoppedAt = now();
  const stoppedAt = session.stoppedAt;

  if (typeof stoppedAt !== 'number' || !Number.isFinite(stoppedAt)) {
    throw new Error('beginSessionStop: invalid stoppedAt');
  }

  const promise = Promise.resolve()
    .then(() => run(stoppedAt))
    .then((result) => ({ ...result, reason }));

  session.stopPromise = promise;
  return promise;
}
