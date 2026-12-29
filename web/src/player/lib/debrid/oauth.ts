/*
 * TorBox OAuth client for the IntroHater web player.
 *
 * Implements TorBox's published OAuth 2.0 surface (see their
 * authentication docs and the authorization server metadata at
 * https://api.torbox.app/.well-known/oauth-authorization-server):
 *
 *   - Dynamic client registration, RFC 7591: POST /register
 *   - Authorization code flow: GET /authorize (top level redirect)
 *   - PKCE with S256 is REQUIRED by their server, not optional
 *   - Token exchange: POST /token, public client (auth method "none")
 *   - The issued access token IS the user's TorBox API key. There is
 *     no refresh token and it does not expire.
 *
 * The token is stored in localStorage only, under one key, and is only
 * ever sent to TorBox's own endpoints. Nothing here talks to any
 * IntroHater server.
 *
 * All network and storage access is injectable so the module can be
 * unit tested in Node against stubbed transports.
 */

import { requestSignal } from '../resolver';

export interface OAuthEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}

export const TORBOX_ISSUER = 'https://api.torbox.app';

export const DEFAULT_ENDPOINTS: OAuthEndpoints = {
  issuer: TORBOX_ISSUER + '/',
  authorizationEndpoint: TORBOX_ISSUER + '/authorize',
  tokenEndpoint: TORBOX_ISSUER + '/token',
  registrationEndpoint: TORBOX_ISSUER + '/register',
};

export const METADATA_URL =
  TORBOX_ISSUER + '/.well-known/oauth-authorization-server';

const LS_CLIENT_ID = 'ih.tb.oauth.client_id';
const LS_REDIRECT_URI = 'ih.tb.oauth.redirect_uri';
const LS_TOKEN = 'ih.tb.oauth.token';
const SS_PENDING = 'ih.tb.oauth.pending';

/** The localStorage key the OAuth token lives under (see store.ts). */
export const TB_TOKEN_STORAGE_KEY = LS_TOKEN;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type FetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface OAuthDeps {
  fetchFn?: FetchFn;
  storage?: KeyValueStorage;
  session?: KeyValueStorage;
  randomBytes?: (n: number) => Uint8Array;
  sha256?: (data: Uint8Array) => Promise<Uint8Array>;
  endpoints?: OAuthEndpoints;
}

function defaultStorage(): KeyValueStorage {
  return window.localStorage;
}

function defaultSession(): KeyValueStorage {
  return window.sessionStorage;
}

function defaultRandomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  window.crypto.getRandomValues(out);
  return out;
}

