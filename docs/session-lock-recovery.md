# Session lock: manual recovery

OpenRecapper takes an exclusive lock per session directory at
`<sessionDir>/.lock`. Generation and R2 upload both run under it.

The lock is **fail-closed**: a pre-existing `.lock` is never removed or renamed
automatically, not even when the recorded PID looks dead. PID reuse and stale
reads make automatic recovery racy, so a stuck lock requires an explicit
manual procedure.

## Symptoms

A log line like:

```
Session is locked (<sessionDir>/.lock): pid 1234 on host, since <iso>,
reason "wav-segments", token <hex>. Recovery is manual: see docs/session-lock-recovery.md.
```

Uploads and re-generation of that session stop until the lock is cleared.

## Procedure

1. **Stop the service** that runs the bot (container or systemd unit) and
   confirm no OpenRecapper process can start in parallel — including the
   watchdog task, if it is enabled.
2. **Preserve the evidence.** Copy `.lock/owner.json` to a safe place and record
   session path, token, PID, hostname, `startedAt`, `heartbeatAt` and reason.
3. **Confirm the owner is not active.** Do not trust heartbeat age or a
   recyclable PID alone. Check the process table on the recorded host.
4. **Quarantine, do not delete.** Rename `.lock` to a unique name:
   `mv .lock .lock.quarantine-<timestamp>`. Keep the contents until you are sure
   they are not needed.
5. **Retry** the operation. If the lock reappears immediately, the owner is
   still running somewhere (another machine sharing the volume, or a second
   container).
6. Keep the quarantine directory until the incident is closed.

## Rules

- No startup script may clear a lock automatically.
- Do not delete `owner.json` in place.
- Different hostname means the volume may be shared with a live machine; stop
  that machine before touching the lock.
- A corrupt `owner.json` is also a manual case: the lock still blocks, by design.
