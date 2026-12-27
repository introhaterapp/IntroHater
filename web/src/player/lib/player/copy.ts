/**
 * Canonical microcopy (SPEC v2 section 5). The five hard moments
 * use this wording; do not paraphrase. Dynamic slots (counts,
 * times, service names) are filled by the builders here, and only
 * here, so the strings stay reviewable in one place.
 */
import { fmtTime } from '../debrid/parse.ts';

export const COPY_A_NO_ADDON =
  "No stream addon connected. IntroHater only tracks skip timestamps: it doesn't host or index video. To find streams here, connect a debrid account or paste any Stremio-compatible stream addon URL. Anything already in your debrid cloud plays without either.";
export const COPY_A_ACTIONS = ['Paste addon URL', 'Check my cloud instead'] as const;

/**
 * No-streams panel. The timing claim is made only when live
 * timings were actually loaded for this episode, and the panel
 * names the sources that were really checked: a cloud that is not
 * connected was not checked, and the text must not pretend it was.
 */
export function copyBNoStreams(args: {
  introLen: string | null;
  creditsLen: string | null;
  live: boolean;
  checked: string;
}): string {
  const parts: string[] = [];
  if (args.introLen) parts.push('Intro ' + args.introLen);
  if (args.creditsLen) parts.push('Credits ' + args.creditsLen);
  const detail = parts.length ? ` (${parts.join(', ')})` : '';
  const timing = args.live
    ? `We have live timings for this episode${detail}`
    : 'We have no live timings for this episode yet';
  return `${timing}, but no stream came back. Checked: ${args.checked}.`;
}
export const COPY_B_ACTIONS = ['Add an addon', 'Retry', 'View skip times'] as const;

const FORMAT_KINDS = ['container', 'no-video', 'no-audio', 'media-error'];
const ACCESS_KINDS = ['resolve-timeout', 'metadata-timeout', 'first-frame', 'unknown', 'declined'];

/**
 * Unplayable panel, split by the failures that actually happened.
 * Format failures are a decode problem; timeouts and refused
 * resolves are an access problem (expired link, provider refusing)
 * and must not be blamed on codecs.
 */
export function copyCUnplayable(count: number, kinds: string[]): string {
  const format = kinds.some((k) => FORMAT_KINDS.includes(k));
  const access = kinds.some((k) => ACCESS_KINDS.includes(k));
  const band = kinds.includes('duration-band');
  if (band && !format && !access) {
    return `Streams found, but none matched this episode's expected length, so all ${count} were set aside as likely wrong cuts. Show them anyway to pick one yourself.`;
  }
  if (format && access) {
    return `Streams found, but none would play. Some use formats browsers can't decode (MKV/HEVC, surround audio); others would not start at all, which usually means an expired link or a provider refusing the connection. Copy a direct link to play it in VLC, mpv, or IINA (without auto-skip), or show the streams and pick one yourself.`;
  }
  if (access) {
    return `Streams found, but none of them would start. The links may have expired, or the provider may be refusing the connection. Trying again in a bit, or reconnecting your addon or cloud account, usually fixes this.`;
  }
  return `Streams found, but your browser can't play them. All ${count} results use MKV/HEVC or surround audio that browsers drop or fail to decode. Copy the direct stream link to play it in VLC, mpv, or IINA (without auto-skip).`;
}
export const COPY_C_ACTIONS = (count: number) =>
  ['Copy direct stream link', `Show all ${count} streams anyway`] as const;
export const COPY_C_LINK_WARNING =
  'A copied stream link can carry access to your debrid account, and it can expire. Keep it to yourself.';

export function copyDCaching(input: {
  service: string;
  pct: number | null;
  speed: string | null;
  eta: string | null;
}): string {
  if (input.pct === null) {
    return `Waiting for ${input.service} to report progress...`;
  }
  const bits = [`${input.service} is caching this episode.`, `${Math.round(input.pct)}%`];
  if (input.speed) bits.push(input.speed);
  if (input.eta) bits.push(`~${input.eta} left`);
  return bits.join(' · ') + '. Your debrid service is downloading this file to your private cloud. When it finishes, it plays from there.';
}
export const COPY_D_ACTIONS = ['Notify me when ready', 'Pick a cached stream instead'] as const;

export const COPY_E_TITLE = 'Lengths differ. Auto-skip paused.';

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
  return `${label} skipped`;
}

export function skipPromptText(label: string, atSec: number): string {
  return `Skip ${label.toLowerCase()}? ~${fmtTime(atSec)}`;
}

/**
 * The one-line key reassurance shown at connect time (section 4).
 * Wording verified against the actual flows: the key is stored
 * only in this browser's storage, it is sent only to the provider
 * it belongs to (that is what logging in means), and it is never
 * sent to an IntroHater server.
 */
export const KEY_STORAGE_NOTE =
  'Your key is stored only in this browser, is sent only to your provider to log in, and never touches IntroHater servers.';
