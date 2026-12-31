/**
 * Home (SPEC v2 section 4): Continue Watching, the In Your Cloud
 * strip, and the coverage poster grid. No hero, no trending, no
 * genre rows. Below the fold, the Unsorted drawer keeps the v1
 * file view alive for cloud files that matched nothing.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { FileRow } from '../lib/debrid/providers';
import { fetchCoverageGrid } from '../lib/player/catalog';
import type { ShowResult } from '../lib/player/types';
import type { ContinueEntry } from '../lib/player/state';
import { fmtTime } from '../lib/debrid/parse';
import type { CloudMatch, PlayerApi } from './shared';
import { fadeImgRef } from '../../islands/fadeImg';

interface HomeProps {
  api: PlayerApi;
  continueWatching: ContinueEntry[];
  cloudMatches: CloudMatch[];
  unsortedRows: FileRow[];
  cloudKnown: boolean;
  connected: boolean;
  onPaste: (value: string) => Promise<string>;
  busyKey: string | null;
  onPlayRow: (row: FileRow, rowKey: string) => void;
}

export default function Home(props: HomeProps) {
  const { api, continueWatching, cloudMatches, unsortedRows } = props;
  const [grid, setGrid] = useState<ShowResult[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paste, setPaste] = useState('');
  const [pasteStatus, setPasteStatus] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let live = true;
    void fetchCoverageGrid().then((g) => {
      if (live) setGrid(g);
    });
    return () => {
      live = false;
    };
  }, []);

  // The drawer holds the user's own files; when the cloud scan
  // actually found unsorted files, burying them behind a Show
  // toggle hides the one thing on this page that is theirs. Open
  // it for them (they can still close it).
  const hasUnsorted = unsortedRows.length > 0;
  useEffect(() => {
    if (hasUnsorted) setDrawerOpen(true);
  }, [hasUnsorted]);

  const hideBroken = (ev: Event) => {
    (ev.target as HTMLImageElement).style.display = 'none';
  };

  return (
    <div>
      {continueWatching.length > 0 && (
        <>
          <h2>Continue Watching</h2>
          <div className="rail">
            {continueWatching.map((e) => (
              <button className="cwCard" key={e.videoId} onClick={() => api.playContinue(e)}>
                {e.poster ? <img src={e.poster} alt="" onError={hideBroken} /> : <div style={{ height: 110, background: 'var(--panel2)' }} />}
                <div className="cwBody">
                  <div className="cwTitle">{e.showTitle}</div>
                  <div className="muted">
                    S{e.season} E{e.episode} · {fmtTime(e.positionSec)} in
                  </div>
                  {e.durationSec > 0 && (
                    <div className="cwBar">
                      <div style={{ width: Math.min(100, (e.positionSec / e.durationSec) * 100) + '%' }} />
                    </div>
                  )}
                </div>
              </button>
            ))}
          </div>
        </>
      )}

      {props.connected && cloudMatches.length > 0 && (
        <>
          <h2>In Your Cloud</h2>
          <div className="rail">
            {cloudMatches.slice(0, 12).map((m) => (
              <button
                className="cwCard"
                key={m.videoId + '|' + m.row.title}
                onClick={() =>
                  api.playEpisode({
                    imdbId: m.imdbId,
                    season: m.season,
                    episode: m.episode,
                    showTitle: m.showTitle,
                    poster: m.poster,
                  })
                }
              >
                {m.poster ? <img src={m.poster} alt="" onError={hideBroken} /> : <div style={{ height: 110, background: 'var(--panel2)' }} />}
                <div className="cwBody">
                  <div className="cwTitle">{m.showTitle}</div>
                  <div className="muted">
                    S{m.season} E{m.episode} · in your cloud
                  </div>
                </div>
              </button>
            ))}
          </div>
        </>
      )}

      <h2>Skip coverage</h2>
      <p className="muted" style={{ marginTop: -6 }}>
        Every show in the IntroHater database, biggest first. Browsing needs no account and no setup.
      </p>
      <div className="gridPosters">
        {grid.map((s) => (
          <button className="posterTile" key={s.imdbId} onClick={() => api.openShow(s.imdbId)}>
            {s.poster ? <img className="ih-fade-img" ref={fadeImgRef} src={s.poster} alt="" loading="lazy" onError={hideBroken} /> : null}
            <div className="ptBody">
              <div className="ptTitle" title={s.title}>{s.title}</div>
              <div className="muted" style={{ marginTop: 3 }}>
                {s.year || ''} · {(s.totalSegments ?? 0).toLocaleString('en-US')} skips
              </div>
            </div>
          </button>
        ))}
      </div>
      {!grid.length && (
        <div className="sklGrid" role="status" aria-label="Loading the catalog">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i}>
              <div className="skl sklPoster" />
              <div className="skl sklLine" style={{ width: '80%' }} />
            </div>
          ))}
        </div>
      )}

      <section style={{ marginTop: 22 }}>
        <h2>
          Your files{' '}
          <button className="backLink" onClick={() => setDrawerOpen(!drawerOpen)}>
            {drawerOpen ? 'Hide' : 'Show'}
          </button>
        </h2>
        {drawerOpen && (
          <div>
            <p className="muted">
              Cloud files that matched nothing in the catalog live here, plus the paste box and local files. This is
              the whole v1 player, kept as a drawer.
            </p>
            <label htmlFor="homePaste">Paste a magnet link or a file hoster link</label>
            <div className="row">
              <div className="grow">
                <input
                  type="text"
                  id="homePaste"
                  placeholder="magnet:?xt=urn:btih:... or https://..."
                  value={paste}
                  onChange={(ev) => setPaste(ev.currentTarget.value)}
                />
              </div>
              <button
                className="btn primary"
                onClick={async () => {
                  setPasteStatus(await props.onPaste(paste));
                }}
              >
                Add
              </button>
              <button className="btn" onClick={() => fileRef.current?.click()}>
                Open a local file
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="video/*,.mkv,.ts,.m2ts"
                style={{ display: 'none' }}
                onChange={(ev) => {
                  const f = ev.currentTarget.files && ev.currentTarget.files[0];
                  if (f) api.playLocalFile(f);
                  ev.currentTarget.value = '';
                }}
              />
            </div>
            {pasteStatus && <p className="status">{pasteStatus}</p>}
            <div className="row" style={{ marginTop: 10 }}>
              <button className="btn" onClick={() => api.refreshCloud()}>
                Load my cloud files
              </button>
            </div>
            <div className="list">
              {unsortedRows.map((r, i) => {
                const rowKey = 'unsorted|' + i + '|' + r.title;
                const busy = props.busyKey === rowKey;
                return (
                  <div className="fileRow" key={rowKey}>
                    <div className="fileMain">
                      <div className="fileTitle">{r.title}</div>
                      <div className="fileSub">{r.sub}</div>
                    </div>
                    <button className="btn primary" disabled={busy} onClick={() => props.onPlayRow(r, rowKey)}>
                      {busy ? 'Working ...' : 'Play'}
                    </button>
                  </div>
                );
              })}
              {props.cloudKnown && !unsortedRows.length && (
                <p className="muted">Nothing unsorted. Every cloud video matched the catalog, or the cloud is empty.</p>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
