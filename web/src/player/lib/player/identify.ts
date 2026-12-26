/**
 * Automatic episode identification (SPEC v2 section 7).
 *
 * Parse the file name, match title and year against the catalog,
 * sanity-check with runtime when both durations are known, ask
 * only when ambiguous, and remember the answer per folder so one
 * confirmation covers a whole pack.
 */
import { parseFilename } from '../debrid/parse.ts';
import type { ShowResult } from './types.ts';

export interface Identification {
  status: 'matched' | 'ambiguous' | 'none';
  imdbId: string | null;
  season: number | null;
  episode: number | null;
  /** Candidate shows when the match is ambiguous. */
  choices: ShowResult[];
  /** True when a runtime check demoted an otherwise confident match. */
  runtimeDemoted: boolean;
}

function normalizeTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function yearsCompatible(parsedYear: string | null, showYear: string | null): boolean {
  if (!parsedYear || !showYear) return true;
  const first = showYear.match(/(19|20)\d\d/);
  if (!first) return true;
  return Math.abs(parseInt(first[0], 10) - parseInt(parsedYear, 10)) <= 1;
}

function titleScore(parsedTitle: string, show: ShowResult): number {
  const a = normalizeTitle(parsedTitle);
  const b = normalizeTitle(show.title);
  if (!a || !b) return 0;
  if (a === b) return 3;
  if (b.startsWith(a) || a.startsWith(b)) return 2;
  const aWords = new Set(a.split(' '));
  const overlap = b.split(' ').filter((w) => aWords.has(w)).length;
  return overlap >= Math.min(aWords.size, 2) ? 1 : 0;
}

export interface IdentifyInput {
  filename: string;
  /** Search the catalog by title. Injected for tests. */
  search: (q: string) => Promise<ShowResult[]>;
  /** The file's duration, when the probe or element already knows it. */
  fileDurationSec?: number | null;
  /** The episode's expected runtime, when metadata knows it. */
  expectedRuntimeSec?: number | null;
  /** A remembered folder answer (IMDb ID) short-circuits the search. */
  folderMemoryImdbId?: string | null;
}

/** Runtime sanity: a match whose file duration is wildly off the episode runtime is demoted. */
export function runtimePlausible(
  fileDurationSec: number | null | undefined,
  expectedRuntimeSec: number | null | undefined,
): boolean {
  if (!fileDurationSec || !expectedRuntimeSec || expectedRuntimeSec <= 0) return true;
  const ratio = fileDurationSec / expectedRuntimeSec;
  return ratio >= 0.5 && ratio <= 1.8;
}

export async function identifyFile(input: IdentifyInput): Promise<Identification> {
  const parsed = parseFilename(input.filename);
  const season = parsed.season;
  const episode = parsed.episode;
  const none: Identification = {
    status: 'none',
    imdbId: null,
    season,
    episode,
    choices: [],
    runtimeDemoted: false,
  };
  if (season === null || episode === null) {
    // Movies and unparseable names still benefit from a title match.
    if (!parsed.title) return none;
  }

  if (input.folderMemoryImdbId) {
    return {
      status: 'matched',
      imdbId: input.folderMemoryImdbId,
      season,
      episode,
      choices: [],
      runtimeDemoted: false,
    };
  }
  if (!parsed.title) return none;

  let results: ShowResult[] = [];
  try {
    results = await input.search(parsed.title);
  } catch {
    return none;
  }
  const scored = results
    .map((show) => ({ show, score: titleScore(parsed.title, show) }))
    .filter((x) => x.score > 0 && yearsCompatible(parsed.year, x.show.year))
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return none;

  const top = scored[0];
  const tied = scored.filter((x) => x.score === top.score);
  if (tied.length > 1 || top.score < 2) {
    return {
      status: 'ambiguous',
      imdbId: null,
      season,
      episode,
      choices: tied.map((x) => x.show).slice(0, 5),
      runtimeDemoted: false,
    };
  }
  if (!runtimePlausible(input.fileDurationSec, input.expectedRuntimeSec)) {
    return {
      status: 'ambiguous',
      imdbId: null,
      season,
      episode,
      choices: [top.show],
      runtimeDemoted: true,
    };
  }
  return {
    status: 'matched',
    imdbId: top.show.imdbId,
    season,
    episode,
    choices: [],
    runtimeDemoted: false,
  };
}
