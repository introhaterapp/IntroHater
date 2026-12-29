/*
 * TorBox adapter over MCP: the same surface the IntroHater player's
 * REST TorBox provider exposes (account test, torrent list, web
 * download list, per-file download link, cache check), implemented
 * purely as MCP tool calls to https://api.torbox.app/mcp.
 *
 * Tool names: TorBox's docs state the MCP tools are generated from
 * the API's own routes, so the adapter addresses tools by their REST
 * operation IDs (from the public operation catalog):
 *
 *   getUser                 -> get_user_data
 *   getTorrentList          -> get_torrent_list
 *   getWebDownloadList      -> get_web_download_list
 *   requestTorrentLink      -> request_torrent_download_link
 *   requestWebDownloadLink  -> request_web_download_link
 *   checkTorrentCached      -> get_torrent_cached_availability_batch
 *                              (fallback: get_torrent_cached_availability)
 *
 * The live tool catalog can only be listed with a valid token (the
 * server answers 401 without one), so discovery is a runtime step:
 * pass the tools/list result to resolveTools() and the adapter will
 * refuse, in plain words, any function whose tool is absent rather
 * than inventing a name.
 *
 * The MCP link tools authenticate through the MCP session itself
 * (the Bearer header the client sends) and reject the REST form of
 * the requestdl call: the December 26, 2026 rerun answered the web
 * download link call with "Unknown arguments: redirect, token.
 * Accepted: append_name, file_id, user_ip, web_id, zip_link." So the
 * adapter passes only the arguments the tools document: the item id
 * (torrent_id, or web_id for web downloads) and the selected file's
 * file_id. The returned link is handed back to the caller and never
 * logged here.
 */

import { McpClient, McpError, type McpTool, unwrapToolResult } from './mcp.ts';

export interface TbFile {
  id: number;
  name: string;
  size?: number;
  [k: string]: unknown;
}

export interface TbTorrent {
  id: number;
  name: string;
  download_finished?: boolean;
  cached?: boolean;
  download_state?: string;
  files?: TbFile[];
  [k: string]: unknown;
}

export interface TbWebdl {
  id: number;
  name?: string;
  files?: TbFile[];
  [k: string]: unknown;
}

export interface TbAccount {
  who: string;
  plan: string;
}

export const OPERATIONS = {
  getUser: 'get_user_data',
  getTorrentList: 'get_torrent_list',
  getWebDownloadList: 'get_web_download_list',
  requestTorrentLink: 'request_torrent_download_link',
  requestWebDownloadLink: 'request_web_download_link',
  createTorrent: 'create_torrent',
  createWebDownload: 'create_web_download',
  checkCachedBatch: 'get_torrent_cached_availability_batch',
  checkCached: 'get_torrent_cached_availability',
} as const;

export type AdapterFunction = keyof typeof OPERATIONS;

/**
 * Optional operations (the transcoding pair). They are NOT part
 * of the required set: a TorBox deployment without them must not
 * fail the whole session, the transcode rung simply stays unused.
 * Tool names follow the same route-derived pattern as OPERATIONS
 * (POST/GET /stream/createstream -> create_stream).
 */
export const OPTIONAL_OPERATIONS = {
  createStream: 'create_stream',
  getStreamData: 'get_stream_data',
} as const;

export type OptionalFunction = keyof typeof OPTIONAL_OPERATIONS;

export class ToolUnavailableError extends McpError {
  constructor(fn: string, tool: string) {
    super(
      'TorBox MCP does not offer the tool this function needs (' +
        tool +
        ' for ' +
        fn +
        '). The function is not available over MCP.',
    );
    this.name = 'ToolUnavailableError';
  }
}

export class TorBoxMcpAdapter {
  private client: McpClient;
  private getToken: () => string | null;
  private catalog: Set<string> | null = null;
  private torrentFilesCache: Promise<TbTorrent[]> | null = null;
  private webdlFilesCache: Promise<TbWebdl[]> | null = null;

  constructor(client: McpClient, getToken: () => string | null) {
    this.client = client;
    this.getToken = getToken;
  }

