/**
 * Modals: the first-play connect ask, the no-addon ask (canonical
 * copy A, verbatim), the manual source picker, and the
 * identification chooser for ambiguous files.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { fmtSize, fmtTime } from '../lib/debrid/parse';
import { COPY_A_NO_ADDON } from '../lib/player/copy';
import type { RankedCandidate } from '../lib/player/ranker';
import { failureTag } from '../lib/player/ranker';
import type { ShowResult } from '../lib/player/types';
import { candidateKey } from '../lib/player/types';
import { AddonForm } from './SettingsPanel';
import type { PlayTarget } from './shared';

function Back({ children, onClose }: { children: ComponentChildren; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const headingId = useId();
  useEffect(() => {
    const previous = document.activeElement;
    const panel = dialog.current;
    const heading = panel?.querySelector('h3');
    if (heading) heading.id = headingId;
    panel?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [headingId]);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
      if (ev.key !== 'Tab' || !dialog.current) return;
      const items = dialog.current.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled:not([type="hidden"]), select:enabled, a[href], [tabindex="0"]',
      );
      const first = items[0];
      const last = items[items.length - 1];
      if (document.activeElement === dialog.current || document.activeElement === (ev.shiftKey ? first : last)) {
        ev.preventDefault();
        (ev.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modalBack" onClick={onClose}>
      <div className="modal" ref={dialog} role="dialog" aria-modal="true" aria-labelledby={headingId}
        tabIndex={-1} onClick={(ev) => ev.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

export function ConnectModal({
  connectPanel,
  onLocalFile,
  onUseAddon,
  onClose,
}: {
  connectPanel: ComponentChildren;
  onLocalFile: (file: File) => void;
  onUseAddon: () => void;
  onClose: () => void;
}) {
  return (
    <Back onClose={onClose}>
      <h3>How do you want to play this?</h3>
      <p className="muted" style={{ marginTop: -4 }}>
        Three ways, all equal. Browsing the catalog and the skip data need none of them.
      </p>
      <div className="row" style={{ marginTop: 10 }}>
        <label className="btn primary" style={{ cursor: 'pointer' }}>
          Open a local file
          <input
            type="file"
            accept="video/*,.mkv,.ts,.m2ts"
            className="fileControl"
            onChange={(ev) => {
              const f = ev.currentTarget.files && ev.currentTarget.files[0];
              if (f) onLocalFile(f);
              ev.currentTarget.value = '';
            }}
          />
        </label>
        <button className="btn" onClick={onUseAddon}>
          Use a stream addon
        </button>
      </div>
      <hr className="sep" />
      <p className="muted" style={{ margin: '0 0 6px' }}>
        Or play from your debrid cloud:
      </p>
      {connectPanel}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn" onClick={onClose}>
          Not now
        </button>
      </div>
    </Back>
  );
}

export function AddonModal({
  onAdd,
  onCheckCloud,
  onClose,
}: {
  onAdd: (url: string) => Promise<string | null>;
  onCheckCloud: () => void;
  onClose: () => void;
}) {
  return (
    <Back onClose={onClose}>
      <h3>No stream addon connected</h3>
      <p style={{ lineHeight: 1.55 }}>{COPY_A_NO_ADDON}</p>
      <AddonForm onAdd={onAdd} />
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn primary" onClick={onCheckCloud}>
          Check my cloud instead
        </button>
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </Back>
  );
}

export function ChooserModal({
  filename,
  choices,
  runtimeDemoted,
  onPick,
  onClose,
}: {
  filename: string;
  choices: ShowResult[];
  runtimeDemoted: boolean;
  onPick: (show: ShowResult) => void;
  onClose: () => void;
}) {
  return (
    <Back onClose={onClose}>
      <h3>Which show is this file?</h3>
      <p className="muted" style={{ marginTop: -4 }}>
        {filename}
        {runtimeDemoted
          ? ' The file length does not match the episode runtime, so this needs your call. Your answer is remembered for the whole folder.'
          : ' The name matches more than one show. Your answer is remembered for the whole folder.'}
      </p>
      {choices.map((s) => (
        <button className="searchRow" key={s.imdbId} onClick={() => onPick(s)}>
          {s.poster ? <img src={s.poster} alt="" /> : null}
          <span>
            {s.title} <span className="muted">{s.year || ''}</span>
          </span>
        </button>
      ))}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Back>
  );
}

interface PickerProps {
  target: PlayTarget;
  loading: boolean;
  ranked: RankedCandidate[];
  failures: Map<string, string>;
  onPick: (r: RankedCandidate) => void;
  onLocalFile: (file: File) => void;
  onOverride: (t: PlayTarget) => void;
  onClose: () => void;
}

export function SourcePickerModal(props: PickerProps) {
  const [imdb, setImdb] = useState(props.target.imdbId);
  const [season, setSeason] = useState(String(props.target.season));
  const [episode, setEpisode] = useState(String(props.target.episode));
  const shown = props.ranked.slice(0, 10);

  return (
    <Back onClose={props.onClose}>
      <h3>
        Sources for S{props.target.season} E{props.target.episode}
      </h3>
      {props.loading && (
        <p className="muted loadingLine">
          <span className="spinner" aria-hidden="true" />
          Asking your cloud and addons ...
        </p>
      )}
      {!props.loading && !shown.length && (
        <p className="muted">No sources yet. Connect a debrid account or an addon, or open a local file below.</p>
      )}
      <div>
        {shown.map((r) => {
          const c = r.candidate;
          const failed = props.failures.get(candidateKey(c));
          const tag = failureTag(c);
          return (
            <div className="srcRow" key={c.id}>
              <div className="fileMain">
                <div className="fileTitle" title={c.filename}>{c.filename}</div>
                <div className="fileSub">
                  {c.source === 'addon' ? c.addonName || 'Addon' : c.source === 'cloud' ? 'Your cloud' : c.source}
                  {c.size ? ' · ' + fmtSize(c.size) : ''}
                  {c.seeders != null ? ' · ' + c.seeders + ' seeders' : ''}
                  {c.cached === false ? ' · not cached yet' : ''}
                  {failed ? ' · failed before: ' + failed : ''}
                </div>
              </div>
              {tag && <span className="tag">{tag}</span>}
              {r.manualOnly && <span className="tag">Manual only</span>}
              <button className="btn primary" onClick={() => props.onPick(r)}>
                {c.cached === false && c.infoHash ? 'Download to cloud' : 'Play'}
              </button>
            </div>
          );
        })}
      </div>
      <hr className="sep" />
      <div className="row">
        <label className="btn" style={{ cursor: 'pointer' }}>
          Open a local file
          <input
            type="file"
            accept="video/*,.mkv,.ts,.m2ts"
            className="fileControl"
            onChange={(ev) => {
              const f = ev.currentTarget.files && ev.currentTarget.files[0];
              if (f) props.onLocalFile(f);
              ev.currentTarget.value = '';
            }}
          />
        </label>
      </div>
      <hr className="sep" />
      <p className="muted" style={{ margin: '0 0 6px' }}>
        Wrong episode? Override the identification for this play:
      </p>
      <div className="grid">
        <div>
          <label htmlFor="ovImdb">IMDb ID</label>
          <input type="text" id="ovImdb" value={imdb} onChange={(ev) => setImdb(ev.currentTarget.value)} />
        </div>
        <div>
          <label htmlFor="ovSeason">Season</label>
          <input type="number" id="ovSeason" value={season} onChange={(ev) => setSeason(ev.currentTarget.value)} />
        </div>
        <div>
          <label htmlFor="ovEpisode">Episode</label>
          <input type="number" id="ovEpisode" value={episode} onChange={(ev) => setEpisode(ev.currentTarget.value)} />
        </div>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <button
          className="btn"
          onClick={() =>
            props.onOverride({
              ...props.target,
              imdbId: imdb.trim(),
              season: parseInt(season, 10) || props.target.season,
              episode: parseInt(episode, 10) || props.target.episode,
            })
          }
        >
          Use these numbers
        </button>
        <button className="btn" onClick={props.onClose}>
          Close
        </button>
      </div>
      <p className="note">
        Times come from the IntroHater database; sources come only from your cloud, your addons, and local files
        you open.
      </p>
    </Back>
  );
}
