/**
 * Shared shapes between the v2 player shell (App) and its views.
 */
import type { FileRow } from '../lib/debrid/providers';
import type { ContinueEntry } from '../lib/player/state';

export interface PlayTarget {
  imdbId: string;
  season: number;
  episode: number;
  showTitle: string;
  poster: string | null;
  year?: string | null;
}

export function videoIdOf(t: PlayTarget): string {
  return `${t.imdbId}:${t.season}:${t.episode}`;
}

/** A cloud file matched to a catalog episode during the background scan. */
export interface CloudMatch {
  videoId: string;
  imdbId: string;
  season: number;
  episode: number;
  showTitle: string;
  poster: string | null;
  row: FileRow;
  filePath: string;
}

export interface PlayerApi {
  openShow: (imdbId: string) => void;
  playEpisode: (target: PlayTarget, opts?: { seekTo?: number }) => void;
  openPicker: (target: PlayTarget) => void;
  playContinue: (entry: ContinueEntry) => void;
  playCloudRow: (row: FileRow) => void;
  playLocalFile: (file: File) => void;
  refreshCloud: () => void;
}
