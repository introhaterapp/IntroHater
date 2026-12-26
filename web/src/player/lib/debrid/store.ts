/**
 * Player-local storage, web surface: the user's provider
 * preference and player prefs in this browser's local storage.
 *
 * No debrid key is ever typed or collected on this surface. The
 * one credential-shaped value held here is the TorBox OAuth token:
 * it arrives only through TorBox's own OAuth redirect (lib/debrid/
 * oauth.ts), lives in localStorage under that module's key, and is
 * sent only to TorBox's own endpoints from this browser. It never
 * touches an IntroHater server. Real-Debrid cannot connect from a
 * web page at all, so it keeps no slot here.
 */
import type { ProviderId } from './providers';
import { TB_TOKEN_STORAGE_KEY } from './oauth.ts';

export const DEBRID_KEY_PREFIX = 'ihDebridKey.';
export const DEBRID_PROVIDER_KEY = 'ihDebridProvider';
export const PLAYER_AUTOSKIP_KEY = 'ihPlayerAutoskip';

function ls(): Storage | null {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/**
 * The TorBox OAuth token, when the user has connected TorBox.
 * Real-Debrid has no web connection, so it always reports none.
 */
export async function loadDebridKey(provider: ProviderId): Promise<string> {
  if (provider !== 'torbox') return '';
  try {
    return ls()?.getItem(TB_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/**
 * Nothing to save: no key is ever typed on the web. The TorBox
 * token is written by the OAuth flow itself, not through here.
 */
export async function saveDebridKey(_provider: ProviderId, _key: string): Promise<void> {
  /* intentionally empty */
}

/** Forget the TorBox OAuth token (disconnect). Real-Debrid stores nothing. */
export async function forgetDebridKey(provider: ProviderId): Promise<void> {
  if (provider !== 'torbox') return;
  try {
    ls()?.removeItem(TB_TOKEN_STORAGE_KEY);
  } catch {
    /* non-fatal */
  }
}

export async function loadProviderPref(): Promise<ProviderId> {
  try {
    return ls()?.getItem(DEBRID_PROVIDER_KEY) === 'torbox' ? 'torbox' : 'realdebrid';
  } catch {
    return 'realdebrid';
  }
}

export async function saveProviderPref(provider: ProviderId): Promise<void> {
  try {
    ls()?.setItem(DEBRID_PROVIDER_KEY, provider);
  } catch {
    /* non-fatal */
  }
}

export async function loadAutoskipPref(): Promise<boolean> {
  try {
    return ls()?.getItem(PLAYER_AUTOSKIP_KEY) !== 'false';
  } catch {
    return true;
  }
}

export async function saveAutoskipPref(on: boolean): Promise<void> {
  try {
    ls()?.setItem(PLAYER_AUTOSKIP_KEY, on ? 'true' : 'false');
  } catch {
    /* non-fatal */
  }
}
