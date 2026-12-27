/**
 * Segment shapes shared with the extension's lib/types module.
 * Only the pieces the web player's API client needs live here.
 */

export type SegmentType = 'Intro' | 'Recap' | 'Credits' | 'Outro' | 'Preview';

export interface Segment {
  start: number;
  end: number;
  type: SegmentType;
  label: string;
  votes: number;
  verified: boolean;
  /** Duration of the file the timing was taken from, when the API reports it. */
  referenceDuration?: number | null;
}
