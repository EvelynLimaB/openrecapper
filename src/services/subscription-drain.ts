import { Readable } from 'stream';

export interface DrainOutcome {
  ok: boolean;
  error?: string;
}

/**
 * Ends one Opus subscription without discarding packets that were already
 * accepted by the receiver, and waits for the decoder to consume them.
 *
 * `@discordjs/voice`'s AudioReceiveStream is a Readable in objectMode:
 * - `destroy()` tears the buffer down; it is NOT EOF.
 * - `push(null)` is EOF, but the receiver may still push packets afterwards,
 *   so the subscription must be removed from `receiver.subscriptions` first.
 * - `close` alone does not prove the decoder drained.
 */
export class SubscriptionDrain {
  private opusEnded = false;
  private decoderEnded = false;
  private failure: string | null = null;
  private settled = false;
  private reported = false;
  private resolveWait: ((outcome: DrainOutcome) => void) | null = null;

  constructor(
    private readonly opusStream: Readable & { push: (chunk: unknown) => boolean },
    private readonly decoder: Readable,
    private readonly removeSubscription?: () => void,
  ) {
    this.opusStream.once('end', () => {
      this.opusEnded = true;
    });

    this.opusStream.once('error', (err: Error) => {
      this.fail(`opus stream error: ${err.message}`);
    });

    this.opusStream.once('close', () => {
      if (!this.opusEnded) {
        this.fail('opus stream closed before end');
      }
    });

    this.decoder.once('end', () => {
      this.decoderEnded = true;
      this.settle({ ok: this.failure === null, error: this.failure ?? undefined });
    });

    this.decoder.once('close', () => {
      if (!this.decoderEnded) {
        this.fail('decoder closed before end');
      }
    });

    this.decoder.once('error', (err: Error) => {
      this.fail(`decoder error: ${err.message}`);
    });
  }

  private fail(message: string): void {
    if (!this.failure) this.failure = message;
    this.settle({ ok: false, error: this.failure });
  }

  private settle(outcome: DrainOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveWait?.(outcome);
    this.resolveWait = null;
  }

  /**
   * Stops new packets at the receiver, then signals EOF to the decoder.
   * Must be called before wait().
   */
  begin(): void {
    try {
      this.removeSubscription?.();
    } catch {
      // The map entry may already be gone.
    }

    try {
      // EOF after the packets already buffered in the Readable.
      this.opusStream.push(null);
    } catch (err) {
      this.fail(`failed to signal opus EOF: ${(err as Error).message}`);
    }
  }

  /**
   * Resolves when the decoder emits 'end'. `ok` is false for errors,
   * premature close or timeout; the caller must record that as audio loss.
   */
  wait(timeoutMs: number): Promise<DrainOutcome> {
    if (this.settled) {
      return Promise.resolve({ ok: this.failure === null && this.decoderEnded, error: this.failure ?? undefined });
    }

    return new Promise<DrainOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.failure = this.failure ?? `decoder drain timed out after ${timeoutMs}ms`;
        this.settled = true;
        this.resolveWait = null;
        resolve({ ok: false, error: this.failure });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.resolveWait = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
    });
  }

  /**
   * Returns the failure for this subscription exactly once. Used both when a
   * subscription ends during the session and when stop() drains an active one,
   * so the same error is never reported twice.
   */
  takeReport(): string | null {
    if (this.reported) return null;
    this.reported = true;

    if (this.decoderEnded && this.failure === null) return null;
    return this.failure ?? 'decoder did not reach end';
  }
}
