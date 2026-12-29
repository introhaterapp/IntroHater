/*
 * Minimal MCP client for TorBox's MCP server
 * (https://api.torbox.app/mcp), Streamable HTTP transport.
 *
 * Implements just what the player needs:
 *   - initialize handshake (protocol 2025-03-26), capturing the
 *     Mcp-Session-Id response header when the server issues one and
 *     echoing it, plus Mcp-Protocol-Version, on later requests
 *   - notifications/initialized after a successful initialize
 *   - tools/list (with cursor pagination)
 *   - tools/call
 *   - Responses may be plain JSON or an SSE stream
 *     (text/event-stream); both are handled, and in an SSE stream the
 *     message whose id matches the request is the response
 *   - The OAuth token (which is the user's API key) goes in the
 *     Authorization Bearer header, per TorBox's MCP docs
 *
 * A 401 from the server is surfaced as McpAuthError so the page can
 * say plainly that the token was refused. TorBox also answers 403
 * when the account has AI features turned off; that is surfaced as
 * an McpError carrying the status and the server's body text.
 *
 * Fetch is injectable for Node unit tests.
 */

import { requestSignal } from '../resolver';

export type FetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export class McpError extends Error {
  status?: number;
  rpcCode?: number;
  body?: string;
  constructor(
    message: string,
    opts?: { status?: number; rpcCode?: number; body?: string },
  ) {
    super(message);
    this.name = 'McpError';
    this.status = opts?.status;
    this.rpcCode = opts?.rpcCode;
    this.body = opts?.body;
  }
}

export class McpAuthError extends McpError {
  constructor(message: string, opts?: { status?: number; body?: string }) {
    super(message, opts);
    this.name = 'McpAuthError';
  }
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [k: string]: unknown;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Parse an SSE body and return the JSON-RPC message with the wanted id. */
export function pickFromSse(text: string, id: number): JsonRpcResponse {
  let found: JsonRpcResponse | null = null;
  let last: JsonRpcResponse | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const msg = JSON.parse(payload) as JsonRpcResponse;
      if (msg && (msg.result !== undefined || msg.error !== undefined)) {
        last = msg;
        if (msg.id === id) found = msg;
      }
    } catch {
      /* not JSON, ignore the line */
    }
  }
  const chosen = found || last;
  if (!chosen) {
    throw new McpError('The MCP server answered with an event stream that held no JSON-RPC response.');
  }
  return chosen;
}

export interface McpClientOptions {
  endpoint?: string;
  getToken: () => string | null;
  fetchFn?: FetchFn;
  clientName?: string;
  clientVersion?: string;
}

export class McpClient {
  private endpoint: string;
  private getToken: () => string | null;
  private fetchFn: FetchFn;
  private clientName: string;
  private clientVersion: string;
  private nextId = 1;
  private sessionId: string | null = null;
  private negotiatedVersion: string | null = null;
  serverInfo: Record<string, unknown> | null = null;

  constructor(opts: McpClientOptions) {
    this.endpoint = opts.endpoint ?? 'https://api.torbox.app/mcp';
    this.getToken = opts.getToken;
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.clientName = opts.clientName ?? 'IntroHater';
    this.clientVersion = opts.clientVersion ?? '1.0.0';
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extra,
    };
    const token = this.getToken();
    if (token) h.Authorization = 'Bearer ' + token;
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    if (this.negotiatedVersion) h['Mcp-Protocol-Version'] = this.negotiatedVersion;
    return h;
  }

  private async post(
    payload: Record<string, unknown>,
    isNotification: boolean,
  ): Promise<{ res: Response; text: string }> {
    const res = await this.fetchFn(this.endpoint, {
      signal: requestSignal(),
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (res.status === 401) {
      throw new McpAuthError(
        'TorBox MCP refused the token (HTTP 401). The token may be missing, reset, or wrong.',
        { status: 401, body: text },
      );
    }
    if (!isNotification && !res.ok) {
      throw new McpError('TorBox MCP answered HTTP ' + res.status + '.', {
        status: res.status,
        body: text,
      });
    }
    return { res, text };
  }

  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const { res, text } = await this.post(
      { jsonrpc: '2.0', id, method, params: params ?? {} },
      false,
    );
    let msg: JsonRpcResponse;
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('text/event-stream')) {
      msg = pickFromSse(text, id);
    } else {
      try {
        msg = JSON.parse(text) as JsonRpcResponse;
      } catch {
        throw new McpError('The MCP server answered with a body that is not JSON.', {
          status: res.status,
          body: text,
        });
      }
    }
    if (msg.error) {
      throw new McpError('TorBox MCP error ' + msg.error.code + ': ' + msg.error.message, {
        rpcCode: msg.error.code,
        body: text,
      });
    }
    return msg.result as T;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, params: params ?? {} }, true);
  }

  async initialize(): Promise<Record<string, unknown>> {
    const result = await this.request<Record<string, unknown>>('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: this.clientName, version: this.clientVersion },
    });
    if (result && typeof result.protocolVersion === 'string') {
      this.negotiatedVersion = result.protocolVersion;
    }
    this.serverInfo = (result?.serverInfo as Record<string, unknown>) || null;
    await this.notify('notifications/initialized');
    return result;
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request<{ tools: McpTool[]; nextCursor?: string }>(
        'tools/list',
        cursor ? { cursor } : {},
      );
      if (page && Array.isArray(page.tools)) tools.push(...page.tools);
      cursor = page?.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpToolCallResult> {
    const result = await this.request<McpToolCallResult>('tools/call', {
      name,
      arguments: args,
    });
    if (result && result.isError) {
      const text =
        (result.content || [])
          .map((c) => c.text || '')
          .filter(Boolean)
          .join(' ') || 'the tool reported an error';
      throw new McpError('TorBox tool ' + name + ' failed: ' + text);
    }
    return result;
  }
}

/**
 * TorBox tool results carry the REST envelope as JSON text content:
 * { success, error, detail, data }. Unwrap that to data, or return
 * structuredContent, or the parsed text, in that order.
 */
export function unwrapToolResult<T = unknown>(result: McpToolCallResult): T {
  if (result.structuredContent !== undefined) {
    return unwrapEnvelope(result.structuredContent) as T;
  }
  const texts = (result.content || [])
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string);
  for (const text of texts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue; /* not JSON, keep looking */
    }
    return unwrapEnvelope(parsed) as T;
  }
  if (texts.length) return texts.join('\n') as unknown as T;
  return result as unknown as T;
}

function unwrapEnvelope(value: unknown): unknown {
  if (value && typeof value === 'object' && 'success' in (value as Record<string, unknown>)) {
    const env = value as { success?: boolean; error?: unknown; detail?: unknown; data?: unknown };
    if (env.success === false) {
      throw new McpError(
        'TorBox said: ' + String(env.detail || env.error || 'the call failed') + '.',
      );
    }
    return env.data;
  }
  return value;
}
