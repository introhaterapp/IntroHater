// Conversion attempt policy: the one budget set every conversion
// timer answers to, plus the small pure decisions the ladder
// makes around an attempt (whole-file admissibility, pool stop,
// the overlay's short source label).
//
// Before this module existed, the conversion budgets stacked
// serially (two 8s size probes, a 12s engine start, a 12s file
// open, then a fresh 15s first-frame clock that only started
// once the read loop did) and nothing capped the total, so a
// candidate whose every individual timer read "12 to 15s" still
// held the player for 30s and more, behind a log line naming a
// 30s budget that no longer existed anywhere. Now an attempt
// carries ONE absolute deadline: every long wait inside the
// attempt (size probe, engine start, demuxer open, first
// append) nests inside it.
//
// This module is pure (no DOM, no engine) so the arithmetic and
// the predicates are unit-testable. The conversion engine
// implementation keeps its own internal copies of the numeric
// values (it must stay self-contained for the build-time swap);
// the values here are the canonical ones and the two must not
// drift.

/** Total budget for one conversion attempt to produce something
 * playable, in milliseconds. Every pre-playable wait nests
 * inside it. */
export const FIRST_FRAME_BUDGET_MS = 15_000;

// Allow two more budget windows for slow but steadily buffering
// media. Even a trickle cannot hold the ladder indefinitely.
export const DIRECT_HARD_CAP_MS = 3 * FIRST_FRAME_BUDGET_MS;

// Give an attached MediaSource a final updateend turn for arm103's
// append settle, but a missing event must never hold the ladder.
export const APPEND_SETTLE_MS = 250;

export function directExpired(start: number, lastGrowth: number, now: number, playable: boolean): boolean {
  return !playable && (now >= start + DIRECT_HARD_CAP_MS || now >= lastGrowth + FIRST_FRAME_BUDGET_MS);
}

/** Only count contiguous media at the playhead. Use the end timestamp
 * as a high-water mark so a backwards seek cannot manufacture growth. */
export function bufferedEndAt(ranges: TimeRanges, time: number): number {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= time && ranges.end(i) > time) return ranges.end(i);
  }
  return 0;
}

/** Cap on the demuxer-open share of the attempt budget. The open
 * also dies with the attempt deadline, whichever comes first. */
export const OPEN_DEADLINE_CAP_MS = 10_000;

/** Whole-file path stall watchdog: no block landed for this long
 * means the read is dead. (Was 30s, which let a trickling
 * conversion sit effectively forever.) */
export const WHOLE_FILE_STALL_MS = 12_000;

/** Streaming stall watchdog before the first frame. */
export const STREAM_STALL_PRE_START_MS = 12_000;

/** Streaming stall watchdog once playback has started: the
 * generous rule, unchanged. */
export const STREAM_STALL_POST_START_MS = 30_000;

/** Per-block-read abort inside the engine. */
export const BLOCK_READ_TIMEOUT_MS = 20_000;

/** Cap on a single size-probe request (HEAD or range). The probe
 * as a whole is also bounded by the attempt deadline. */
export const SIZE_PROBE_TIMEOUT_MS = 8_000;

/** The absolute deadline for an attempt that starts at `startedAt`. */
export function attemptDeadlineAt(startedAt: number): number {
  return startedAt + FIRST_FRAME_BUDGET_MS;
}

/** Milliseconds left before `deadlineAt`, floored at 0. */
export function msRemaining(deadlineAt: number, now: number): number {
  return Math.max(0, deadlineAt - now);
}

/** How long a single wait of nominal length `capMs` may actually
 * run inside an attempt: the cap, or what is left of the attempt
 * budget, whichever is smaller. Without a deadline, the cap. */
export function nestedTimeoutMs(capMs: number, deadlineAt: number | undefined, now: number): number {
  if (deadlineAt === undefined) return capMs;
  return Math.min(capMs, msRemaining(deadlineAt, now));
}

/** The demuxer-open budget inside an attempt: the open cap, or
 * what is left of the attempt budget, whichever is smaller.
 * Without a deadline, the cap. */
export function openDeadlineMs(deadlineAt: number | undefined, now: number): number {
  return nestedTimeoutMs(OPEN_DEADLINE_CAP_MS, deadlineAt, now);
}

/**
 * Has the first-frame deadline expired? Only meaningful while no
 * first fragment has appended; once one has, the attempt has
 * produced something playable and the deadline is satisfied
 * permanently.
 */
export function firstFrameExpired(deadlineAt: number, now: number, firstAppendDone: boolean): boolean {
  return !firstAppendDone && now >= deadlineAt;
}

/**
 * The append-race settle: when the deadline fires, the read loop
 * first lets the in-flight SourceBuffer append chain settle and
 * re-checks. An append that lands in that window satisfies the
 * deadline, so the attempt must NOT be reported as a first-frame
 * timeout. Returns true when the attempt may continue.
 */
export function appendSettleSatisfies(firstAppendDoneAfterSettle: boolean): boolean {
  return firstAppendDoneAfterSettle;
}

/** The user-facing line for a first-frame timeout, generated from
 * the budget constant so the copy can never again name a budget
 * that does not exist. */
export function nothingPlayableMessage(): string {
  return (
    Math.round(FIRST_FRAME_BUDGET_MS / 1000) +
    ' seconds passed with nothing playable from the conversion, moving on'
  );
}

/**
 * Whole-file conversion admissibility: it may only be entered
 * when no streaming attempt for the target has produced playable
 * media. Once a stream has played, converting a whole file
 * against the same element can only clobber a working picture.
 */
export function canEnterWholeFile(streamPlayable: boolean): boolean {
  return !streamPlayable;
}

/** The conversion pool stops with success the moment any attempt
 * has produced playable media for the target. */
export function poolShouldStop(streamPlayable: boolean): boolean {
  return streamPlayable;
}

/**
 * Short source label for the overlay: the release group plus the
 * resolution token, e.g. "Erai-raws · 1080p", "OMDA · 480p".
 * Release filenames carry the group either bracketed at the
 * front ("[Erai-raws] Bleach - 169 [1080p ...]") or trailing
 * after the last dash ("... (480p x264 AAC) [rich_jc].mkv" style
 * groups differ; the common scene form is "Title.2024.1080p...
 * -GROUP"). Falls back to a trimmed filename stem when neither
 * shape parses, so the overlay never shows a raw mid-word slice.
 */
export function sourceLabel(filename: string): string {
  const base = filename.replace(/\.(mkv|mp4|avi|wmv|m4v|ts|webm)$/i, '');
  let group: string | null = null;
  const bracket = base.match(/^\[([^\]]{1,40})\]/);
  if (bracket) {
    group = bracket[1].trim();
  } else {
    const dash = base.match(/-([A-Za-z0-9]{2,24})$/);
    if (dash) group = dash[1];
  }
  const res = base.match(/\b(2160p|1440p|1080p|720p|576p|540p|480p|360p|4k|uhd)\b/i);
  const resText = res ? (res[1].toLowerCase() === '4k' || res[1].toLowerCase() === 'uhd' ? '4K' : res[1].toLowerCase()) : null;
  // A name ending in "-1080p" parses the token as both the
  // trailing group and the resolution; it is the resolution.
  if (group && resText && group.toLowerCase() === resText.toLowerCase()) group = null;
  if (group && resText) return group + ' · ' + resText;
  if (group) return group;
  if (resText) return resText;
  const stem = base.replace(/^[[(][^\])]*[\])]\s*/g, '').trim();
  return stem.length > 28 ? stem.slice(0, 27).trimEnd() + '…' : stem;
}
