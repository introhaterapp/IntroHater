/**
 * Canonical microcopy (SPEC v2 section 5). The five hard moments
 * use this wording; do not paraphrase. Dynamic slots (counts,
 * times, service names) are filled by the builders here, and only
 * here, so the strings stay reviewable in one place.
 */
import { fmtTime } from '../debrid/parse.ts';

export const COPY_A_NO_ADDON =
  "No stream addon connected. IntroHater only tracks skip timestamps, it doesn't host or index video. You can play anything already in your debrid cloud, or paste any Stremio-compatible stream addon URL to find streams in-app.";
export const COPY_A_ACTIONS = ['Paste addon URL', 'Check my cloud instead'] as const;

export function copyBNoStreams(introAt: string | null, creditsAt: string | null): string {
  const parts: string[] = [];
  if (introAt) parts.push('Intro ' + introAt);
  if (creditsAt) parts.push('Credits ' + creditsAt);
  const detail = parts.length ? ` (${parts.join(', ')})` : '';
  return `Skip data ready · No streams found. We have timestamps for this episode${detail}, but neither your debrid cloud nor your connected addon returned a stream.`;
}
export const COPY_B_ACTIONS = ['Try another addon', 'Refresh', 'View skip times'] as const;

export function copyCUnplayable(count: number): string {
  return `Streams found, but your browser can't play them. All ${count} results use MKV/HEVC or surround audio that browsers drop or fail to decode. Copy the direct stream link to play it in VLC, mpv, or IINA (without auto-skip).`;
}
export const COPY_C_ACTIONS = (count: number) =>
  ['Copy direct stream link', `Show all ${count} streams anyway`] as const;

export function copyDCaching(input: {
  service: string;
  pct: number | null;
  speed: string | null;
  eta: string | null;
}): string {
  if (input.pct === null) {
    return `Waiting for peers on ${input.service}...`;
  }
  const bits = [`${input.service} is caching this episode.`, `${Math.round(input.pct)}%`];
  if (input.speed) bits.push(input.speed);
  if (input.eta) bits.push(`~${input.eta} left`);
  return (
    bits.join(' · ') +
    '. Your debrid service is downloading this file to your private cloud. It stays cached there for instant playback next time.'
  );
}
export const COPY_D_ACTIONS = ['Notify me when ready', 'Pick a cached stream instead'] as const;

export const COPY_E_TITLE = 'Auto-skip off · Length mismatch';

export function copyEExpanded(input: {
  fileDurationSec: number;
  referenceDurationSec: number;
}): string {
  const delta = input.fileDurationSec - input.referenceDurationSec;
  const sign = delta >= 0 ? '+' : '-';
  return (
    `Skipped auto-skip to protect your spot. This file is ${fmtTime(input.fileDurationSec)}; ` +
    `our skip data expects ${fmtTime(input.referenceDurationSec)} (${sign}${fmtTime(Math.abs(delta))}). ` +
    'A different cut or cold open could jump you past real scenes, so we held back.'
  );
}
export const COPY_E_ACTIONS = (atSec: number) =>
  [`Skip manually at ${fmtTime(atSec)}`, 'Hide for this episode'] as const;

export function skipToastText(label: string): string {
  return `${label} skipped · Undo`;
}

export function skipPromptText(label: string, atSec: number): string {
  return `Skip ${label.toLowerCase()}? ~${fmtTime(atSec)}`;
}

/** The one-line key reassurance shown at connect time (section 4). */
export const KEY_STORAGE_NOTE = 'Keys live in browser storage only and never leave the device.';
