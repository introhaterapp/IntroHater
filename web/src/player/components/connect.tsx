/**
 * Debrid connection, web surface (SPEC v2 sections 3 and 11).
 *
 * TorBox connects for real from this page: its REST data plane is
 * origin-allowlisted, but its OAuth server and MCP endpoint answer
 * any origin, so the connect runs the OAuth authorization-code
 * flow (lib/debrid/oauth.ts) and every TorBox call rides MCP
 * (lib/debrid/providers.ts). The token the flow returns is the
 * user's TorBox API key; it is stored only in this browser's local
 * storage and is sent only to TorBox's own endpoints. It never
 * touches an IntroHater server.
 *
 * Real-Debrid's API answers only its own origin, so it still
 * cannot be connected from a web page: its panel stays gated and
 * points at the extension, where it connects today.
 *
 * The hook keeps the extension connect hook's interface, so the
 * shared shell (App, SettingsPanel, ConnectModal) is unchanged.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { ProviderId } from '../lib/debrid/providers';
import { tbTestKey } from '../lib/debrid/providers';
import { McpAuthError } from '../lib/debrid/mcp';
import {
  DEBRID_PROVIDER_KEY,
  forgetDebridKey,
  loadDebridKey,
  loadProviderPref,
  saveProviderPref,
} from '../lib/debrid/store';
import { TorBoxOAuthClient } from '../lib/debrid/oauth.ts';

export interface Status {
  msg: string;
  kind?: 'err' | 'ok';
}
export const EMPTY_STATUS: Status = { msg: '' };

export function StatusLine({ status }: { status: Status }) {
  if (!status.msg) return null;
  return (
    <p className={'status' + (status.kind ? ' ' + status.kind : '')} role="status" aria-live="polite">
      {status.msg}
    </p>
  );
}

export interface DebridConnect {
  provider: ProviderId;
  /** The TorBox OAuth token when connected; empty otherwise. */
  key: string;
  connected: boolean;
  accountLabel: string;
  panel: ComponentChildren;
  refresh: () => Promise<void>;
}

const CHROME_STORE_URL = 'https://chromewebstore.google.com/detail/jmcpbmieghlpjknnafoaejjodiefhppf';
const FIREFOX_STORE_URL = 'https://addons.mozilla.org/addon/intro-hater/';

function ExtensionLinks() {
  return (
    <p className="note">
      Get the extension: <a href={CHROME_STORE_URL} target="_blank" rel="noreferrer">Chrome Web Store</a>
      {' · '}
      <a href={FIREFOX_STORE_URL} target="_blank" rel="noreferrer">Firefox Add-ons</a>
    </p>
  );
}

function RealDebridGate() {
  return (
    <div className="devicePanel">
      <div>
        Real-Debrid does not let web pages call its API; it answers only its own site. Real-Debrid therefore cannot
        be connected from this page, and there is no key form here, because it could never succeed.
      </div>
      <p className="note">Real-Debrid works today in the IntroHater browser extension.</p>
      <ExtensionLinks />
    </div>
  );
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong. Try again.';
}

