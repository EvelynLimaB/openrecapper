import { createWriteStream } from 'fs';
import { Writable } from 'stream';
import { SilenceFiller } from './silence-filler';

export type SinkFailureReason =
  | 'write-error'
  | 'premature-close'
  | 'drain-timeout'
  | 'invalid-state';

export class RecordingSinkError extends Error {
  constructor(
    readonly reason: SinkFailureReason,
    message: string,
    readonly underlying?: unknown,
  ) {
    super(message);
    this.name = 'RecordingSinkError';
  }
}

export interface RecordingSinkOptions {
  filePath: string;
  /** Test seam. Defaults to fs.createWriteStream with 'a' flags. */
  createStream?: (filePath: string) => Writable;
  /** Test seam for the silence clock. Defaults to Date.now. */
  now?: () => number;
  /** Upper bound for draining the filler. Defaults to 30s. */
  drainTimeoutMs?: number;
}

/**
 * Owns the single append-only PCM file handle for one speaker for the whole
 * session.
 *
 * Opus subscriptions come and go (Discord closes them after ~30s of silence),
 * but the file handle must not: a second append stream on the same path would
 * interleave writes and leak the previous descriptor. The SilenceFiller is
 * persistent for the same reason, so a gap across a reconnection is filled
 * with real silence.
 *
 * close() resolves only after `finish` AND the OS-level `close`. Any write
 * error, premature close or drain timeout rejects with a typed reason.
 */
export class RecordingSink {
  readonly filePath: string;
  readonly filler: SilenceFiller;

  private readonly stream: Writable;
  private readonly drainTimeoutMs: number;
  private decoder: NodeJS.ReadableStream | null = null;
  private closed = false;
  private finishedOk = false;
  private writeError: Error | null = null;
  private readonly finished: Promise<void>;
  private closePromise: Promise<void> | null = null;

  constructor(options: RecordingSinkOptions) {
    this.filePath = options.filePath;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 30_000;

    const createStream =
      options.createStream ?? ((filePath: string) => createWriteStream(filePath, { flags: 'a' }));

    this.stream = createStream(this.filePath);

    this.finished = new Promise<void>((resolve, reject) => {
      this.stream.once('finish', () => {
        this.finishedOk = true;
      });

      this.stream.once('close', () => {
        if (this.finishedOk) {
          resolve();
          return;
        }
        reject(
          new RecordingSinkError(
            'premature-close',
            `Write stream closed before finish: ${this.filePath}`,
            this.writeError ?? undefined,
          ),
        );
      });

      // Reject immediately: waiting for 'close' would hang when the stream is
      // torn down without it.
      this.stream.once('error', (err: Error) => {
        this.writeError = this.writeError ?? err;
        reject(
          new RecordingSinkError(
            'write-error',
            `Write failed for ${this.filePath}: ${err.message}`,
            err,
          ),
        );
      });
    });

    // A rejection is consumed by close(); this prevents an unhandled rejection
    // if the sink dies before anyone calls close().
    void this.finished.catch(() => undefined);

    this.filler = new SilenceFiller(0, options.now ?? Date.now);
    this.filler.on('error', (err: Error) => {
      this.writeError = this.writeError ?? err;
    });
    this.filler.pipe(this.stream, { end: false });
  }

  get attachedDecoder(): NodeJS.ReadableStream | null {
    return this.decoder;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Attach the decoder of the current opus subscription. */
  writeFrom(decoder: NodeJS.ReadableStream): void {
    if (this.closed) {
      throw new RecordingSinkError('invalid-state', `Sink already closed: ${this.filePath}`);
    }
    if (this.decoder && this.decoder !== decoder) {
      throw new RecordingSinkError(
        'invalid-state',
        `Another decoder is already attached to ${this.filePath}`,
      );
    }

    this.decoder = decoder;
    // end:false — the filler outlives individual subscriptions.
    decoder.pipe(this.filler, { end: false });
  }

  /**
   * Detach a decoder without closing the file. A stale decoder (one that is no
   * longer the current attachment) is ignored, so an old 'close' event cannot
   * detach a newer subscription.
   */
  detach(decoder?: NodeJS.ReadableStream): void {
    const target = decoder ?? this.decoder;
    if (!target) return;
    if (this.decoder && this.decoder !== target) return;

    try {
      target.unpipe(this.filler);
    } catch {
      // Already detached.
    }
    this.decoder = null;
  }

  /**
   * Flush trailing silence, drain the filler, close the file and wait for the
   * OS to acknowledge it. Idempotent: every call returns the same promise.
   */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.doClose();
    }
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    this.closed = true;
    this.detach();

    if (!this.filler.writableEnded) {
      this.filler.end();
    }

    const drain = new Promise<void>((resolve, reject) => {
      if (this.filler.readableEnded) return resolve();
      if (this.writeError) {
        return reject(
          new RecordingSinkError(
            'write-error',
            `Write failed for ${this.filePath}: ${this.writeError.message}`,
            this.writeError,
          ),
        );
      }

      const onEnd = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(
          new RecordingSinkError(
            'write-error',
            `Write failed for ${this.filePath}: ${err.message}`,
            err,
          ),
        );
      };
      const cleanup = () => {
        this.filler.off('end', onEnd);
        this.filler.off('error', onError);
      };

      this.filler.once('end', onEnd);
      this.filler.once('error', onError);
    });

    try {
      await this.raceWithTimeout([drain, this.finished]);
      this.stream.end();
      await this.finished;
    } catch (err) {
      try {
        this.stream.destroy();
      } catch {
        // Already gone.
      }
      if (err instanceof RecordingSinkError) throw err;
      throw new RecordingSinkError(
        'drain-timeout',
        `Failed to close ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  private raceWithTimeout(promises: Promise<unknown>[]): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new RecordingSinkError(
            'drain-timeout',
            `Timed out after ${this.drainTimeoutMs}ms draining ${this.filePath}`,
          ),
        );
      }, this.drainTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });

    return Promise.race([...promises, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  getLastChunkTime(): number {
    return this.filler.getLastChunkTime();
  }
}
