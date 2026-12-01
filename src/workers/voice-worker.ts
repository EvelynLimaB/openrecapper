import {
  joinVoiceChannel,
  VoiceConnection,
  VoiceConnectionStatus,
  entersState,
  EndBehaviorType,
} from '@discordjs/voice';
import * as dgVoice from '@discordjs/voice';
import path from 'path';
import { Readable } from 'stream';
import { Client } from 'discord.js';
import { OpusDecodingStream } from '../services/opus-decoder';
import { RecordingSink } from '../services/recording-sink';
import { SubscriptionDrain } from '../services/subscription-drain';
import { LiveTranscriptionService } from '../services/live-transcription-service';

export interface VoiceWorkerOptions {
  guildId: string;
  channelId: string;
  outputDir: string;
  // The identity that opens the voice connection (a recorder-pool lease's
  // client). Text/REST work stays on the primary client.
  client: Client;
  liveTranscription?: LiveTranscriptionService;
  /** Test seam. Defaults to `new RecordingSink({ filePath })`. */
  createSink?: (filePath: string) => RecordingSink;
  /** Test seam. Decoder drain budget before declaring audio loss. */
  decoderDrainTimeoutMs?: number;
}

export interface StopResult {
  files: string[];
  userMap: Map<string, string>; // filePath -> userId
  userStartTimes: Map<string, number>; // filePath -> timestamp (ms) when user's audio first started
  sessionStartedAt: number; // timestamp (ms) when the VoiceWorker started
  sessionDir: string;
  /** Non-empty when a speaker's PCM file could not be flushed cleanly. */
  writeErrors: string[];
}

interface UserStream {
  filePath: string;
  sink: RecordingSink;
  decoder: OpusDecodingStream;
  /** Ends the subscription with EOF and waits for the decoder to drain. */
  drain: SubscriptionDrain;
  userId: string;
  startedAt: number; // Date.now() when this user's stream first started writing
}

export class VoiceWorker {
  private options: VoiceWorkerOptions;
  private connection: VoiceConnection | null = null;
  private receiver: { subscriptions?: Map<string, unknown> } | null = null;
  private userStreams: Map<string, UserStream> = new Map();
  private speaking: Set<string> = new Set();
  private sessionStartedAt: number = 0;
  // Track the first time each user started speaking (persists across stream reconnections)
  // Key: userId, Value: { filePath, startedAt }
  private userFirstStart: Map<string, { filePath: string; startedAt: number }> = new Map();
  // One persistent sink (file handle + silence filler) per speaker. Opus
  // subscriptions reconnect after silence; the sink must not.
  private sinks: Map<string, RecordingSink> = new Map();
  // Failures from subscriptions that ended before stop(). They must survive
  // the map removal so StopResult can report them.
  private endedSubscriptionErrors: string[] = [];
  // Set synchronously by stop(), before any await, so a late speaking.start
  // cannot create a new subscription while the session is being torn down.
  private stopping = false;
  private stopPromise: Promise<StopResult> | null = null;
  // Timestamp (ms) of the most recent opus packet received from ANY user.
  // Used by the silence-timeout feature to decide when to auto-leave.
  private lastVoiceActivityAt: number = 0;

  constructor(options: VoiceWorkerOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    this.sessionStartedAt = Date.now();
    this.lastVoiceActivityAt = 0; // No activity until we receive actual audio
    const client = this.options.client;

    const guild = client.guilds.cache.get(this.options.guildId);
    if (!guild) throw new Error(`Guild ${this.options.guildId} not found`);

    this.connection = joinVoiceChannel({
      channelId: this.options.channelId,
      guildId: this.options.guildId,
      // @discordjs/voice keys connections by (group, guildId) and group
      // defaults to 'default'. With several clients in one process recording
      // the same guild, a shared group would make the second join clobber
      // the first connection — so each client gets its own group.
      group: client.user!.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
      // daveEncryption defaults to true - required by Discord (4017 if disabled)
    });

    // Log connection state changes (only significant ones)
    this.connection.on('stateChange', (oldState, newState) => {
      if (oldState.status !== newState.status) {
        console.log(
          `[VoiceWorker] Connection: ${oldState.status} -> ${newState.status}`
        );
      }

      // Capture networking errors
      if ('networking' in newState) {
        const networking = (newState as any).networking;
        if (networking) {
          networking.on?.('close', (code: any) => {
            console.log(
              `[VoiceWorker] Networking WS close code: ${code}`
            );
          });

          networking.on?.('error', (err: any) => {
            console.error(`[VoiceWorker] Networking error:`, err);
          });
        }
      }
    });

    this.connection.on('error', (error) => {
      console.error(`[VoiceWorker] Connection error:`, error);
    });

    // Wait for connection to be ready
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    } catch (err) {
      console.error(
        `[VoiceWorker] Failed to reach Ready state. Current status: ${this.connection.state.status}`
      );

      // Log full state for debugging
      console.error(
        `[VoiceWorker] Full state:`,
        JSON.stringify(
          this.connection.state,
          (key, val) => {
            if (key === 'ws' || key === 'networking') return '[object]';
            return val;
          },
          2
        )
      );

      this.connection.destroy();
      throw err;
    }

