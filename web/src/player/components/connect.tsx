/**
 * Debrid connection, web surface (SPEC v2 sections 3 and 11).
 *
 * Neither provider can be connected from a web page today:
 * TorBox runs an origin allowlist and has not enabled
 * introhater.com yet (our request was sent 2026-12-26), and
 * Real-Debrid's API answers only its own origin. So this panel
 * never fires a doomed API call and never shows a key form that
 * could not succeed. It states the gate plainly and points at the
 * extension, where both providers connect today.
 *
 * The hook keeps the extension connect hook's interface, so the
 * shared shell (App, SettingsPanel, ConnectModal) is unchanged:
 * key is always empty and connected always false on this surface,
 * which keeps every cloud feature honestly empty while addons,
 * local files, and the catalog work without a connection.
 */
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { ProviderId } from '../lib/debrid/providers';
import { loadProviderPref, saveProviderPref } from '../lib/debrid/store';

export interface Status {
  msg: string;
  kind?: 'err' | 'ok';
}
export const EMPTY_STATUS: Status = { msg: '' };

export function StatusLine({ status }: { status: Status }) {
  if (!status.msg) return null;
  return <p className={'status' + (status.kind ? ' ' + status.kind : '')}>{status.msg}</p>;
}

export interface DebridConnect {
  provider: ProviderId;
  /** Always empty on the web surface: no provider can connect here yet. */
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

function TorBoxGate() {
  return (
    <div className="devicePanel">
      <div>
        TorBox has not enabled web access for this site yet. We have asked TorBox to allowlist introhater.com;
        until they do, this page cannot talk to their API, so there is no connect button or key form here, because
        neither could work.
      </div>
      <p className="note">
        TorBox connects today in the IntroHater browser extension, which is not bound by that web rule.
      </p>
      <ExtensionLinks />
    </div>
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

export function useDebridConnect(_onConnected?: () => void): DebridConnect {
  const [provider, setProvider] = useState<ProviderId>('realdebrid');

  async function refresh() {
    setProvider(await loadProviderPref());
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function changeProvider(p: ProviderId) {
    setProvider(p);
    await saveProviderPref(p);
  }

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
      <div style={{ marginTop: 12 }}>{provider === 'torbox' ? <TorBoxGate /> : <RealDebridGate />}</div>
      <p className="note">
        Browsing the catalog, your own stream addons, and local files all work here without a debrid connection.
      </p>
    </div>
  );

  return {
    provider,
    key: '',
    connected: false,
    accountLabel: '',
    panel,
    refresh,
  };
}
