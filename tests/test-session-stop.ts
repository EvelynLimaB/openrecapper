import { beginSessionStop, StoppableSession } from '../src/services/session-stop';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function baseResult() {
  return { fileCount: 1, requesterId: 'requester', sessionDir: '/tmp/session', finalized: true };
}

async function main(): Promise<void> {
  // 1. Manual first, silence arrives during teardown.
  {
    const session: StoppableSession = {};
    const gate = deferred();
    let runs = 0;

    const manual = beginSessionStop(session, 'manual', () => 1_000, async (stoppedAt) => {
      runs += 1;
      assert(stoppedAt === 1_000, 'run must receive stoppedAt');
      await gate.promise;
      return baseResult();
    });

    const silence = beginSessionStop(session, 'silence', () => 9_999, async () => {
      throw new Error('second teardown must not run');
    });

    assert(manual === silence, 'both callers must share one promise');
    assert(session.stoppedAt === 1_000, 'stoppedAt must be the first value');

    gate.resolve();
    const result = await manual;
    assert(result.reason === 'manual', `reason: ${result.reason}`);
    assert(runs === 1, `teardown ran ${runs} times`);
    assert(session.stoppedAt === 1_000, 'stoppedAt changed after completion');
  }

  // 2. Silence first, manual arrives during teardown.
  {
    const session: StoppableSession = {};
    const gate = deferred();

    const silence = beginSessionStop(session, 'silence', () => 2_000, async () => {
      await gate.promise;
      return baseResult();
    });
    const manual = beginSessionStop(session, 'manual', () => 8_888, async () => {
      throw new Error('second teardown must not run');
    });

    assert(silence === manual, 'both callers must share one promise');
    gate.resolve();
    const result = await silence;
    assert(result.reason === 'silence', `reason: ${result.reason}`);
    assert(session.stoppedAt === 2_000, 'stoppedAt overwritten');
  }

  // 3. Two manual stops at the same time.
  {
    const session: StoppableSession = {};
    const gate = deferred();
    let runs = 0;

    const first = beginSessionStop(session, 'manual', () => 3_000, async () => {
      runs += 1;
      await gate.promise;
      return baseResult();
    });
    const second = beginSessionStop(session, 'manual', () => 3_999, async () => {
      runs += 1;
      return baseResult();
    });

    assert(first === second, 'same promise expected');
    gate.resolve();
    await first;
    assert(runs === 1, `teardown ran ${runs} times`);
  }

  // 4. Failure propagates to every caller, with the same rejection.
  {
    const session: StoppableSession = {};
    let runs = 0;

    const first = beginSessionStop(session, 'manual', () => 4_000, async () => {
      runs += 1;
      throw new Error('teardown exploded');
    });
    const second = beginSessionStop(session, 'silence', () => 5_000, async () => {
      runs += 1;
      return baseResult();
    });

    assert(first === second, 'same promise expected on failure path');

    let message = '';
    try {
      await first;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    assert(message === 'teardown exploded', `unexpected error: ${message}`);
    assert(runs === 1, `teardown ran ${runs} times`);

    let secondMessage = '';
    try {
      await second;
    } catch (err) {
      secondMessage = err instanceof Error ? err.message : String(err);
    }
    assert(secondMessage === 'teardown exploded', 'second caller saw a different failure');
  }

  // 5. stoppedAt is frozen even if the clock moves and a late call arrives.
  {
    const session: StoppableSession = {};
    const first = beginSessionStop(session, 'manual', () => 6_000, async () => baseResult());
    await first;

    const late = beginSessionStop(session, 'silence', () => 7_000, async () => baseResult());
    await late;
    assert(session.stoppedAt === 6_000, 'stoppedAt changed on a late call');
  }

  console.log('✅ session stop: single transition, shared promise, frozen stoppedAt, error propagation');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
