/**
 * Player-local storage, web surface: the user's provider
 * preference and player prefs in this browser's local storage.
 *
 * On the web surface no debrid key is ever collected (SPEC v2
 * sections 3 and 11: TorBox is gated on their origin allowlist and
 * Real-Debrid does not answer web pages at all), so unlike the
 * extension copy of this module there are no key slots here. The
 * key functions keep the extension's signatures and always report
 * "no key", so the shared shell behaves honestly: cloud features
 * stay empty and the connect panels explain the gate instead of
 * offering a form that could not succeed.
 */
import type { ProviderId } from './providers';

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

/** Web surface: no key can be connected here, by design. */
export async function loadDebridKey(_provider: ProviderId): Promise<string> {
  return '';
}

/** Web surface: nothing to save; keys are never collected on the web. */
export async function saveDebridKey(_provider: ProviderId, _key: string): Promise<void> {
  /* intentionally empty */
}

/** Web surface: nothing stored, nothing to forget. */
export async function forgetDebridKey(_provider: ProviderId): Promise<void> {
  /* intentionally empty */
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
