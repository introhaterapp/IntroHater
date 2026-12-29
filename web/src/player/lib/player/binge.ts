/**
 * Binge preload state machine (SPEC v2 section 13).
 *
 * States: IDLE, ARMED, RESOLVING, PROBING, READY, SWITCHING,
 * PLAYING, plus FAILED and CANCELLED. A generation token
 * increments on every episode change and aborts all in-flight
 * preload work; late results carrying an old token are dropped
 * silently. Preload fetches headers and metadata only, resolves
 * late by design, and never adds uncached content on speculation
 * (the resolver the caller injects enforces the provider rules;
 * this machine enforces the timing ones).
 */

export type BingeState =
  | 'IDLE'
  | 'ARMED'
  | 'RESOLVING'
  | 'PROBING'
  | 'READY'
  | 'SWITCHING'
  | 'PLAYING'
  | 'FAILED'
  | 'CANCELLED';

export interface PreloadedEpisode {
  /** Keep the fallback ladder with a pre-resolved link. */
  pick?: {
    entry: import('./ranker').RankedCandidate;
    ranked: import('./ranker').RankedCandidate[];
  };
  url: string;
  name: string;
  /** When the URL was resolved; links expire (TorBox about 3h). */
  resolvedAt: number;
  /** Safe lifetime of the resolved link in ms. */
  linkLifetimeMs: number;
}

export interface BingeDeps {
  /** Resolve and probe the next episode. Must honor the generation token. */
  resolveNext: (generation: number) => Promise<PreloadedEpisode | null>;
  onState?: (state: BingeState) => void;
  now?: () => number;
}

export const ARM_REMAINING_SEC = 180;
export const ARM_BEFORE_CREDITS_SEC = 60;
export const MIN_BUFFER_SEC = 60;

export class BingeMachine {
  state: BingeState = 'IDLE';
  generation = 0;
  private preloaded: PreloadedEpisode | null = null;
  private countdownCancelled = false;
  failReason: string | null = null;
  /** Set when a provider rate limit stops preloading until a time. */
  pausedUntil = 0;
  private deps: BingeDeps;

  constructor(deps: BingeDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private set(state: BingeState): void {
    this.state = state;
    if (this.deps.onState) this.deps.onState(state);
  }

  /** Every episode change invalidates in-flight preload work. */
  episodeChanged(): void {
    this.generation++;
    this.preloaded = null;
    this.countdownCancelled = false;
    this.failReason = null;
    this.set('IDLE');
  }

  cancel(): void {
    this.generation++;
    this.preloaded = null;
    this.set('CANCELLED');
  }

  /**
   * Called on timeupdate. Arms when the earlier of 180s remaining
   * or 60s before the credits segment arrives, and only while the
   * current buffer is healthy. Returns true when a resolve kicked
   * off.
   */
  tick(input: {
    remainingSec: number | null;
    secBeforeCredits: number | null;
    bufferedSec: number;
    bufferedToEnd: boolean;
    hasNext: boolean;
  }): boolean {
    if (!input.hasNext) return false;
    if (this.state !== 'IDLE' && this.state !== 'ARMED') return false;
    if (this.now() < this.pausedUntil) return false;
    const nearEnd =
      (input.remainingSec !== null && input.remainingSec <= ARM_REMAINING_SEC) ||
      (input.secBeforeCredits !== null && input.secBeforeCredits <= ARM_BEFORE_CREDITS_SEC);
    if (!nearEnd) return false;
    const bufferHealthy = input.bufferedToEnd || input.bufferedSec >= MIN_BUFFER_SEC;
    if (!bufferHealthy) return false;
    if (this.state === 'IDLE') this.set('ARMED');
    void this.startResolve();
    return true;
  }

  /** Seeking into the credits jumps straight to resolving. */
  seekIntoCredits(): void {
    if (this.state === 'IDLE' || this.state === 'ARMED') {
      void this.startResolve();
    }
  }

  /** Seeking back keeps READY but cancels the end-of-episode countdown. */
  seekBack(): void {
    if (this.state === 'READY' || this.state === 'ARMED') {
      this.countdownCancelled = true;
    }
  }

  get countdownActive(): boolean {
    return !this.countdownCancelled;
  }

  private async startResolve(): Promise<void> {
    const gen = this.generation;
    this.set('RESOLVING');
    let result: PreloadedEpisode | null = null;
    try {
      result = await this.deps.resolveNext(gen);
    } catch {
      result = null;
    }
    if (gen !== this.generation) return; // stale: dropped silently
    if (!result) {
      this.failReason = 'no-stream';
      this.set('FAILED');
      return;
    }
    this.preloaded = result;
    this.set('READY');
  }

  /** The probed, resolved next episode when one is waiting. */
  peekReady(): PreloadedEpisode | null {
    return this.state === 'READY' ? this.preloaded : null;
  }

  /** A READY entry older than its link's safe lifetime must be re-resolved before use. */
  readyIsStale(): boolean {
    if (!this.preloaded) return false;
    return this.now() - this.preloaded.resolvedAt > this.preloaded.linkLifetimeMs;
  }

  /**
   * Take the preloaded episode for the switch. Returns null when
   * nothing usable is waiting (stale entries are dropped and must
   * be re-resolved by the caller).
   */
  takeForSwitch(): PreloadedEpisode | null {
    if (this.state !== 'READY' || !this.preloaded) return null;
    if (this.readyIsStale()) {
      this.preloaded = null;
      this.set('IDLE');
      return null;
    }
    const out = this.preloaded;
    this.set('SWITCHING');
    return out;
  }

  markPlaying(): void {
    this.preloaded = null;
    this.countdownCancelled = false;
    this.set('PLAYING');
  }

  /** A provider 429 stops preloading for that provider until the time passes. */
  noteRateLimited(retryAfterSec: number): void {
    this.pausedUntil = this.now() + Math.max(1, retryAfterSec) * 1000;
    if (this.state === 'RESOLVING' || this.state === 'ARMED') {
      this.failReason = 'rate-limited';
      this.set('FAILED');
    }
  }
}
