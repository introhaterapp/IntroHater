/**
 * Debrid provider clients for the web player: Real-Debrid and TorBox.
 *
 * A TypeScript port of the prototype's provider layer
 * (~/workspace/introhater-webplayer/prototype.html), with the fetch
 * function injectable so the node test suite can drive every flow
 * against stub responses. On this web surface the clients are
 * dormant by design: neither provider answers web pages (SPEC v2
 * sections 3 and 11), the connect panels are gated, and no key is
 * ever collected here, so no call below is reachable from the web
 * UI. The code is the shared core, kept identical to the
 * extension's, where the calls do run.
 *
 * The user's key is passed in per call by the player page, which is
 * the only place it is stored (extension storage, lib/debrid/store).
 * It is sent only to the provider's own API, with the one documented
 * exception of TorBox requestdl, which takes the key as a `token`
 * query parameter by the provider's own design; those URLs are never
 * copied or logged here.
 *
 * TorBox connect supports two routes to the same token:
 *   - the device code flow (primary): GET /user/auth/device/start,
 *     then poll POST /user/auth/device/token. Per TorBox's auth docs
 *     the token it returns IS the user's API key, so everything
 *     downstream is identical to a pasted key. The device flow needs
 *     no client registration; the RFC 7591 dynamic registration in
 *     TorBox's docs belongs to their separate authorization-code flow.
 *   - pasting the API key (fallback).
 */
import type { FetchFn } from '../resolver';
// Extension on the runtime import so the node test suite can resolve
// it directly (the build's bundler resolution accepts it too).
import { baseName, fmtSize, formBody, isVideo, sleep } from './parse.ts';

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
    return await getFetch(fetchFn)(url, init);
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

export async function tbTestKey(key: string, fetchFn?: FetchFn): Promise<TbAccount> {
  const d =
    (await tbCall<{ email?: string; username?: string; premium_expires?: string; plan?: number }>(
      key,
      '/user/me',
      {},
      fetchFn,
    )) || {};
  return {
    who: d.email || d.username || 'TorBox account',
    plan: d.premium_expires
      ? 'premium until ' + String(d.premium_expires).slice(0, 10)
      : 'plan ' + (d.plan !== undefined ? d.plan : 'unknown'),
  };
}

async function playTbFile(
  key: string,
  kind: 'torrent' | 'webdl',
  itemId: number,
  fileId: number,
  name: string,
  fetchFn?: FetchFn,
): Promise<PlayResult> {
  const base = kind === 'webdl' ? '/webdl/requestdl' : '/torrents/requestdl';
  const idParam = kind === 'webdl' ? 'webdl_id' : 'torrent_id';
  const path =
    base +
    '?token=' +
    encodeURIComponent(key) +
    '&' +
    idParam +
    '=' +
    encodeURIComponent(itemId) +
    '&file_id=' +
    encodeURIComponent(fileId) +
    '&redirect=false';
  const url = await tbCall<string>(key, path, {}, fetchFn);
  if (typeof url !== 'string' || url.indexOf('http') !== 0) {
    throw new Error('TorBox did not return a stream link. The file may still be downloading on their side.');
  }
  return { url, name };
}

export async function tbCloudRows(key: string, fetchFn?: FetchFn): Promise<FileRow[]> {
  const rows: FileRow[] = [];
  const torrents = await tbCall<TbTorrent[]>(key, '/torrents/mylist?bypass_cache=true', {}, fetchFn);
  (Array.isArray(torrents) ? torrents : []).forEach((t) => {
    (t.files || [])
      .filter((f) => isVideo(f.name))
      .forEach((f) => {
        const ready = !!(t.download_finished || t.cached);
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
  });
  const webdls = await tbCall<TbWebdl[]>(key, '/webdl/mylist', {}, fetchFn);
  (Array.isArray(webdls) ? webdls : []).forEach((w) => {
    (w.files || [])
      .filter((f) => isVideo(f.name))
      .forEach((f) => {
        rows.push({
          title: baseName(f.name),
          sub: 'Web download · ' + fmtSize(f.size),
          play: () => playTbFile(key, 'webdl', w.id, f.id, f.name, fetchFn),
        });
      });
  });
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
  const fd = new FormData();
  fd.append('magnet', magnet);
  const data = await tbCall<{ torrent_id?: number; id?: number }>(
    key,
    '/torrents/createtorrent',
    { method: 'POST', body: fd },
    fetchFn,
  );
  const tid = data && (data.torrent_id || data.id);
  if (!tid) throw new Error('TorBox accepted the magnet but gave no torrent id back.');
  let tries = 0;
  for (;;) {
    tries++;
    const t = await tbCall<TbTorrent[] | TbTorrent>(
      key,
      '/torrents/mylist?bypass_cache=true&id=' + encodeURIComponent(tid),
      {},
      fetchFn,
    );
    const tor = Array.isArray(t) ? t[0] : t;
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
  const fd = new FormData();
  fd.append('link', link);
  await tbCall(key, '/webdl/createwebdl', { method: 'POST', body: fd }, fetchFn);
  const list = await tbCall<TbWebdl[]>(key, '/webdl/mylist?bypass_cache=true', {}, fetchFn);
  const items = Array.isArray(list) ? list : [];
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
  const t = await tbCall<TbTorrent[] | (TbTorrent & { progress?: number; download_speed?: number; eta?: number })>(
    key,
    '/torrents/mylist?bypass_cache=true&id=' + encodeURIComponent(torrentId),
    {},
    fetchFn,
  );
  const tor = (Array.isArray(t) ? t[0] : t) as
    | (TbTorrent & { progress?: number; download_speed?: number; eta?: number })
    | undefined;
  if (!tor) return { status: 'missing', pct: null, speedBps: null, etaSec: null, ready: false };
  return {
    status: tor.download_state || 'working',
    pct: typeof tor.progress === 'number' ? tor.progress : null,
    speedBps: typeof tor.download_speed === 'number' ? tor.download_speed : null,
    etaSec: typeof tor.eta === 'number' ? tor.eta : null,
    ready: !!(tor.download_finished || tor.cached),
  };
}

/**
 * TorBox cache probe: which of these info hashes TorBox already
 * has cached. This is the availability check Real-Debrid no longer
 * offers. Unknown hashes (any failure) come back absent from the
 * map, which callers must read as "unknown", never "uncached".
 */
export async function tbCheckCached(
  key: string,
  hashes: string[],
  fetchFn?: FetchFn,
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  const wanted = [...new Set(hashes.map((h) => h.toLowerCase()))].filter((h) =>
    /^[a-f0-9]{40}$/.test(h),
  );
  if (!wanted.length) return out;
  const qs = wanted.map((h) => 'hash=' + encodeURIComponent(h)).join('&');
  const data = await tbCall<Record<string, unknown>>(key, '/torrents/checkcached?' + qs, {}, fetchFn);
  if (data && typeof data === 'object') {
    for (const h of wanted) {
      const v = (data as Record<string, unknown>)[h];
      if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        out.set(h, o.cached === true || o.download_finished === true);
      } else if (typeof v === 'boolean') {
        out.set(h, v);
      }
    }
  }
  return out;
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
