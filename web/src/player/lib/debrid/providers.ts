/**
 * Debrid provider clients for the web player: Real-Debrid and TorBox.
 *
 * A TypeScript port of the prototype's provider layer
 * (~/workspace/introhater-webplayer/prototype.html), with the fetch
 * function injectable so the node test suite can drive every flow
 * against stub responses.
 *
 * Real-Debrid does not answer web pages at all (SPEC v2 sections 3
 * and 11), so its client is dormant on this surface and its connect
 * panel stays gated. TorBox connects for real: its REST data plane
 * is origin-allowlisted, but its OAuth server and MCP endpoint
 * answer any origin, so the TorBox section below runs over MCP
 * (lib/debrid/torboxMcp.ts) with the token the OAuth flow in
 * lib/debrid/oauth.ts obtained. The token is passed in per call by
 * the player page, is stored only in this browser's local storage,
 * and is sent only to TorBox's own endpoints. It never touches an
 * IntroHater server.
 *
 * The REST TorBox helpers (tbCall and the device code flow at the
 * bottom) remain for parity with the extension build, where they
 * are the working transport; the web UI does not call them.
 */
import { requestSignal, type FetchFn } from '../resolver';
// Extension on the runtime import so the node test suite can resolve
// it directly (the build's bundler resolution accepts it too).
import { baseName, fmtSize, formBody, isVideo, sleep } from './parse.ts';
import { McpClient, McpAuthError } from './mcp.ts';
import { TorBoxMcpAdapter } from './torboxMcp.ts';

export type ProviderId = 'realdebrid' | 'torbox';

export function providerName(id: ProviderId): string {
  return id === 'torbox' ? 'TorBox' : 'Real-Debrid';
}

export interface PlayResult {
  url: string;
  name: string;
  /** Real-Debrid file id and streamable flag, when the resolve carried them (transcode rung). */
  rdFileId?: string;
  rdStreamable?: boolean;
  /** TorBox torrent and file ids, when the resolve carried them (transcode rung). */
  tbItemId?: number;
  tbFileId?: number;
}

export type StatusFn = (msg: string) => void;

export interface FileRow {
  title: string;
  sub: string;
  play: (onStatus: StatusFn) => Promise<PlayResult>;
}

function getFetch(fetchFn?: FetchFn): FetchFn {
  const f = fetchFn || (globalThis.fetch as FetchFn | undefined);
  if (!f) throw new Error('No network stack is available in this context.');
  return f;
}

