# R2 publication: versioned objects and stable manifest

This document describes how a session is published to S3-compatible storage
(Cloudflare R2) and how the Discord delivery resolves links.

## Layout

Every upload is a **publication** with a fresh `publicationId`:

```
recordings/<meeting>/<YYYY-MM-DD>/<guild>_<channel>_<timestamp>/
  _objects/<publicationId>/
    segments/gen-<id>/recording-001.wav
    transcript.txt
    transcript.srt
    metadata.json
    summary.md
    audio-parts.txt
  session.manifest.json          <- stable pointer, replaced last
```

- Object keys are immutable: a new publication never overwrites keys of a
  previous one.
- The stable manifest (`session.manifest.json`) is the publication point. It is
  uploaded only after every part and document has been streamed, hashed and
  verified.
- If the manifest upload fails, the previous manifest still points to the
  previous publication. Objects of the failed attempt are orphans and are not
  deleted automatically (no remote garbage collection in this release).

## Remote manifest (schema v1)

```json
{
  "schemaVersion": 1,
  "publicationId": "pub-...",
  "generatedAt": "<iso>",
  "session": { "dirName": "...", "generation": "gen-...", "legacy": false },
  "files": [
    {
      "logical": "segments/gen-.../recording-001.wav",
      "key": "recordings/.../_objects/pub-.../segments/gen-.../recording-001.wav",
      "bytes": 345600044,
      "contentType": "audio/wav",
      "sha256": "..."
    }
  ],
  "parts": [
    {
      "index": 0,
      "logical": "segments/gen-.../recording-001.wav",
      "key": "recordings/.../_objects/pub-.../segments/gen-.../recording-001.wav",
      "startMs": 0,
      "durationMs": 1800000,
      "sha256": "..."
    }
  ]
}
```

The local `session.manifest.json` (schema v2) is **not** uploaded; it remains a
local artifact. The remote file uses the same name at the stable key, but a
different schema.

## Integrity

- Each audio part is hashed on the exact bytes handed to the SDK, through a
  hash transform in the same pipeline.
- A mismatch aborts the publication, logs the orphan key, and does not touch
  any previously published object.
- Paths are validated before the first PUT: absolute paths, drive letters, UNC,
  `..`, backslashes and symlinks are rejected.

## Legacy sessions

Sessions with `recording.wav` and no v2 manifest are uploaded as before: the
single `recording.wav` plus documents, under a publication prefix, with a
stable manifest listing them. No `segments/` content is published without a
manifest.

A directory containing both a v2 manifest and `recording.wav` is ambiguous and
is refused before any write or upload. Resolve it manually; nothing is deleted.

## Enabling R2 in a deployment

R2 is optional and was **not configured** in the last production check.

1. Set `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`
   (and `R2_PUBLIC_URL` if you want public links).
2. Restart the bot.
3. Confirm the startup health check reports R2 as configured (`HeadBucket`).
4. Record a short test session and verify:
   - `session.manifest.json` exists at the stable key;
   - every `parts[].key` exists and its body matches `sha256`;
   - Discord posted one message per block of links and the manifest link.
5. This validation requires real credentials and is a deploy step, not part of
   the automated tests.

## Partial Discord delivery

Audio links are sent as multiple messages of at most 1900 characters. The
delivery status is written to `delivery-status.json`:

- `not-applicable`: no audio;
- `not-attempted`: audio exists but there is no destination or no public base;
- `complete`: every message was sent;
- `partial`: at least one message failed after one retry.

`partial` is never reported as complete. The recording remains on the server
and the manifest is still the canonical index.
