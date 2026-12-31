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
  onRetryAddon: (id: string) => void;
  autoSkip: boolean;
  onAutoSkip: (on: boolean) => void;
  allow4k: boolean;
  onAllow4k: (on: boolean) => void;
  haptics: boolean;
  onHaptics: (on: boolean) => void;
}

function relTime(at: number): string {
  if (!at) return 'never';
  const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (sec < 90) return 'just now';
  if (sec < 3600) return Math.round(sec / 60) + 'm ago';
  if (sec < 86400) return Math.round(sec / 3600) + 'h ago';
  return Math.round(sec / 86400) + 'd ago';
}

function addonStatus(rec: AddonRecord, paused: boolean): string {
  if (rec.incompatibleReason) return rec.incompatibleReason;
  if (paused) return 'Paused after failures, will retry on its own';
  if (rec.consecutiveFailures > 0)
    return 'Last check failed (' + rec.consecutiveFailures + ' in a row)';
  return 'Ready';
}

export function AddonForm({ onAdd }: { onAdd: (url: string) => Promise<string | null> }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState(false);

  async function submit() {
    const v = validateManifestUrl(url);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const err = await onAdd(v.url);
      if (err) setError(err);
      else {
        setUrl('');
        setRevealed(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="row">
        <div className="grow">
          <label htmlFor="addonUrl">Addon manifest URL</label>
          <input
            type={revealed ? 'text' : 'password'}
            id="addonUrl"
            autoComplete="off"
            placeholder="https://.../manifest.json"
            value={url}
            onChange={(ev) => setUrl(ev.currentTarget.value)}
          />
        </div>
        <button className="btn" type="button" onClick={() => setRevealed((r) => !r)}>
          {revealed ? 'Hide' : 'Show'}
        </button>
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
        <h2>Debrid source</h2>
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
                {redactUrl(rec.manifestUrl)} · {addonStatus(rec, props.addonPaused(rec))} · Checked{' '}
                {relTime(rec.manifestAt)}
              </div>
            </div>
            <button className="btn" onClick={() => props.onRetryAddon(rec.id)}>
              Retry
            </button>
            {props.addons.length > 1 && (
              <>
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
              </>
            )}
            <button className="btn" onClick={() => props.onRemoveAddon(rec.id)}>
              Remove
            </button>
          </div>
        ))}
        {!props.addons.length && <p className="muted">No addons added. The player still works against your cloud, pasted links, and local files.</p>}
        <div style={{ marginTop: 12 }}>
          <AddonForm onAdd={props.onAddAddon} />
        </div>
      </section>

      <section>
        <h2>Playback</h2>
        <label className="toggle">
          <input type="checkbox" checked={props.autoSkip} onChange={(ev) => props.onAutoSkip(ev.currentTarget.checked)} />
          Auto-skip intros, recaps and previews (credits and outros ask first)
        </label>
        <label className="toggle">
          <input type="checkbox" checked={props.allow4k} onChange={(ev) => props.onAllow4k(ev.currentTarget.checked)} />
          Prefer 4K streams when available (off means 1080p is the top pick)
        </label>
        <label className="toggle">
          <input type="checkbox" checked={props.haptics} onChange={(ev) => props.onHaptics(ev.currentTarget.checked)} />
          Vibrate when marking a timing (where the device supports it)
        </label>
        <p className="note">
          Manual episode override lives in the source picker on each episode row (the ... button), for the rare file
          the automatic matching gets wrong.
        </p>
      </section>
    </div>
  );
}