async function guardedFetch(
  fetchFn: FetchFn | undefined,
  provider: ProviderId,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await getFetch(fetchFn)(url, { signal: requestSignal(), ...init });
  } catch {
    throw new Error(
      `The request never reached ${providerName(provider)}. Check your connection and try again.`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Real-Debrid                                                         */
/* ------------------------------------------------------------------ */

const RD_BASE = 'https://api.real-debrid.com/rest/1.0';

interface RdFile {
  id: number;
  path: string;
  bytes: number;
  selected?: number;
}
interface RdTorrent {
  id: string;
  filename: string;
  status: string;
  progress?: number;
  files?: RdFile[];
  links?: string[];
}
interface RdDownload {
  filename: string;
  mimeType?: string;
  filesize?: number;
  link: string;
}
interface RdUnrestrict {
  download: string;
  filename?: string;
  id?: string;
  streamable?: number | boolean;
}

async function rdCall<T>(
  key: string,
  path: string,
  opts: RequestInit = {},
  fetchFn?: FetchFn,
): Promise<T> {
  const headers: Record<string, string> = { Authorization: 'Bearer ' + key, ...(opts.headers as Record<string, string> | undefined) };
  const res = await guardedFetch(fetchFn, 'realdebrid', RD_BASE + path, { ...opts, headers });
  if (res.status === 204) return null as T;
  const txt = await res.text();
  let data: (T & { error?: string; message?: string }) | null = null;
  try {
    data = txt ? (JSON.parse(txt) as T & { error?: string; message?: string }) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || 'HTTP ' + res.status;
    throw new Error(
      'Real-Debrid said: ' + msg + '. Check the key is copied in full and the account is active.',
    );
  }
  return data as T;
}

export interface RdAccount {
  username: string;
  type: string;
  premiumDays: number;
}

export async function rdTestKey(key: string, fetchFn?: FetchFn): Promise<RdAccount> {
  const u = await rdCall<{ username: string; type?: string; premium?: number }>(
    key,
    '/user',
    {},
    fetchFn,
  );
  return {
    username: u.username,
    type: u.type || 'account',
    premiumDays: Math.round((u.premium || 0) / 86400),
  };
}

async function rdResolveLink(
  key: string,
  link: string,
  fetchFn?: FetchFn,
): Promise<RdUnrestrict> {
  return rdCall<RdUnrestrict>(
    key,
    '/unrestrict/link',
    { method: 'POST', body: formBody({ link }) },
    fetchFn,
  );
}

async function playRdTorrentFile(
  key: string,
  torrentId: string,
  fileId: number,
  filePath: string,
  onStatus: StatusFn,
  fetchFn?: FetchFn,
): Promise<PlayResult> {
  async function tryResolve(info: RdTorrent): Promise<PlayResult | null> {
    const f = (info.files || []).find((x) => x.id === fileId);
    if (info.status === 'downloaded' && f && f.selected) {
      const selected = (info.files || []).filter((x) => x.selected);
      const idx = selected.findIndex((x) => x.id === fileId);
      const link = (info.links || [])[idx];
      if (link) {
        const u = await rdResolveLink(key, link, fetchFn);
        return { url: u.download, name: u.filename || filePath, rdFileId: u.id, rdStreamable: !!u.streamable };
      }
    }
    return null;
  }

  const info = await rdCall<RdTorrent>(key, '/torrents/info/' + torrentId, {}, fetchFn);
  const exists = (info.files || []).some((f) => f.id === fileId);
  if (!exists) throw new Error('That file is not in this torrent any more.');
  const immediate = await tryResolve(info);
  if (immediate) return immediate;

  onStatus('Asking Real-Debrid to fetch this file ...');
  await rdCall(
    key,
    '/torrents/selectFiles/' + torrentId,
    { method: 'POST', body: formBody({ files: String(fileId) }) },
    fetchFn,
  );
  let tries = 0;
  for (;;) {
    tries++;
    const inf = await rdCall<RdTorrent>(key, '/torrents/info/' + torrentId, {}, fetchFn);
    if (inf.status === 'downloaded') {
      const done = await tryResolve(inf);
      if (!done) {
        throw new Error('Real-Debrid finished, but no playable link came back for that file.');
      }
      return done;
    }
    if (['error', 'magnet_error', 'dead', 'virus'].includes(inf.status)) {
      throw new Error(
        'Real-Debrid could not fetch this torrent (status: ' + inf.status + '). Try another release.',
      );
    }
    onStatus(
      'Real-Debrid is fetching: ' + (inf.status || 'working') + ' ' + (inf.progress || 0) + '% ...',
    );
    if (tries >= 40) {
      throw new Error('Still not ready after about two minutes. Give it time and press Play again.');
    }
    await sleep(3000);
  }
}

export async function rdCloudRows(key: string, fetchFn?: FetchFn): Promise<FileRow[]> {
  const rows: FileRow[] = [];
  const torrents = await rdCall<RdTorrent[]>(key, '/torrents?limit=100', {}, fetchFn);
  (torrents || []).forEach((t) => {
    (t.files || [])
      .filter((f) => isVideo(f.path))
      .forEach((f) => {
        rows.push({
          title: baseName(f.path),
          sub: 'Torrent: ' + t.filename + ' · ' + fmtSize(f.bytes) + ' · ' + (t.status || ''),
          play: (onStatus) => playRdTorrentFile(key, t.id, f.id, f.path, onStatus, fetchFn),
        });
      });
  });
  const downloads = await rdCall<RdDownload[]>(key, '/downloads', {}, fetchFn);
  (downloads || []).forEach((d) => {
    if (isVideo(d.filename) || (d.mimeType || '').indexOf('video/') === 0) {
      rows.push({
        title: d.filename,
        sub: 'Download · ' + fmtSize(d.filesize),
        play: async () => {
          const u = await rdResolveLink(key, d.link, fetchFn);
          return { url: u.download, name: u.filename || d.filename };
        },
      });
    }
  });
  return rows;
}

export async function rdAddMagnet(
  key: string,
  magnet: string,
  fetchFn?: FetchFn,
): Promise<FileRow[]> {
  return (await rdAddMagnetTracked(key, magnet, fetchFn)).rows;
}

/** rdAddMagnet plus the torrent id, for progress polling (copy D). */
export async function rdAddMagnetTracked(
  key: string,
  magnet: string,
  fetchFn?: FetchFn,
): Promise<{ torrentId: string; rows: FileRow[] }> {
  const r = await rdCall<{ id: string }>(
    key,
    '/torrents/addMagnet',
    { method: 'POST', body: formBody({ magnet }) },
    fetchFn,
  );
  const info = await rdCall<RdTorrent>(key, '/torrents/info/' + r.id, {}, fetchFn);
  const rows = (info.files || []).map((f) => ({
    title: baseName(f.path),
    sub: fmtSize(f.bytes) + (isVideo(f.path) ? '' : ' · not a video'),
    play: (onStatus: StatusFn) => playRdTorrentFile(key, info.id, f.id, f.path, onStatus, fetchFn),
  }));
  return { torrentId: r.id, rows };
}

export async function rdAddLink(
  key: string,
  link: string,
  fetchFn?: FetchFn,
): Promise<PlayResult> {
  const u = await rdResolveLink(key, link, fetchFn);
  if (!u.download) throw new Error('Real-Debrid did not return a playable link for that one.');
  return { url: u.download, name: u.filename || 'Pasted link', rdFileId: u.id, rdStreamable: !!u.streamable };
}

/* ------------------------------------------------------------------ */
/* TorBox                                                              */
/* ------------------------------------------------------------------ */

const TB_BASE = 'https://api.torbox.app/v1/api';

interface TbEnvelope<T> {
  success?: boolean;
  error?: unknown;
  detail?: unknown;
  data?: T;
}
interface TbFile {
  id: number;
  name: string;
  size?: number;
}
interface TbTorrent {
  id: number;
  name: string;
  download_finished?: boolean;
  cached?: boolean;
  download_state?: string;
  progress?: number;
  files?: TbFile[];
}
interface TbWebdl {
  id: number;
  files?: TbFile[];
}

async function tbCall<T>(
  key: string,
  path: string,
  opts: RequestInit = {},
  fetchFn?: FetchFn,
): Promise<T> {
  const headers: Record<string, string> = { Authorization: 'Bearer ' + key, ...(opts.headers as Record<string, string> | undefined) };
  const res = await guardedFetch(fetchFn, 'torbox', TB_BASE + path, { ...opts, headers });
  const txt = await res.text();
  let env: TbEnvelope<T> | null = null;
  try {
    env = txt ? (JSON.parse(txt) as TbEnvelope<T>) : null;
  } catch {
    env = null;
  }
  if (env && env.success === false) {
    throw new Error('TorBox said: ' + String(env.detail || env.error || 'HTTP ' + res.status) + '.');
  }
  if (!res.ok) {
    throw new Error('TorBox said: HTTP ' + res.status + '. Check the key is copied in full.');
  }
  return (env ? env.data : null) as T;
}

export interface TbAccount {
  who: string;
  plan: string;
}

/* ------------------------------------------------------------------ */
/* TorBox over MCP (the web transport)                                 */
/*                                                                     */
/* One MCP session per token, opened lazily and cached. The token    */
/* here is the OAuth token from lib/debrid/oauth.ts, which is the    */
/* user's TorBox API key; it goes out only as the MCP Bearer header. */
/* A failed session is evicted so the next call retries cleanly.     */
/* ------------------------------------------------------------------ */

const tbSessions = new Map<string, Promise<TorBoxMcpAdapter>>();

export function tbSession(token: string, fetchFn?: FetchFn): Promise<TorBoxMcpAdapter> {
  const cached = tbSessions.get(token);
  if (cached) return cached;
  const p = (async () => {
    const client = new McpClient({
      getToken: () => token,
      fetchFn: fetchFn as never,
      clientName: 'IntroHater',
      clientVersion: '1.0.0',
    });
    const adapter = new TorBoxMcpAdapter(client, () => token);
    await client.initialize();
    const tools = await client.listTools();
    const resolved = adapter.resolveTools(tools);
    if (resolved.missing.length) {
      throw new Error(
        'TorBox did not offer everything the player needs over this connection (' +
          resolved.missing.join(', ') +
          '). Try again in a moment.',
      );
    }
    return adapter;
  })();
  tbSessions.set(token, p);
  p.catch(() => {
    if (tbSessions.get(token) === p) tbSessions.delete(token);
  });
  return p;
}

export async function tbTestKey(key: string, fetchFn?: FetchFn): Promise<TbAccount> {
  const adapter = await tbSession(key, fetchFn);
  return adapter.getUser();
}

async function playTbFile(
  key: string,
  kind: 'torrent' | 'webdl',
  itemId: number,
  fileId: number,
  name: string,
  fetchFn?: FetchFn,
): Promise<PlayResult> {
  const adapter = await tbSession(key, fetchFn);
  const url =
    kind === 'webdl'
      ? await adapter.requestWebDownloadLink(itemId, fileId)
      : await adapter.requestTorrentLink(itemId, fileId);
  return kind === 'torrent'
    ? { url, name, tbItemId: itemId, tbFileId: fileId }
    : { url, name };
}

/* ------------------------------------------------------------------ */
/* TorBox transcoding (the format-failure rung)                        */
/*                                                                     */
/* When a TorBox file's codecs defeat the browser, TorBox itself     */
/* can transcode it: createstream mints a stream (HLS) for the       */
/* file, getstreamdata resolves its tokens to the playlist URL.      */
/* The flow mirrors the proven open-source ARVIO implementation      */
/* of the same endpoints. Everything runs from the user's own        */
/* browser with the user's own credential; nothing transits us.      */
/* ------------------------------------------------------------------ */

/** Scan a stream response for a playable URL, preferring HLS. */
export function findStreamUrl(data: unknown): string | null {
  let fallback: string | null = null;
  const walk = (v: unknown, depth: number): string | null => {
    if (depth > 5 || v == null) return null;
    if (typeof v === 'string') {
      if (/^https?:\/\//i.test(v)) {
        if (/\.m3u8($|[?#])/i.test(v)) return v;
        if (!fallback) fallback = v;
      }
      return null;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        const hit = walk(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof v === 'object') {
      for (const item of Object.values(v as Record<string, unknown>)) {
        const hit = walk(item, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(data, 0) ?? fallback;
}

const TORRENTIO_TB =
  /\/(?:resolve\/)?torbox(?:=|\/)([^/]+)\/([a-fA-F0-9]{40})((?:\/[^/]+)*)\/?$/;

/**
 * Parse a Torrentio TorBox resolve URL into the credential, info
 * hash and file name it carries. The credential never leaves the
 * browser and is never stored; it rides a ref for the length of
 * one play attempt, exactly like the addon URL it came from.
 */
export function parseTorrentioTorbox(
  url: string | null | undefined,
): { key: string; infoHash: string; filename?: string } | null {
  if (!url) return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = path.match(TORRENTIO_TB);
  if (!m) return null;
  const [, key, hash, rest] = m;
  if (!key || key.length < 8) return null;
  const dec = (s?: string): string | undefined => {
    if (!s || s === 'null' || s === 'undefined') return undefined;
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  // Trailing segments after the hash vary by Torrentio
  // generation: the classic format carries just the filename;
  // the current one carries filename / file index / filename.
  // The filename is the last segment that is not a bare index.
  const segs = rest ? rest.split('/').filter(Boolean) : [];
  let filename: string | undefined;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (!/^\d+$/.test(segs[i])) {
      filename = dec(segs[i]);
      if (filename) break;
    }
  }
  return { key, infoHash: hash.toLowerCase(), filename };
}

export interface TbTranscodeTarget {
  torrentId?: number;
  fileId?: number;
  infoHash?: string;
  filename?: string;
  /**
   * When the torrent is not in the account yet, add it by magnet
   * and wait briefly for it to register as ready. Torrentio's
   * "cached" is TorBox's global cache, not the account's list:
   * a globally cached torrent is not in the list until something
   * adds it, and only listed torrents can mint download links.
   * A cached add lands almost immediately; an uncached one keeps
   * downloading in the account and the caller moves on.
   */
  allowAdd?: boolean;
  /** Do not start an add or continue polling after the caller moves on. */
  active?: () => boolean;
  /**
   * True when the credential in use was parsed out of an addon
   * resolve URL rather than coming from the player's own TorBox
   * connection. Only decides how an auth refusal is worded: the
   * remedy differs (connect TorBox in the player).
   */
  credFromAddon?: boolean;
}

/**
 * Ask TorBox for the transcoded stream of one file. Resolves the
 * torrent and file from the info hash when ids are not already
 * known. Returns null when TorBox offers no stream (unsupported
 * tool, uncached torrent, plan restriction); the ladder then
 * moves on exactly as before.
 */
export async function tbTranscodeStream(
  token: string,
  target: TbTranscodeTarget,
  fetchFn?: FetchFn,
): Promise<{ url: string } | { error: string } | null> {
  const adapter = await tbSession(token, fetchFn);
  let torrentId = target.torrentId;
  let fileId = target.fileId;
  if (torrentId == null && target.infoHash) {
    let torrent = await adapter.findTorrentByHash(target.infoHash).catch(() => null);
    if (!torrent && target.allowAdd) {
      const magnet =
        'magnet:?xt=urn:btih:' +
        target.infoHash +
        (target.filename ? '&dn=' + encodeURIComponent(target.filename) : '');
      await adapter.createTorrent(magnet).catch(() => null);
      for (let i = 0; i < 8 && !torrent; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const t = await adapter.findTorrentByHash(target.infoHash, true).catch(() => null);
        if (t && (t.download_finished || t.cached)) torrent = t;
        else if (t && i >= 2) break; // present but still downloading
      }
    }
    if (!torrent) return null;
    torrentId = Number(torrent.id);
    const files = await adapter.getTorrentFiles(torrentId).catch(() => [] as TbFile[]);
    const vids = files.filter((f) => isVideo(f.name));
    const byName = target.filename
      ? vids.find((f) => baseName(f.name) === baseName(target.filename as string))
      : undefined;
    const pick = byName ?? vids.slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    if (!pick) return null;
    fileId = pick.id;
  }
  if (torrentId == null || fileId == null) return null;
  let streamError: string | null = null;
  const created = await adapter.createStream(torrentId, fileId).catch((e) => {
    streamError = e instanceof Error ? e.message : String(e);
    return null;
  });
  if (!created) return streamError ? { error: streamError } : null;
  const direct = findStreamUrl(created);
  if (direct) return { url: direct };
  const tokenField =
    typeof created.token === 'string'
      ? created.token
      : typeof created.file_token === 'string'
        ? created.file_token
        : null;
  const presigned =
    typeof created.presigned_token === 'string' ? created.presigned_token : null;
  if (!tokenField || !presigned) {
    // The provider may have answered with an error payload
    // instead of stream tokens (a plan refusal can arrive
    // this way); surface its text so the caller can say why.
    const errText = [created.error, created.detail, created.message].find(
      (x) => typeof x === 'string',
    ) as string | undefined;
    return errText ? { error: errText } : null;
  }
  const data = await adapter.getStreamData(tokenField, presigned).catch(() => null);
  const url = data ? findStreamUrl(data) : null;
  return url ? { url } : null;
}

/**
 * Ask TorBox for the direct download link of one file, resolving
 * the torrent and file from the info hash when ids are unknown.
 * The conversion rung feeds this link to the in-browser
 * converter when the addon's own resolve link cannot be read by
 * the page. Returns null when the torrent is not in the account
 * (and could not be added, see TbTranscodeTarget.allowAdd) or no
 * file matches.
 */
/** Stage notes from inside the download-link door (arm61). The
 * door used to swallow every error and return a bare null, so the
 * activity log could only ever print one generic line no matter
 * where it died. The note callback receives one plain line per
 * stage reached or refused. Never include provider error bodies
 * or signed URLs in the activity log. */
export type TbDoorNote = (msg: string) => void;

export async function tbDownloadLinkForHash(
  token: string,
  target: TbTranscodeTarget,
  fetchFn?: FetchFn,
  note?: TbDoorNote,
): Promise<string | null> {
  const say = (m: string) => {
    try {
      note?.(m);
    } catch {
      /* a note must never break the door */
    }
  };
  let adapter: Awaited<ReturnType<typeof tbSession>>;
  try {
    adapter = await tbSession(token, fetchFn);
  } catch (e) {
    if (e instanceof McpAuthError) {
      // The credential itself was refused. Where it came from
      // decides the remedy, so say that instead of the raw error:
      // an addon-carried key can be stale or cut short in ways the
      // player cannot repair, while a connected account's key is
      // issued fresh by TorBox's own sign-in flow.
      say(
        target.credFromAddon
          ? 'The TorBox key carried by this addon link was refused by TorBox. Connect TorBox from the player menu once, and the player will use your current key instead.'
          : 'Your connected TorBox key was refused by TorBox. Reconnect TorBox from the player menu.',
      );
    } else {
      say('TorBox connection failed');
    }
    return null;
  }
  let torrentId = target.torrentId;
  let fileId = target.fileId;
  if (torrentId == null && target.infoHash) {
    let torrent;
    try {
      torrent = await adapter.findTorrentByHash(target.infoHash);
    } catch {
      say('TorBox cloud lookup failed');
      return null;
    }
    if (target.active && !target.active()) return null;
    if (!torrent && target.allowAdd) {
      const magnet =
        'magnet:?xt=urn:btih:' +
        target.infoHash +
        (target.filename ? '&dn=' + encodeURIComponent(target.filename) : '');
      say('Adding this file to your TorBox cloud so TorBox can open a link for it');
      const addErr: unknown = await adapter
        .createTorrent(magnet)
        .then(() => null)
        .catch((e) => e);
      if (addErr) {
        say('TorBox refused the add');
        return null;
      }
      let seenNotReady: { download_state?: string; progress?: number } | null = null;
      for (let i = 0; i < 8 && !torrent; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        if (target.active && !target.active()) return null;
        const t = await adapter.findTorrentByHash(target.infoHash, true).catch(() => null);
        if (t && (t.download_finished || t.cached)) torrent = t;
        else if (t) {
          seenNotReady = t;
          if (i >= 2) break; // present but still downloading
        }
      }
      if (!torrent) {
        if (seenNotReady) {
          say(
            'TorBox took the add but is still fetching it (state: ' +
              (seenNotReady.download_state || 'working') +
              (typeof seenNotReady.progress === 'number'
                ? ', ' + Math.round(seenNotReady.progress * 100) + '% downloaded'
                : '') +
              '), too slow to convert from now',
          );
        } else {
          say('The add never showed up in your TorBox cloud');
        }
      }
    } else if (!torrent) {
      say('Not in your TorBox cloud, and adding is off for this attempt');
    }
    if (!torrent) return null;
    torrentId = Number(torrent.id);
    const files = await adapter.getTorrentFiles(torrentId).catch(() => [] as TbFile[]);
    const vids = files.filter((f) => isVideo(f.name));
    const byName = target.filename
      ? vids.find((f) => baseName(f.name) === baseName(target.filename as string))
      : undefined;
    const pick = byName ?? vids.slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    if (!pick) {
      say('TorBox has this torrent but no video file in it matches');
      return null;
    }
    fileId = pick.id;
  }
  if (torrentId == null || fileId == null) return null;
  const url = await adapter.requestTorrentLink(torrentId, fileId).catch(() => {
    say('TorBox would not open the download link');
    return null;
  });
  return url || null;
}

export async function tbCloudRows(key: string, fetchFn?: FetchFn): Promise<FileRow[]> {
  const adapter = await tbSession(key, fetchFn);
  const rows: FileRow[] = [];
  const torrents = await adapter.getTorrentList();
  for (const t of torrents) {
    const files = await adapter.getTorrentFiles(t.id);
    const ready = !!(t.download_finished || t.cached);
    files
      .filter((f) => isVideo(f.name))
      .forEach((f) => {
        rows.push({
          title: baseName(f.name),
          sub:
            'Torrent: ' +
            t.name +
            ' · ' +
            fmtSize(f.size) +
            (ready ? '' : ' · ' + (t.download_state || 'not ready')),
          play: async () => {
            if (!ready) {
              throw new Error(
                'That torrent is still downloading on TorBox (' + (t.download_state || 'working') + ').',
              );
            }
            return playTbFile(key, 'torrent', t.id, f.id, f.name, fetchFn);
          },
        });
      });
  }
  const webdls = await adapter.getWebDownloadList();
  for (const w of webdls) {
    const files = await adapter.getWebDownloadFiles(w.id);
    files
      .filter((f) => isVideo(f.name))
      .forEach((f) => {
        rows.push({
          title: baseName(f.name),
          sub: 'Web download · ' + fmtSize(f.size),
          play: () => playTbFile(key, 'webdl', w.id, f.id, f.name, fetchFn),
        });
      });
  }
  return rows;
}

export async function tbAddMagnet(
  key: string,
  magnet: string,
  onStatus: StatusFn,
  fetchFn?: FetchFn,
): Promise<FileRow[]> {
  return (await tbAddMagnetTracked(key, magnet, onStatus, fetchFn)).rows;
}

/** tbAddMagnet plus the torrent id, for progress polling (copy D). */
export async function tbAddMagnetTracked(
  key: string,
  magnet: string,
  onStatus: StatusFn,
  fetchFn?: FetchFn,
): Promise<{ torrentId: number; rows: FileRow[] }> {
  const adapter = await tbSession(key, fetchFn);
  const tid = await adapter.createTorrent(magnet);
  if (!tid) throw new Error('TorBox accepted the magnet but gave no torrent id back.');
  let tries = 0;
  for (;;) {
    tries++;
    const items = await adapter.listTorrentsWithFilesFresh();
    const tor = items.find((it) => Number(it.id) === Number(tid));
    if (tor && tor.files && tor.files.length) {
      onStatus('Magnet added. Pick the file to play. State: ' + (tor.download_state || 'ready') + '.');
      const rows = tor.files.map((f) => ({
        title: baseName(f.name),
        sub: fmtSize(f.size) + (isVideo(f.name) ? '' : ' · not a video'),
        play: () => playTbFile(key, 'torrent', tor.id, f.id, f.name, fetchFn),
      }));
      return { torrentId: tid, rows };
    }
    onStatus('TorBox state: ' + ((tor && tor.download_state) || 'starting') + ' ...');
    if (tries >= 30) {
      throw new Error('TorBox is taking a while with this one. Load your cloud list in a bit and play it from there.');
    }
    await sleep(4000);
  }
}

export async function tbAddLink(
  key: string,
  link: string,
  fetchFn?: FetchFn,
): Promise<{ playNow?: PlayResult; rows?: FileRow[] }> {
  const adapter = await tbSession(key, fetchFn);
  await adapter.createWebDownload(link);
  const items = await adapter.listWebDownloadsWithFilesFresh();
  if (!items.length) {
    throw new Error('TorBox accepted the link but it is not listed yet. Load your cloud list in a moment.');
  }
  const item = items[0];
  const files = item.files || [];
  if (files.length === 1) {
    return { playNow: await playTbFile(key, 'webdl', item.id, files[0].id, files[0].name, fetchFn) };
  }
  return {
    rows: files.map((f) => ({
      title: baseName(f.name),
      sub: fmtSize(f.size),
      play: () => playTbFile(key, 'webdl', item.id, f.id, f.name, fetchFn),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* v2 additions: cache probes, the transcode rung, caching progress    */
/* ------------------------------------------------------------------ */

export interface CacheProgress {
  status: string;
  /** 0 to 100, when the provider reports it. */
  pct: number | null;
  /** Bytes per second, when reported. */
  speedBps: number | null;
  etaSec: number | null;
  ready: boolean;
}

/** Real-Debrid torrent progress for the "still caching" state (copy D). */
export async function rdTorrentProgress(
  key: string,
  torrentId: string,
  fetchFn?: FetchFn,
): Promise<CacheProgress> {
  const info = await rdCall<RdTorrent & { speed?: number; eta?: number }>(
    key,
    '/torrents/info/' + torrentId,
    {},
    fetchFn,
  );
  return {
    status: info.status || 'working',
    pct: typeof info.progress === 'number' ? info.progress : null,
    speedBps: typeof info.speed === 'number' ? info.speed : null,
    etaSec: typeof info.eta === 'number' ? info.eta : null,
    ready: info.status === 'downloaded',
  };
}

/** TorBox torrent progress for the "still caching" state (copy D). */
export async function tbTorrentProgress(
  key: string,
  torrentId: number,
  fetchFn?: FetchFn,
): Promise<CacheProgress> {
  const adapter = await tbSession(key, fetchFn);
  const items = await adapter.getTorrentList({ bypassCache: true });
  const tor = items.find((it) => Number(it.id) === Number(torrentId)) as
    | (typeof items)[number]
    | undefined;
  if (!tor) return { status: 'missing', pct: null, speedBps: null, etaSec: null, ready: false };
  const extra = tor as Record<string, unknown>;
  return {
    status: tor.download_state || 'working',
    pct: typeof extra.progress === 'number' ? extra.progress : null,
    speedBps: typeof extra.download_speed === 'number' ? extra.download_speed : null,
    etaSec: typeof extra.eta === 'number' ? extra.eta : null,
    ready: !!(tor.download_finished || tor.cached),
  };
}

/**
 * TorBox cache probe. Over MCP there is no cache check tool on
 * TorBox's server (confirmed live, December 26, 2026), so this
 * returns an empty map: every hash stays absent, which callers
 * read as "unknown", never "uncached". The extension's REST
 * transport still has the real probe.
 */
export async function tbCheckCached(
  _key: string,
  _hashes: string[],
  _fetchFn?: FetchFn,
): Promise<Map<string, boolean>> {
  return new Map<string, boolean>();
}

export interface RdRendition {
  kind: 'apple' | 'dash' | 'liveMP4' | 'h264WebM' | 'other';
  quality: string;
  url: string;
}

/**
 * Real-Debrid's documented streaming transcode endpoint: the
 * fallback rung for files whose original form the browser cannot
 * play. Returns provider-side renditions; we still host nothing.
 * Shape per Real-Debrid's API documentation: per-kind maps of
 * quality label to URL.
 */
export async function rdTranscode(
  key: string,
  fileId: string,
  fetchFn?: FetchFn,
): Promise<RdRendition[]> {
  const data = await rdCall<Record<string, unknown>>(
    key,
    '/streaming/transcode/' + encodeURIComponent(fileId),
    {},
    fetchFn,
  );
  const out: RdRendition[] = [];
  if (!data || typeof data !== 'object') return out;
  const kinds: RdRendition['kind'][] = ['apple', 'dash', 'liveMP4', 'h264WebM'];
  for (const kind of kinds) {
    const v = data[kind];
    if (typeof v === 'string' && /^https?:\/\//.test(v)) {
      out.push({ kind, quality: 'default', url: v });
    } else if (v && typeof v === 'object') {
      for (const [quality, url] of Object.entries(v as Record<string, unknown>)) {
        if (typeof url === 'string' && /^https?:\/\//.test(url)) {
          out.push({ kind, quality, url });
        }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* TorBox device code flow (OAuth)                                     */
/* ------------------------------------------------------------------ */

export interface TbDeviceStart {
  deviceCode: string;
  /** The short code the user types on the verification page. */
  userCode: string;
  verificationUrl: string;
  friendlyVerificationUrl: string;
  /** Seconds to wait between token polls. */
  intervalSec: number;
  /** Seconds until the device code expires (docs: 10 minutes). */
  expiresInSec: number;
}

export type TbDevicePoll =
  | { status: 'pending'; slowDown?: boolean }
  | { status: 'success'; token: string }
  | { status: 'denied'; message: string }
  | { status: 'expired'; message: string }
  | { status: 'error'; message: string };

interface TbDeviceStartData {
  device_code?: string;
  code?: string;
  verification_url?: string;
  friendly_verification_url?: string;
  interval?: number;
  expires_in?: number;
  expires?: number;
}

/**
 * Start the device code flow. No auth and no client registration:
 * the `app` query parameter is how TorBox shows our name on the
 * approval page (alphanumeric only, per their docs).
 */
export async function tbDeviceStart(fetchFn?: FetchFn): Promise<TbDeviceStart> {
  const res = await guardedFetch(
    fetchFn,
    'torbox',
    TB_BASE + '/user/auth/device/start?app=IntroHater',
  );
  const txt = await res.text();
  let env: TbEnvelope<TbDeviceStartData> | null = null;
  try {
    env = txt ? (JSON.parse(txt) as TbEnvelope<TbDeviceStartData>) : null;
  } catch {
    env = null;
  }
  const d = env && env.success !== false ? env.data : undefined;
  if (!res.ok || !d || !d.device_code) {
    const detail = env ? String(env.detail || env.error || '') : '';
    throw new Error(
      'TorBox could not start the sign-in flow' +
        (detail ? ' (' + detail + ')' : '') +
        '. Try again, or paste your API key instead.',
    );
  }
  return {
    deviceCode: d.device_code,
    userCode: d.code || '',
    verificationUrl: d.verification_url || 'https://torbox.app/oauth/device',
    friendlyVerificationUrl: d.friendly_verification_url || 'torbox.app/oauth/device',
    intervalSec: typeof d.interval === 'number' && d.interval > 0 ? d.interval : 5,
    expiresInSec:
      typeof d.expires_in === 'number'
        ? d.expires_in
        : typeof d.expires === 'number'
          ? d.expires
          : 600,
  };
}

function tokenFromData(data: unknown): string | null {
  if (typeof data === 'string' && data) return data;
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    for (const k of ['token', 'api_key', 'access_token', 'key']) {
      if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    }
  }
  return null;
}

/**
 * One poll of the token endpoint. The caller drives the loop at the
 * interval from tbDeviceStart and stops at the expiry deadline; this
 * function only classifies a single answer. While the user has not
 * approved yet, TorBox answers with a not-success envelope, which is
 * reported as 'pending' unless the detail names a terminal state.
 */
export async function tbDevicePoll(
  deviceCode: string,
  fetchFn?: FetchFn,
): Promise<TbDevicePoll> {
  let res: Response;
  try {
    res = await getFetch(fetchFn)(TB_BASE + '/user/auth/device/token', {
      signal: requestSignal(),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: deviceCode }),
    });
  } catch {
    return {
      status: 'error',
      message: 'The request never reached TorBox. Check your connection and try again.',
    };
  }
  const txt = await res.text();
  let env: TbEnvelope<unknown> | null = null;
  try {
    env = txt ? (JSON.parse(txt) as TbEnvelope<unknown>) : null;
  } catch {
    env = null;
  }
  if (res.status === 429) return { status: 'pending', slowDown: true };
  if (env && env.success !== false) {
    const token = tokenFromData(env.data);
    if (token) return { status: 'success', token };
  }
  if (res.status === 404) {
    return { status: 'expired', message: 'That sign-in code is no longer valid.' };
  }
  const detail = env ? String(env.detail || env.error || '') : '';
  if (/denied|declined|revoked|rejected/i.test(detail)) {
    return { status: 'denied', message: 'TorBox said: ' + detail + '.' };
  }
  if (/expired/i.test(detail)) {
    return { status: 'expired', message: 'TorBox said: ' + detail + '.' };
  }
  if (env && env.success === false) return { status: 'pending' };
  if (!res.ok && res.status >= 500) {
    return { status: 'error', message: 'TorBox answered HTTP ' + res.status + '. Try again in a moment.' };
  }
  return { status: 'pending' };
}
