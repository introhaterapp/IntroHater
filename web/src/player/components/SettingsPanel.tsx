/**
 * Settings (SPEC v2 sections 4 and 8): provider connections,
 * addon management (add, remove, reorder, health), the auto-skip
 * toggle, and the 4K opt-in. Manifest URLs are secrets: they are
 * shown redacted, always.
 */
import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { AddonRecord } from '../lib/player/addons';
import { redactUrl, validateManifestUrl } from '../lib/player/addons';

interface SettingsProps {
  connectPanel: ComponentChildren;
  addons: AddonRecord[];
  addonPaused: (rec: AddonRecord) => boolean;
  onAddAddon: (url: string) => Promise<string | null>;
  onRemoveAddon: (id: string) => void;
  onMoveAddon: (id: string, dir: -1 | 1) => void;
  autoSkip: boolean;
  onAutoSkip: (on: boolean) => void;
  allow4k: boolean;
  onAllow4k: (on: boolean) => void;
}

export function AddonForm({ onAdd }: { onAdd: (url: string) => Promise<string | null> }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    const v = validateManifestUrl(url);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    setBusy(true);
    setError('');
    const err = await onAdd(v.url);
    setBusy(false);
    if (err) setError(err);
    else setUrl('');
  }

  return (
    <div>
      <div className="row">
        <div className="grow">
          <input
            type="text"
            placeholder="https://.../manifest.json"
            value={url}
            onChange={(ev) => setUrl(ev.target.value)}
          />
        </div>
        <button className="btn primary" disabled={busy} onClick={() => void submit()}>
          {busy ? 'Checking ...' : 'Add addon'}
        </button>
      </div>
      {error && <p className="status err">{error}</p>}
      <p className="note">
        The URL stays in this browser on this machine and is never shown in full anywhere. Many addon URLs carry
        your debrid key in them, so treat the field like a password.
      </p>
    </div>
  );
}

export default function SettingsPanel(props: SettingsProps) {
  return (
    <div>
      <section>
        <h2>Debrid connection</h2>
        {props.connectPanel}
      </section>

      <section>
        <h2>Stream addons</h2>
        <p className="muted" style={{ marginTop: -4 }}>
          Your own Stremio-compatible addons, asked in this order. IntroHater ships no addon and no source list.
        </p>
        {props.addons.map((rec, i) => (
          <div className="srcRow" key={rec.id}>
            <div className="fileMain">
              <div className="fileTitle">{rec.name || 'Addon'}</div>
              <div className="fileSub">
                {redactUrl(rec.manifestUrl)} ·{' '}
                {rec.incompatibleReason
                  ? rec.incompatibleReason
                  : props.addonPaused(rec)
                    ? 'Paused after failures, will retry on its own'
                    : 'Ready'}
              </div>
            </div>
            <button className="iconBtn" disabled={i === 0} onClick={() => props.onMoveAddon(rec.id, -1)} title="Move up">
              ↑
            </button>
            <button
              className="iconBtn"
              disabled={i === props.addons.length - 1}
              onClick={() => props.onMoveAddon(rec.id, 1)}
              title="Move down"
            >
              ↓
            </button>
            <button className="btn" onClick={() => props.onRemoveAddon(rec.id)}>
              Remove
            </button>
          </div>
        ))}
        {!props.addons.length && <p className="muted">No addons connected. The player still works against your cloud, pasted links, and local files.</p>}
        <div style={{ marginTop: 12 }}>
          <AddonForm onAdd={props.onAddAddon} />
        </div>
      </section>

      <section>
        <h2>Playback</h2>
        <label className="toggle">
          <input type="checkbox" checked={props.autoSkip} onChange={(ev) => props.onAutoSkip(ev.target.checked)} />
          Auto-skip intros, recaps and previews (credits and outros ask first)
        </label>
        <label className="toggle">
          <input type="checkbox" checked={props.allow4k} onChange={(ev) => props.onAllow4k(ev.target.checked)} />
          Prefer 4K streams when available (off means 1080p is the top pick)
        </label>
        <p className="note">
          Manual episode override lives in the source picker on each episode row (the ... button), for the rare file
          the automatic matching gets wrong.
        </p>
      </section>
    </div>
  );
}