  /**
   * Feed in the live tools/list result so missing tools fail early.
   * The cache check is reported separately from the core functions:
   * the live MCP server offers no cache check tool at all (confirmed
   * in the December 26, 2026 proof run: 88 tools, neither the batch
   * nor the single form present), so it lands in `unavailable`, a
   * clean "not offered over MCP" state the UI notes and continues
   * past, rather than in `missing` alongside functions that should
   * exist.
   */
  resolveTools(tools: McpTool[]): {
    available: string[];
    missing: string[];
    unavailable: string[];
  } {
    this.catalog = new Set(tools.map((t) => t.name));
    const available: string[] = [];
    const missing: string[] = [];
    const unavailable: string[] = [];
    (Object.keys(OPERATIONS) as AdapterFunction[]).forEach((fn) => {
      if (fn === 'checkCached' || fn === 'checkCachedBatch') return; // handled below
      if (this.catalog!.has(OPERATIONS[fn])) available.push(fn);
      else missing.push(fn);
    });
    if (
      this.catalog.has(OPERATIONS.checkCachedBatch) ||
      this.catalog.has(OPERATIONS.checkCached)
    ) {
      available.push('checkTorrentCached');
    } else {
      unavailable.push('checkTorrentCached');
    }
    return { available, missing, unavailable };
  }

  private toolFor(fn: AdapterFunction): string {
    const name = OPERATIONS[fn];
    if (this.catalog && !this.catalog.has(name)) {
      throw new ToolUnavailableError(fn, name);
    }
    return name;
  }

  private async call<T>(fn: AdapterFunction, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.client.callTool(this.toolFor(fn), args);
    return unwrapToolResult<T>(result);
  }

  /** True when the live catalog offers an optional tool. */
  hasOptional(fn: OptionalFunction): boolean {
    return this.catalog ? this.catalog.has(OPTIONAL_OPERATIONS[fn]) : false;
  }

  private async callOptional<T>(
    fn: OptionalFunction,
    args: Record<string, unknown> = {},
  ): Promise<T | null> {
    const name = OPTIONAL_OPERATIONS[fn];
    if (this.catalog && !this.catalog.has(name)) return null;
    const result = await this.client.callTool(name, args);
    return unwrapToolResult<T>(result);
  }

  /**
   * Create a transcoding stream for one torrent file (the MCP
   * form of /stream/createstream). Returns the raw result data;
   * the caller scans it for a playable URL or stream tokens.
   * Null when the tool is not offered.
   */
  async createStream(
    torrentId: number,
    fileId: number,
  ): Promise<Record<string, unknown> | null> {
    return this.callOptional<Record<string, unknown>>('createStream', {
      id: torrentId,
      type: 'torrent',
      file_id: fileId,
    });
  }

  /** Stream data for a created stream's token pair. */
  async getStreamData(
    token: string,
    presignedToken: string,
  ): Promise<Record<string, unknown> | null> {
    return this.callOptional<Record<string, unknown>>('getStreamData', {
      token,
      presigned_token: presignedToken,
    });
  }

  /** Find one of the account's torrents by its info hash. */
  async findTorrentByHash(hash: string, bustCache = false): Promise<TbTorrent | null> {
    // The files-enabled list is cached for the session, which is
    // right for browsing but fatal after an add: a caller polling
    // for a just-added torrent would read the pre-add snapshot
    // forever. bustCache drops the snapshot so the poll re-fetches.
    if (bustCache) this.torrentFilesCache = null;
    const items = await this.torrentsWithFiles();
    const want = hash.toLowerCase();
    const hit = items.find(
      (it) => typeof it.hash === 'string' && (it.hash as string).toLowerCase() === want,
    );
    return hit ?? null;
  }

  /** Mirrors tbTestKey in the REST provider. */
  async getUser(): Promise<TbAccount> {
    const d =
      (await this.call<Record<string, unknown>>('getUser')) || {};
    return {
      who: String(d.email || d.username || 'TorBox account'),
      plan:
        typeof d.premium_expires === 'string' && d.premium_expires
          ? 'premium until ' + d.premium_expires.slice(0, 10)
          : 'plan ' + (d.plan !== undefined ? String(d.plan) : 'unknown'),
    };
  }

