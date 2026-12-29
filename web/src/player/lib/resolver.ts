/**
 * Web-player shim for the extension's lib/resolver module.
 *
 * The shared player core imports only the FetchFn type from the
 * resolver; the resolver's own identity-resolution logic belongs to
 * the extension's site engine and is not part of the web player.
 */

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

// Keep the abort signal alive through response.json()/text(). A
// timeout cleared on receipt of headers leaves a stalled body unbounded.
export function requestSignal(ms = 15_000): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