    console.log(
      `[VoiceWorker] Connected to channel ${this.options.channelId}`
    );

    // Listen for audio
    const receiver = this.connection.receiver;
    this.receiver = receiver;

    console.log(
      `[VoiceWorker] Receiver ready, listening for speaking events...`
    );

    receiver.speaking.on('start', (userId: string) => {
      // Never treat Discord bots as voice participants.
      // This must happen before updating lastVoiceActivityAt,
      // otherwise music/activity from a bot could prevent silence timeout.
      if (this.isBotUser(userId)) {
        console.log(`[VoiceWorker] Ignoring bot audio: ${userId}`);
        return;
      }

      // Mark voice activity only for real users.
      this.lastVoiceActivityAt = Date.now();

      if (this.userStreams.has(userId)) return; // Already recording this user
      this.startUserStream(userId, receiver);
    });

    // discord.js only emits a 'start' event when a user begins speaking AFTER
    // we subscribe. Anyone already talking when the bot joins (very common for
    // the person who issued /record from another channel while mid-sentence)
    // never triggers a fresh 'start' and would be silently dropped from both
    // the recording and the live transcript until they pause and resume.
    //
    // Proactively subscribe to every non-bot member already present in the
    // channel so their audio is captured from the moment they next speak,
    // independent of the speaking-start event. The live transcription stream
    // for each user is opened lazily on their first decoded PCM chunk (see
    // startUserStream), so silent listeners do not each hold open a Deepgram
    // websocket before they actually speak.
    //
    // Enumerate channel members via the PRIMARY client (its member cache is
    // warm from long-running gateway traffic; a freshly-logged-in recorder's
    // is not). The receiver we subscribe on still belongs to this worker's
    // recorder connection — enumeration and subscription are separable.
    const { getClient } = require('../client');
    this.subscribeExistingMembers(receiver, getClient());
  }

  private isBotUser(userId: string): boolean {
    const { getClient } = require('../client');
    const client = getClient();

    const guild = client.guilds.cache.get(this.options.guildId);
    const member = guild?.members.cache.get(userId);

    if (member?.user?.bot === true) {
      return true;
    }

    // Fallback to the global user cache.
    const user = client.users.cache.get(userId);
    return user?.bot === true;
  }

  private subscribeExistingMembers(receiver: any, client: any): void {
    try {
      const guild = client.guilds.cache.get(this.options.guildId);
      const channel = guild?.channels?.cache?.get(this.options.channelId);
      const members = channel?.members; // Collection<userId, GuildMember> for voice channels

      if (!members) return;

      for (const [userId, member] of members) {
        if (member.user?.bot) continue; // skip bots (including ourselves)
        if (this.userStreams.has(userId)) continue;

        console.log(
          `[VoiceWorker] Pre-subscribing to member already in channel: ${userId}`
        );

        this.startUserStream(userId, receiver);
      }
    } catch (err) {
      console.error(
        '[VoiceWorker] Failed to pre-subscribe existing members:',
        err
      );
    }
  }

  private startUserStream(userId: string, receiver: any): void {
    // Must be the very first check: during stop() no new subscription or sink
    // may be created, even if Discord emits a late speaking.start.
    if (this.stopping) {
      console.log(`[VoiceWorker] Ignoring stream start for ${userId}: worker is stopping`);
      return;
    }

    // Final safety guard: no bot should ever reach receiver.subscribe().
    // This protects every caller of startUserStream(), including both
    // speaking.start and pre-subscription.
    if (this.isBotUser(userId)) {
      console.log(`[VoiceWorker] Refusing to record bot: ${userId}`);
      return;
    }

    const filePath = path.join(this.options.outputDir, `${userId}.pcm`);

    // Reuse the speaker's sink across opus reconnections. Opening a second
    // append stream on the same path interleaves writes and leaks the old fd.
    let sink = this.sinks.get(userId);
    if (!sink) {
      const createSink =
        this.options.createSink ?? ((target: string) => new RecordingSink({ filePath: target }));
      sink = createSink(filePath);
      this.sinks.set(userId, sink);
    }

    // Use Manual end behavior — we control when the stream ends (at stop time)
    // This keeps a single long-lived subscription for the entire recording session
    const opusStream = receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.Manual,
      },
    });

    const decoder = new OpusDecodingStream();

    // The sink's SilenceFiller is persistent, so a gap that spans a
    // reconnection is filled with real silence without any seeding.

    // If live transcription is enabled, tee the decoded PCM to both file and Deepgram.
    // NOTE: Live transcription gets the raw decoded stream (without silence filling)
    // because Deepgram expects continuous speech, not padded silence.
    const live = this.options.liveTranscription;

    if (live) {
      let sendPcm: ((chunk: Buffer) => void) | null = null;
      let streamRequested = false;
      let earlyBufferBytes = 0;
      const earlyBuffer: Buffer[] = [];
      const MAX_EARLY_BUFFER_BYTES = 1024 * 1024;

      const requestLiveStream = (): void => {
        if (streamRequested || sendPcm) {
          return;
        }

        streamRequested = true;

        // Open Deepgram asynchronously, but never permanently latch a failed
        // initial connection. If the handshake fails, the next decoded PCM
        // packet is allowed to trigger another attempt.
        void live
          .openStreamForUser(userId)
          .then((send) => {
            sendPcm = send;

            for (const buf of earlyBuffer) {
              sendPcm(buf);
            }

            earlyBuffer.length = 0;
            earlyBufferBytes = 0;
          })
          .catch((err) => {
            streamRequested = false;

            console.error(
              `[VoiceWorker] Failed to open live stream for ${userId}; will retry on next audio packet:`,
              err
            );
          });
      };

      // Tee raw decoder output to live transcription (no silence filling).
      // The Deepgram stream is opened LAZILY on the first decoded PCM chunk —
      // not at subscribe time — so pre-subscribed but silent listeners do not
      // each consume a websocket/keepalive until they actually speak.
      decoder.on('data', (chunk: Buffer) => {
        if (sendPcm) {
          sendPcm(chunk);
          return;
        }

        earlyBuffer.push(chunk);
        earlyBufferBytes += chunk.length;

        while (
          earlyBufferBytes > MAX_EARLY_BUFFER_BYTES &&
          earlyBuffer.length > 0
        ) {
          const removed = earlyBuffer.shift()!;
          earlyBufferBytes -= removed.length;
        }

        requestLiveStream();
      });

      sink.writeFrom(decoder);
    } else {
      sink.writeFrom(decoder);
    }

    // Update last-activity timestamp on every opus packet so the silence
    // timeout resets continuously while anyone is speaking.
    //
    // We also record this user's first-start offset here (on the first real
    // audio packet) rather than at subscribe time. For lazily-subscribed users
    // these coincide, but for users we PRE-subscribe at join time (because they
    // were already mid-speech) the first packet may not arrive until much
    // later. The mixdown positions each user's file at userFirstStart.startedAt,
    // and the file content begins at the first packet, so the offset must be
    // anchored to the first packet to keep speakers time-aligned.
    opusStream.on('data', () => {
      this.lastVoiceActivityAt = Date.now();

      if (!this.userFirstStart.has(userId)) {
        const startedAt = Date.now();

        this.userFirstStart.set(userId, {
          filePath,
          startedAt,
        });

        console.log(
          `[VoiceWorker] First audio from user ${userId} at offset ${startedAt - this.sessionStartedAt}ms`
        );
      }
    });

    this.registerSubscription(userId, filePath, opusStream, decoder, sink);

    // NOTE: userFirstStart is recorded on the first actual audio packet (see the
    // opusStream 'data' handler above), not here, so that pre-subscribed users
    // who are not yet speaking get an accurate start offset. Reconnections after
    // a silence timeout keep the original first-start (guarded by .has()).
    if (this.userFirstStart.has(userId)) {
      console.log(
        `[VoiceWorker] Resumed recording user ${userId} (stream reconnected after silence)`
      );
    }
  }

  /**
   * Wires one Opus subscription to the persistent sink. Kept separate so the
   * release path can record drain failures even when the subscription ends
   * long before stop().
   */
  private registerSubscription(
    userId: string,
    filePath: string,
    opusStream: Readable & { push: (chunk: unknown) => boolean },
    decoder: OpusDecodingStream,
    sink: RecordingSink,
  ): void {
    opusStream.pipe(decoder);

    const subscriptions = this.receiver?.subscriptions;
    const drain = new SubscriptionDrain(
      opusStream,
      decoder,
      subscriptions ? () => { subscriptions.delete(userId); } : undefined,
    );

    let released = false;
    const releaseSubscription = () => {
      if (released) return; // idempotent across end/close/error
      released = true;

      // takeReport() is idempotent per subscription: the same failure cannot
      // be recorded both here and in stop().
      const report = drain.takeReport();
      if (report) {
        const message = `user ${userId}: ${report}`;
        this.endedSubscriptionErrors.push(message);
        console.error(`[VoiceWorker] Audio drain failed (subscription ended): ${message}`);
      }

      const entry = this.userStreams.get(userId);
      if (entry && entry.decoder === decoder) {
        this.userStreams.delete(userId);
      }

      // detach() ignores a stale decoder, so an old release cannot detach the
      // subscription that replaced it.
      sink.detach(decoder);
    };

    decoder.once('end', releaseSubscription);
    decoder.once('close', releaseSubscription);
    decoder.once('error', releaseSubscription);

    opusStream.on('end', () => {
      console.log(
        `[VoiceWorker] Opus stream ended for user ${userId} (will re-subscribe on next speech)`
      );

      if (this.options.liveTranscription) {
        this.options.liveTranscription.closeStreamForUser(userId);
      }
    });

    this.userStreams.set(userId, {
      filePath,
      sink,
      decoder,
      drain,
      userId,
      startedAt: Date.now(),
    });
  }

  stop(): Promise<StopResult> {
    // Synchronous transition: no await before this flag is set.
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.doStop();
    return this.stopPromise;
  }

  private async doStop(): Promise<StopResult> {
    // 1. Stop new packets at the receiver and signal EOF. destroy() would
    //    discard packets that were already accepted, so it is not used here.
    const entries = Array.from(this.userStreams.values());
    for (const entry of entries) {
      entry.drain.begin();
    }

    // 2. Wait for the decoder to consume everything and emit 'end'. A close,
    //    error or timeout is audio loss and must be reported explicitly.
    const DECODER_DRAIN_TIMEOUT_MS = this.options.decoderDrainTimeoutMs ?? 5_000;
    const drainErrors: string[] = [];

    await Promise.all(
      entries.map(async (entry) => {
        await entry.drain.wait(DECODER_DRAIN_TIMEOUT_MS);

        // Only the first caller gets the report; releaseSubscription may have
        // already consumed it when the subscription ended during the session.
        const report = entry.drain.takeReport();
        if (report) {
          const message = `user ${entry.userId}: ${report}`;
          drainErrors.push(message);
          console.error(`[VoiceWorker] Audio drain failed: ${message}`);
        }

        if (!entry.decoder.readableEnded) {
          try { entry.decoder.destroy(); } catch { /* already gone */ }
        }
      }),
    );

    // 3+4. Filler, then WriteStream — and wait for the OS to acknowledge.
    const closeResults = await Promise.allSettled(
      Array.from(this.sinks.values()).map((sink) => sink.close()),
    );
    const writeErrors = Array.from(
      new Set([
        ...this.endedSubscriptionErrors,
        ...drainErrors,
        ...closeResults
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) =>
            result.reason instanceof Error ? result.reason.message : String(result.reason),
          ),
      ]),
    );

    for (const message of writeErrors) {
      console.error(`[VoiceWorker] PCM flush failed: ${message}`);
    }

    // 5. Only now drop the voice connection.
    if (this.connection) {
      this.connection.destroy();
      this.connection = null;
    }

    // Build results from userFirstStart (which tracks ALL users who ever spoke,
    // even if their stream auto-closed due to silence)
    const files: string[] = [];
    const userMap = new Map<string, string>();
    const userStartTimes = new Map<string, number>();

    for (const [userId, info] of this.userFirstStart) {
      files.push(info.filePath);
      userMap.set(info.filePath, userId);
      userStartTimes.set(info.filePath, info.startedAt);
    }

    this.userStreams.clear();
    this.userFirstStart.clear();
    this.sinks.clear();
    this.endedSubscriptionErrors = [];
    this.speaking.clear();

    return {
      files,
      userMap,
      userStartTimes,
      sessionStartedAt: this.sessionStartedAt,
      sessionDir: this.options.outputDir,
      writeErrors,
    };
  }

  getSpeakerCount(): number {
    return this.userStreams.size;
  }

  /**
   * Returns the timestamp (ms) of the last opus packet received from any user,
   * or 0 if no audio has ever been received in this session.
   */
  getLastVoiceActivityAt(): number {
    return this.lastVoiceActivityAt;
  }

  /**
   * Returns true if any opus audio has been received during this session.
   */
  hasReceivedAudio(): boolean {
    return this.lastVoiceActivityAt > 0;
  }
}