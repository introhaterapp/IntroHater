---
name: Bug report
about: Something doesn't work the way it should
title: ''
labels: bug
assignees: ''
---

## Before you file — known limitations (not bugs)

Some things cannot work, no matter what we change. Please check yours isn't one
of these — if it is, there's no fix to make, and the issue will be closed as
"known limitation":

- **MKV files on Android TV / Fire Stick play without auto-skip.** Byte-range
  cutting doesn't work for MKV in those players. Pick the **📺 Direct** stream
  for those files (plays normally, no skip) — or use an MP4 source.
- **Videos TorBox converts for web playback play without auto-skip.**
  Converted (transcoded) streams can't be cut. Videos TorBox serves as direct
  files skip normally.
- **Streams served through a proxy or a self-hosted setup that rewrites URLs**
  may not be skippable if the file isn't directly reachable.
- **No skip exists for an episode yet.** If nobody has contributed times for
  that episode and no other source has them, the stream plays in full. You can
  add the times yourself on the Contribute page — that's how the database grows.

## What happened?

<!-- What did you do, and what went wrong? Plain words are fine. -->

## What did you expect to happen?

## Where were you watching?

- Device (e.g. Windows PC, Android phone, Fire Stick):
- Stremio version (if you know it):
- Debrid service (Real-Debrid / TorBox / Premiumize / AllDebrid):
- Which stream did you pick? (🎯 Skip / 📺 Direct / a normal stream)
- Show and episode (if it's about one title):

## Anything else?

<!-- Screenshots or the exact error message help a lot. Never paste your
debrid API key — it is private, like a password. -->