async function defaultSha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await window.crypto.subtle.digest('SHA-256', data as BufferSource);
  return new Uint8Array(digest);
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  if (typeof btoa === 'function') {
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // Node fallback, reached only outside a browser.
  const buf = (globalThis as { Buffer?: { from(a: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (buf) {
    return buf.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  throw new Error('No base64 encoder is available in this environment.');
}

const VERIFIER_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

/** RFC 7636 code verifier: 43 to 128 chars from the unreserved set. */
export function generateCodeVerifier(
  randomBytes: (n: number) => Uint8Array = defaultRandomBytes,
): string {
  const bytes = randomBytes(64);
  let out = '';
  bytes.forEach((b) => {
    out += VERIFIER_ALPHABET[b % VERIFIER_ALPHABET.length];
  });
  return out;
}

export async function codeChallengeFor(
  verifier: string,
  sha256: (data: Uint8Array) => Promise<Uint8Array> = defaultSha256,
): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(verifier));
  return base64UrlEncode(digest);
}

export function generateState(
  randomBytes: (n: number) => Uint8Array = defaultRandomBytes,
): string {
  return base64UrlEncode(randomBytes(24));
}

export interface RegistrationResult {
  clientId: string;
  redirectUris: string[];
  raw: Record<string, unknown>;
}

export class OAuthError extends Error {
  status?: number;
  serverError?: string;
  constructor(message: string, opts?: { status?: number; serverError?: string }) {
    super(message);
    this.name = 'OAuthError';
    this.status = opts?.status;
    this.serverError = opts?.serverError;
  }
}

export class TorBoxOAuthClient {
  private fetchFn: FetchFn;
  private storage: KeyValueStorage;
  private session: KeyValueStorage;
  private randomBytes: (n: number) => Uint8Array;
  private sha256: (data: Uint8Array) => Promise<Uint8Array>;
  readonly endpoints: OAuthEndpoints;

  constructor(deps: OAuthDeps = {}) {
    this.fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    this.storage = deps.storage ?? defaultStorage();
    this.session = deps.session ?? defaultSession();
    this.randomBytes = deps.randomBytes ?? defaultRandomBytes;
    this.sha256 = deps.sha256 ?? defaultSha256;
    this.endpoints = deps.endpoints ?? DEFAULT_ENDPOINTS;
  }

  /** Fetch and map the authorization server metadata document. */
  async discover(): Promise<OAuthEndpoints> {
    const res = await this.fetchFn(METADATA_URL, {
      signal: requestSignal(),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new OAuthError('TorBox OAuth metadata answered HTTP ' + res.status + '.', {
        status: res.status,
      });
    }
    const doc = (await res.json()) as Record<string, string>;
    return {
      issuer: doc.issuer,
      authorizationEndpoint: doc.authorization_endpoint,
      tokenEndpoint: doc.token_endpoint,
      registrationEndpoint: doc.registration_endpoint,
    };
  }

  /**
   * RFC 7591 dynamic client registration. Public client: the token
   * endpoint auth method is "none" and PKCE carries the proof.
   */
  async registerClient(
    redirectUri: string,
    clientName = 'IntroHater',
  ): Promise<RegistrationResult> {
    const body = {
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'web',
    };
    const res = await this.fetchFn(this.endpoints.registrationEndpoint, {
      signal: requestSignal(),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof raw.client_id !== 'string') {
      throw new OAuthError(
        'TorBox client registration failed: ' +
          String(raw.error_description || raw.error || 'HTTP ' + res.status),
        { status: res.status, serverError: String(raw.error || '') },
      );
    }
    this.storage.setItem(LS_CLIENT_ID, raw.client_id);
    this.storage.setItem(LS_REDIRECT_URI, redirectUri);
    return {
      clientId: raw.client_id,
      redirectUris: (raw.redirect_uris as string[]) || [redirectUri],
      raw,
    };
  }

  getClientId(): string | null {
    return this.storage.getItem(LS_CLIENT_ID);
  }

  getRegisteredRedirectUri(): string | null {
    return this.storage.getItem(LS_REDIRECT_URI);
  }

  buildAuthorizeUrl(args: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }): string {
    const u = new URL(this.endpoints.authorizationEndpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', args.clientId);
    u.searchParams.set('redirect_uri', args.redirectUri);
    u.searchParams.set('state', args.state);
    u.searchParams.set('code_challenge', args.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    return u.toString();
  }

  /**
   * Begin the flow: stash the verifier and state, return the URL the
   * page should navigate to. Navigation itself is the caller's job so
   * this stays testable.
   */
  async startAuth(args: { clientId: string; redirectUri: string }): Promise<string> {
    const verifier = generateCodeVerifier(this.randomBytes);
    const challenge = await codeChallengeFor(verifier, this.sha256);
    const state = generateState(this.randomBytes);
    this.session.setItem(
      SS_PENDING,
      JSON.stringify({ verifier, state, redirectUri: args.redirectUri }),
    );
    return this.buildAuthorizeUrl({
      clientId: args.clientId,
      redirectUri: args.redirectUri,
      state,
      codeChallenge: challenge,
    });
  }

  /**
   * Finish the flow from the redirect back. Exchanges the code at the
   * token endpoint as a form encoded POST with no Authorization
   * header (public client), which also keeps the request CORS simple.
   * On success the token (the user's API key) is stored in
   * localStorage and returned.
   */
  async handleCallback(callbackUrl: string, clientId: string): Promise<string> {
    const url = new URL(callbackUrl);
    const serverError = url.searchParams.get('error');
    if (serverError) {
      throw new OAuthError(
        'TorBox authorization returned an error: ' +
          serverError +
          ' ' +
          (url.searchParams.get('error_description') || ''),
        { serverError },
      );
    }
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code) {
      throw new OAuthError('The redirect back from TorBox carried no code.');
    }
    const pendingRaw = this.session.getItem(SS_PENDING);
    if (!pendingRaw) {
      throw new OAuthError('No pending TorBox sign-in was found in this browser tab.');
    }
    const pending = JSON.parse(pendingRaw) as {
      verifier: string;
      state: string;
      redirectUri: string;
    };
    if (state !== pending.state) {
      throw new OAuthError(
        'The state on the redirect back does not match the sign-in this tab started. Refusing to exchange the code.',
      );
    }
    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('redirect_uri', pending.redirectUri);
    form.set('client_id', clientId);
    form.set('code_verifier', pending.verifier);
    const res = await this.fetchFn(this.endpoints.tokenEndpoint, {
      signal: requestSignal(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });
    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof raw.access_token !== 'string') {
      throw new OAuthError(
        'TorBox token exchange failed: ' +
          String(raw.error_description || raw.error || 'HTTP ' + res.status),
        { status: res.status, serverError: String(raw.error || '') },
      );
    }
    this.session.removeItem(SS_PENDING);
    this.storage.setItem(LS_TOKEN, raw.access_token);
    return raw.access_token;
  }

  getToken(): string | null {
    return this.storage.getItem(LS_TOKEN);
  }

  clearToken(): void {
    this.storage.removeItem(LS_TOKEN);
  }
}