  /**
   * List calls need more care than the other calls. In the live
   * December 26, 2026 proof run the list tools answered and the page
   * rendered every item's name and state, but no item carried a
   * usable files array, so no file could ever be picked. Two shapes
   * can cause that: the tool result's structuredContent (which
   * unwrapToolResult prefers) holding a schema-trimmed copy of the
   * data while the full data sits in the text content, or the list
   * form of the endpoint simply not embedding files. This helper
   * therefore unwraps structuredContent and text content separately
   * and keeps whichever candidate array carries the most file
   * entries, and getTorrentFiles / getWebDownloadFiles below cover
   * the second case: the same list operation called with
   * `files: true`, the switch the live tools accept for embedding
   * file entries in the list response. The list tools take no
   * per-item `id` argument at all; the December 26, 2026 rerun
   * proved that with their own validation errors, which listed the
   * accepted arguments, `files` among them.
   */
  private async callList(
    fn: AdapterFunction,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>[]> {
    const result = await this.client.callTool(this.toolFor(fn), args);
    const candidates: unknown[] = [];
    let firstError: unknown = null;
    const collect = (partial: Parameters<typeof unwrapToolResult>[0]) => {
      try {
        candidates.push(unwrapToolResult(partial));
      } catch (e) {
        if (firstError === null) firstError = e;
      }
    };
    if (result.structuredContent !== undefined) {
      collect({ structuredContent: result.structuredContent });
    }
    if (Array.isArray(result.content) && result.content.length) {
      collect({ content: result.content });
    }
    if (!candidates.length) {
      if (firstError !== null) throw firstError;
      collect(result);
    }
    let best: Record<string, unknown>[] = [];
    let bestScore = -1;
    for (const cand of candidates) {
      const items = asItemArray(cand);
      if (!items) continue;
      const score = items.reduce(
        (n, it) => n + (Array.isArray(it.files) ? it.files.length : 0),
        0,
      );
      if (score > bestScore || (score === bestScore && items.length > best.length)) {
        best = items;
        bestScore = score;
      }
    }
    return best;
  }

  async getTorrentList(args: { bypassCache?: boolean } = {}): Promise<TbTorrent[]> {
    const items = await this.callList(
      'getTorrentList',
      args.bypassCache ? { bypass_cache: true } : {},
    );
    return items.map((it) => normalizeItem(it) as TbTorrent);
  }

  async getWebDownloadList(): Promise<TbWebdl[]> {
    const items = await this.callList('getWebDownloadList');
    return items.map((it) => normalizeItem(it) as TbWebdl);
  }

  /**
   * The list operation with files enabled, fetched once per kind
   * and cached for the session: file entries for a whole account
   * ride along in one response, and every later "Show files" click
   * is served from the cache. A failed fetch clears the cache so
   * the next click retries instead of replaying the failure.
   */
  private torrentsWithFiles(): Promise<TbTorrent[]> {
    if (!this.torrentFilesCache) {
      const p = (async () => {
        const items = await this.callList('getTorrentList', {
          files: true,
          bypass_cache: true,
        });
        return items.map((it) => normalizeItem(it) as TbTorrent);
      })();
      this.torrentFilesCache = p;
      p.catch(() => {
        if (this.torrentFilesCache === p) this.torrentFilesCache = null;
      });
    }
    return this.torrentFilesCache;
  }

  private webDownloadsWithFiles(): Promise<TbWebdl[]> {
    if (!this.webdlFilesCache) {
      const p = (async () => {
        const items = await this.callList('getWebDownloadList', {
          files: true,
          bypass_cache: true,
        });
        return items.map((it) => normalizeItem(it) as TbWebdl);
      })();
      this.webdlFilesCache = p;
      p.catch(() => {
        if (this.webdlFilesCache === p) this.webdlFilesCache = null;
      });
    }
    return this.webdlFilesCache;
  }

  /**
   * Files of one torrent, matched by id out of the files-enabled
   * list response (the list tools accept no per-item lookup).
   */
  async getTorrentFiles(torrentId: number): Promise<TbFile[]> {
    const items = await this.torrentsWithFiles();
    const item = items.find((it) => Number(it.id) === Number(torrentId));
    return item ? normalizeFiles(item.files) : [];
  }

  /** Files of one web download; same files-enabled list as torrents. */
  async getWebDownloadFiles(webId: number): Promise<TbFile[]> {
    const items = await this.webDownloadsWithFiles();
    const item = items.find((it) => Number(it.id) === Number(webId));
    return item ? normalizeFiles(item.files) : [];
  }

  /**
   * Fresh (uncached) files-enabled lists, for flows that just
   * changed the account state (a magnet or link was added) and
   * cannot wait on the session cache above.
   */
  async listTorrentsWithFilesFresh(): Promise<TbTorrent[]> {
    const items = await this.callList('getTorrentList', {
      files: true,
      bypass_cache: true,
    });
    return items.map((it) => normalizeItem(it) as TbTorrent);
  }

  async listWebDownloadsWithFilesFresh(): Promise<TbWebdl[]> {
    const items = await this.callList('getWebDownloadList', {
      files: true,
      bypass_cache: true,
    });
    return items.map((it) => normalizeItem(it) as TbWebdl);
  }

  /**
   * Add a magnet to the account (the MCP form of createtorrent).
   * Returns the new torrent id when TorBox reports one.
   */
  async createTorrent(magnet: string): Promise<number | null> {
    const data = await this.call<Record<string, unknown>>('createTorrent', {
      magnet,
    });
    const id =
      data && (data.torrent_id !== undefined ? data.torrent_id : data.id);
    return typeof id === 'number' ? id : null;
  }

  /** Add a web download link (the MCP form of createwebdownload). */
  async createWebDownload(link: string): Promise<void> {
    await this.call<unknown>('createWebDownload', { link });
  }

  /**
   * Ask TorBox to open a download link for one file of a torrent.
   * Returns the CDN link string. The link is generated on TorBox's
   * side; whether it plays from the browser's own IP is the open
   * question the prototype page exists to answer. Only documented
   * arguments go out (see the header note): the torrent id and the
   * selected file's id. No token, no redirect.
   */
  async requestTorrentLink(torrentId: number, fileId?: number): Promise<string> {
    const args: Record<string, unknown> = {
      torrent_id: torrentId,
    };
    if (fileId !== undefined) args.file_id = fileId;
    const data = await this.call<unknown>('requestTorrentLink', args);
    return expectLink(data, 'torrent');
  }

  async requestWebDownloadLink(webId: number, fileId?: number): Promise<string> {
    const args: Record<string, unknown> = {
      web_id: webId,
    };
    if (fileId !== undefined) args.file_id = fileId;
    const data = await this.call<unknown>('requestWebDownloadLink', args);
    return expectLink(data, 'web download');
  }

  /**
   * Cache check, the probe Real-Debrid no longer has. Prefers the
   * batch operation (body: a hashes array); falls back to the single
   * operation (comma separated hash string). With a known catalog the
   * choice is made up front; without one, the batch is tried first
   * and the single operation is the fallback if the server refuses.
   */
  async checkTorrentCached(hashes: string[]): Promise<unknown> {
    const callBatch = async () => {
      const result = await this.client.callTool(OPERATIONS.checkCachedBatch, {
        hashes,
      });
      return unwrapToolResult(result);
    };
    const callSingle = async () => {
      const result = await this.client.callTool(OPERATIONS.checkCached, {
        hash: hashes.join(','),
        format: 'list',
      });
      return unwrapToolResult(result);
    };
    if (this.catalog) {
      if (this.catalog.has(OPERATIONS.checkCachedBatch)) return callBatch();
      if (this.catalog.has(OPERATIONS.checkCached)) return callSingle();
      throw new ToolUnavailableError('checkCached', OPERATIONS.checkCachedBatch);
    }
    try {
      return await callBatch();
    } catch {
      return callSingle();
    }
  }

}

/**
 * A list payload is normally an array of items. Accept a bare item
 * object too, as defensive tolerance for envelope shapes that hand
 * back a single record instead of a one-element array.
 */
function asItemArray(value: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(value)) {
    const items = value.filter(
      (v) => v !== null && typeof v === 'object',
    ) as Record<string, unknown>[];
    return items;
  }
  if (value !== null && typeof value === 'object' && 'id' in value) {
    return [value as Record<string, unknown>];
  }
  return null;
}

/**
 * File entries as the tools and the REST route name them: id, name,
 * size, with short_name as the name fallback. A file with no id
 * falls back to its index, which is how the link operations address
 * files when no explicit id exists.
 */
export function normalizeFiles(raw: unknown): TbFile[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f) => f !== null && typeof f === 'object')
    .map((f, i) => {
      const file = f as Record<string, unknown>;
      return {
        ...file,
        id: typeof file.id === 'number' ? file.id : i,
        name: String(file.name || file.short_name || '(unnamed file)'),
        size: typeof file.size === 'number' ? file.size : undefined,
      } as TbFile;
    });
}

function normalizeItem(item: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(item.files)) return item;
  return { ...item, files: normalizeFiles(item.files) };
}

function expectLink(data: unknown, kind: string): string {
  if (typeof data === 'string' && data.indexOf('http') === 0) return data;
  throw new McpError(
    'TorBox did not return a stream link for that ' +
      kind +
      ' file. The file may still be downloading on their side.',
  );
}
