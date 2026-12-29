// In-browser format conversion, the player's last-resort rung.
//
// The conversion engine itself is not part of this public tree.
// This stub keeps the module's API surface so the player builds
// and runs without it: both entry points fail with
// 'engine-missing', which the ladder already treats as a plain
// conversion failure and moves on from. Deployments that carry
// the engine swap the real implementation in at build time (see
// scripts/build-web.mjs).

export interface ConvertProgress {
  /** 0..1, share of the input consumed so far. */
  fraction: number;
}

/**
 * Convert the file at `url` into a playable MP4.
 * Resolves to an object URL for the converted MP4.
 * Throws on any failure; the caller falls through to the ladder.
 *
 * `deadlineAt` is the attempt's absolute first-frame deadline
 * (see convert-policy.ts): every long wait inside the attempt
 * nests inside it, and the conversion fails once it passes.
 */
export async function convertToMp4(
  url: string,
  opts: { onProgress?: (p: ConvertProgress) => void; deadlineAt?: number } = {},
): Promise<string> {
  void url;
  void opts;
  throw new Error('engine-missing');
}

export interface ConvertStreamCallbacks {
  onProgress?: (p: ConvertProgress) => void;
  /** Playback of the converted copy has started. */
  onFirstFrame?: () => void;
  /** The stream failed after playback started. */
  onError?: (e: Error) => void;
  /** Diagnostic stage notes (engine ready, file opened, first
   * packets read), so a stuck conversion says where it stuck. */
  onStage?: (stage: string) => void;
  /** The conversion has finished: every fragment is appended and
   * the element's duration is the real total from here on. */
  onComplete?: () => void;
  /** The attempt's absolute first-frame deadline (see
   * convert-policy.ts). Every long wait before the first frame
   * nests inside it. */
  deadlineAt?: number;
}

export interface ConvertStreamHandle {
  /** Stop the conversion worker and release the media URL. */
  detach(): void;
}

/**
 * Warm the conversion engine (script + WASM) ahead of need, so a
 * conversion attempt does not pay engine startup inside its
 * first-frame budget. Best effort: the stub has no engine, and
 * the real implementation swallows its own failures.
 */
export async function preloadConvertEngine(): Promise<void> {
  /* no engine in this tree */
}

export async function convertToMp4Stream(
  url: string,
  video: HTMLVideoElement,
  opts: ConvertStreamCallbacks = {},
): Promise<ConvertStreamHandle> {
  void url;
  void video;
  void opts;
  throw new Error('engine-missing');
}