export function useDebridConnect(onConnected?: () => void): DebridConnect {
  // Web default is TorBox: it is the only provider a web page can
  // connect at all. A stored preference (including an explicit
  // Real-Debrid pick) is honored by init() below; the shared store
  // default of Real-Debrid belongs to the extension, where both
  // providers work.
  const [provider, setProvider] = useState<ProviderId>('torbox');
  const [key, setKey] = useState('');
  const [connected, setConnected] = useState(false);
  const [accountLabel, setAccountLabel] = useState('');
  const [status, setStatus] = useState<Status>(EMPTY_STATUS);
  const [busy, setBusy] = useState(false);
  const oauthRef = useRef<TorBoxOAuthClient | null>(null);
  const startedRef = useRef(false);

  function oauth(): TorBoxOAuthClient {
    if (!oauthRef.current) oauthRef.current = new TorBoxOAuthClient();
    return oauthRef.current;
  }

  function redirectUri(): string {
    return window.location.origin + window.location.pathname;
  }

  async function verify(token: string): Promise<boolean> {
    try {
      const acct = await tbTestKey(token);
      setKey(token);
      setConnected(true);
      setAccountLabel(acct.who + ' · ' + acct.plan);
      return true;
    } catch (error) {
      if (error instanceof McpAuthError) await forgetDebridKey('torbox');
      else setStatus({ msg: 'TorBox could not be reached. Try again shortly.', kind: 'err' });
      return false;
    }
  }

  async function init() {
    let pref = await loadProviderPref();
    try {
      if (!window.localStorage.getItem(DEBRID_PROVIDER_KEY)) pref = 'torbox';
    } catch {
      pref = 'torbox';
    }
    setProvider(pref);
    const params = new URLSearchParams(window.location.search);
    if (params.has('code') || params.has('error')) {
      // Back from TorBox: finish the OAuth exchange, then clean the URL.
      const clientId = oauth().getClientId();
      try {
        if (!clientId) throw new Error('The sign-in could not be completed in this browser. Connect again.');
        const token = await oauth().handleCallback(window.location.href, clientId);
        if (await verify(token)) {
          setStatus({ msg: 'TorBox connected.', kind: 'ok' });
          onConnected?.();
        } else {
          throw new Error('TorBox signed you in, but the account check failed. Try connecting again.');
        }
      } catch (e) {
        setStatus({ msg: errText(e), kind: 'err' });
      } finally {
        window.history.replaceState(null, '', window.location.pathname);
      }
      return;
    }
    const token = await loadDebridKey('torbox');
    if (token) {
      if (await verify(token)) {
        onConnected?.();
      }
    }
  }

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void init();
  }, []);

  async function refresh() {
    setProvider(await loadProviderPref());
    const token = await loadDebridKey('torbox');
    if (token && !connected) await verify(token);
    if (!token && connected) {
      setKey('');
      setConnected(false);
      setAccountLabel('');
    }
  }

  async function changeProvider(p: ProviderId) {
    setProvider(p);
    await saveProviderPref(p);
  }

  async function connect() {
    setBusy(true);
    setStatus(EMPTY_STATUS);
    try {
      const client = oauth();
      const uri = redirectUri();
      let clientId = client.getClientId();
      if (!clientId || client.getRegisteredRedirectUri() !== uri) {
        const reg = await client.registerClient(uri, 'IntroHater');
        clientId = reg.clientId;
      }
      const url = await client.startAuth({ clientId, redirectUri: uri });
      window.location.href = url;
    } catch (e) {
      setStatus({ msg: errText(e), kind: 'err' });
      setBusy(false);
    }
  }

  async function disconnect() {
    oauth().clearToken();
    await forgetDebridKey('torbox');
    setKey('');
    setConnected(false);
    setAccountLabel('');
    setStatus({ msg: 'TorBox disconnected on this device.', kind: 'ok' });
  }

  const torboxBody = connected ? (
    <div className="devicePanel">
      <div>Signed in as {accountLabel}.</div>
      <div className="row" style={{ marginTop: 12 }}>
        <button type="button" className="btn ghost" onClick={() => void disconnect()}>
          Disconnect TorBox
        </button>
      </div>
      <StatusLine status={status} />
    </div>
  ) : (
    <div className="devicePanel">
      <div>
        TorBox connects directly from your browser. Your key stays on this device and never touches our servers.
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button type="button" className="btn" disabled={busy} onClick={() => void connect()}>
          {busy ? 'Opening TorBox ...' : 'Connect TorBox'}
        </button>
      </div>
      <StatusLine status={status} />
    </div>
  );

  const panel = (
    <div>
      <div className="row">
        <div>
          <label htmlFor="providerSel">Provider</label>
          <select
            id="providerSel"
            style={{ width: 'auto' }}
            value={provider}
            onChange={(ev) => void changeProvider((ev.target as HTMLSelectElement).value as ProviderId)}
          >
            <option value="realdebrid">Real-Debrid</option>
            <option value="torbox">TorBox</option>
          </select>
        </div>
      </div>
      <div style={{ marginTop: 12 }}>{provider === 'torbox' ? torboxBody : <RealDebridGate />}</div>
      <p className="note">
        Browsing the catalog, your own stream addons, and local files all work here without a debrid connection.
      </p>
    </div>
  );

  return {
    provider,
    key: provider === 'torbox' ? key : '',
    connected: provider === 'torbox' && connected,
    accountLabel: provider === 'torbox' && connected ? accountLabel : '',
    panel,
    refresh,
  };
}
