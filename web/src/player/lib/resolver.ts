/**
 * Web-player shim for the extension's lib/resolver module.
 *
 * The shared player core imports only the FetchFn type from the
 * resolver; the resolver's own identity-resolution logic belongs to
 * the extension's site engine and is not part of the web player.
 */

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
