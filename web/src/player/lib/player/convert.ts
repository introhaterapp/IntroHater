// In-browser format conversion, the player's last-resort rung.
//
// Some files a user's own sources return cannot play in any
// browser: an MKV container, or audio in AC3, DTS or EAC3. This
// module converts such a file right here in the page, using a
// WebAssembly build of FFmpeg (libav.js, custom "introhater-remux"
// variant, LGPL: see /libav/LICENSE.txt). The video stream is
// copied untouched; only audio the browser cannot decode is
// re-encoded, to AAC. The file is pulled over HTTP Range requests
// and never uploaded anywhere; conversion happens entirely on the
// user's device, and nothing about it touches IntroHater servers.
//
// The output is a Blob URL for a complete MP4. The whole output is
// held in memory, so inputs are capped: past the cap the rung
// declines and the ladder moves on.

/* eslint-disable @typescript-eslint/no-explicit-any */

type LibAVInstance = any;

const ENGINE_BASE = '/libav/';
const ENGINE_LOADER = 'libav-introhater-remux.js';
const MAX_INPUT_BYTES = 1_500_000_000; // ~1.5 GB

let loaderPromise: Promise<void> | null = null;
function loadEngineScript(): Promise<void> {
  if ((window as any).LibAV) return Promise.resolve();
  if (loaderPromise) return loaderPromise;
  loaderPromise = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = ENGINE_BASE + ENGINE_LOADER;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('engine-load-failed'));
    document.head.appendChild(s);
  });
  return loaderPromise;
}

/* Engine start mode. libav.js defaults to a background worker,
 * which starts in under a second on desktop browsers but, as
 * proven on the owner's iPhone (Dec 27, 2026), never starts at
 * all inside iOS WKWebView: LibAV() simply never resolves, and
 * every conversion hung at the progress card's 1% floor. The
 * direct (no-worker) mode starts fine there. Strategy: on the
 * iOS signature (ManagedMediaSource present, MediaSource
 * absent) go direct immediately; everywhere else race the
 * worker start against a bounded timeout and fall back to
 * direct. The winning mode is cached for the page session. */
let engineOpts: Record<string, unknown> | null = null;

async function createEngine(): Promise<LibAVInstance> {
  const LibAV = (window as any).LibAV;
  if (!LibAV) throw new Error('engine-missing');
  if (engineOpts) return LibAV.LibAV(engineOpts);
  const w = window as any;
  if (!w.MediaSource && w.ManagedMediaSource) {
    engineOpts = { noworker: true };
    return LibAV.LibAV(engineOpts);
  }
  const workerAttempt: Promise<LibAVInstance> = LibAV.LibAV();
  try {
    const av = await Promise.race([
      workerAttempt,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('engine-start-timeout')), 12_000),
      ),
    ]);
    engineOpts = {};
    return av;
  } catch {
    // A late-resolving worker instance would leak; terminate
    // it if it ever arrives.
    workerAttempt.then(
      (av) => {
        try {
          if (av && typeof av.terminate === 'function') av.terminate();
        } catch {
          /* nothing to clean */
        }
      },
      () => {},
    );
    engineOpts = { noworker: true };
    return LibAV.LibAV(engineOpts);
  }
}

async function inputSize(url: string): Promise<number> {
  try {
    const head = await fetch(url, { method: 'HEAD' });
    const len = Number(head.headers.get('Content-Length'));
    if (head.ok && Number.isFinite(len) && len > 0) return len;
  } catch {
    /* fall through to the range probe */
  }
  let probe: Response;
  try {
    probe = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  } catch {
    // The host would not let this page read the file at all
    // (cross-origin reads refused). The caller reports this
    // distinctly from a file that merely misbehaves.
    throw new Error('read-refused');
  }
  const range = probe.headers.get('Content-Range');
  if (range) {
    const total = Number(range.split('/')[1]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  const len = Number(probe.headers.get('Content-Length'));
  if (probe.ok && Number.isFinite(len) && len > 0) return len;
  throw new Error('size-unknown');
}

const AAC_CODEC_ID = 86018;
const HEVC_CODEC_ID = 172;
const AVERROR_EOF = -541478725;
const EAGAIN = -11;

export interface ConvertProgress {
  /** 0..1, share of the input consumed so far. */
  fraction: number;
}

/**
 * Convert the file at `url` into a playable MP4.
 * Resolves to an object URL for the converted MP4.
 * Throws on any failure; the caller falls through to the ladder.
 */
export async function convertToMp4(
  url: string,
  opts: { onProgress?: (p: ConvertProgress) => void } = {},
): Promise<string> {
  const size = await inputSize(url);
  if (size > MAX_INPUT_BYTES) throw new Error('too-large');

  await loadEngineScript();
  const av: LibAVInstance = await createEngine();
  const ioState = { readFailed: false, stalled: false, lastProgressAt: Date.now() };
  try {
    return await runConversion(av, url, size, opts, ioState);
  } catch (e) {
    if (ioState.stalled) throw new Error('read-stalled');
    if (ioState.readFailed) throw new Error('read-refused');
    throw e;
  } finally {
    try {
      if (av && typeof av.terminate === 'function') av.terminate();
    } catch {
      /* the worker is gone either way */
    }
  }
}

async function runConversion(
  av: LibAVInstance,
  url: string,
  size: number,
  opts: { onProgress?: (p: ConvertProgress) => void },
  ioState: { readFailed: boolean; stalled: boolean; lastProgressAt: number },
): Promise<string> {
  // Stall watchdog. A block fetch that never completes (a host
  // that stops answering, a browser that quietly drops the
  // request) leaves the demuxer waiting forever and the
  // conversion frozen at whatever percentage it reached. If no
  // block has landed for STALL_MS, the race rejects and the
  // caller in convertToMp4 terminates the worker, so the
  // ladder moves on instead of sticking on a dead read.
  const STALL_MS = 30_000;
  const body = runConversionBody(av, url, size, opts, ioState);
  body.catch(() => {
    /* the race reports the outcome; a late body failure is moot */
  });
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  const stall = new Promise<never>((_resolve, reject) => {
    stallTimer = setInterval(() => {
      if (Date.now() - ioState.lastProgressAt > STALL_MS) {
        ioState.stalled = true;
        reject(new Error('read-stalled'));
      }
    }, 5_000);
  });
  try {
    return await Promise.race([body, stall]);
  } finally {
    if (stallTimer) clearInterval(stallTimer);
  }
}

async function runConversionBody(
  av: LibAVInstance,
  url: string,
  size: number,
  opts: { onProgress?: (p: ConvertProgress) => void },
  ioState: { readFailed: boolean; stalled: boolean; lastProgressAt: number },
): Promise<string> {
  let fetched = 0;
  await av.mkblockreaderdev('in.mkv', size);
  av.onblockread = (name: string, pos: number, length: number) => {
    const end = Math.min(pos + length - 1, size - 1);
    fetch(url, { headers: { Range: 'bytes=' + pos + '-' + end } })
      .then((r) => {
        if (!r.ok && r.status !== 206) throw new Error('range-' + r.status);
        return r.arrayBuffer();
      })
      .then((buf) => {
        fetched += buf.byteLength;
        ioState.lastProgressAt = Date.now();
        if (opts.onProgress) {
          opts.onProgress({ fraction: Math.min(0.98, fetched / size) });
        }
        return av.ff_block_reader_dev_send(name, pos, new Uint8Array(buf));
      })
      .catch(() => {
        ioState.readFailed = true;
        return av.ff_block_reader_dev_send(name, pos, null, { errorCode: -5 });
      });
  };

  const [fmtCtx, streams] = await av.ff_init_demuxer_file('in.mkv');
  const vStream = streams.find((s: any) => s.codec_type === 0);
  const aStream = streams.find((s: any) => s.codec_type === 1);
  if (!vStream) throw new Error('no-video-stream');
  const chosen: any[] = aStream ? [vStream, aStream] : [vStream];
  const outIndex = new Map(chosen.map((s: any, i: number) => [s.index, i]));

  const transcodeAudio = !!(aStream && aStream.codec_id !== AAC_CODEC_ID);
  let dec: any = null;
  let enc: any = null;
  let graph: any = null;
  const muxerStreams: any[] = [];
  for (const s of chosen) {
    if (transcodeAudio && s === aStream) continue;
    muxerStreams.push([s.codecpar, s.time_base_num, s.time_base_den]);
  }
  if (transcodeAudio && aStream) {
    const [, dCtx, dPkt, dFrame] = await av.ff_init_decoder(aStream.codec_id, {
      codecpar: aStream.codecpar,
      time_base: [aStream.time_base_num, aStream.time_base_den],
    });
    const srcRate = await av.AVCodecContext_sample_rate(dCtx);
    const srcFmt = await av.AVCodecContext_sample_fmt(dCtx);
    const srcLayout = await av.AVCodecContext_channel_layout(dCtx);
    const srcCh = await av.AVCodecContext_channels(dCtx);
    const [, gSrc, gSink] = await av.ff_init_filter_graph(
      'aresample',
      {
        type: 1,
        sample_rate: srcRate,
        sample_fmt: srcFmt,
        channel_layout: srcLayout,
        time_base: [aStream.time_base_num, aStream.time_base_den],
      },
      { type: 1, sample_fmt: 8, channel_layout: srcLayout, sample_rate: 48000 },
    );
    const [, eCtx, eFrame, ePkt] = await av.ff_init_encoder('aac', {
      ctx: {
        bit_rate: srcCh > 2 ? 192000 : 160000,
        sample_fmt: 8,
        sample_rate: 48000,
        channel_layout: srcLayout,
        channels: srcCh,
      },
      time_base: [1, 48000],
    });
    await av.av_buffersink_set_frame_size(
      gSink,
      (await av.AVCodecContext_frame_size(eCtx)) || 1024,
    );
    const encPar = await av.avcodec_parameters_alloc();
    await av.avcodec_parameters_from_context(encPar, eCtx);
    muxerStreams.splice(outIndex.get(aStream.index) ?? muxerStreams.length, 0, [
      encPar,
      1,
      48000,
    ]);
    dec = { ctx: dCtx, pkt: dPkt, frame: dFrame };
    enc = { ctx: eCtx, frame: eFrame, pkt: ePkt };
    graph = { src: gSrc, sink: gSink };
  }

  const [oc, , pb, outStreams] = await av.ff_init_muxer(
    { format_name: 'mp4', filename: 'out.mp4', open: true, codecpars: true },
    muxerStreams,
  );
  // Apple players reject the hev1 tag the mov muxer picks for
  // HEVC by default; the same stream tagged hvc1 plays.
  const vOutIdx = chosen.findIndex((s: any) => s.codec_type === 0);
  if (vOutIdx >= 0 && chosen[vOutIdx].codec_id === HEVC_CODEC_ID) {
    const tag = 'hvc1'
      .split('')
      .reduce((acc: number, ch: string, i: number) => acc | (ch.charCodeAt(0) << (8 * i)), 0);
    await av.AVCodecParameters_codec_tag_s(
      await av.AVStream_codecpar(outStreams[vOutIdx]),
      tag,
    );
  }
  await av.avformat_write_header(oc, 0);

  const pkt = await av.av_packet_alloc();
  for (;;) {
    const [res, byStream] = await av.ff_read_frame_multi(fmtCtx, pkt, {
      limit: 8 * 1024 * 1024,
    });
    const batch: any[] = [];
    let audioPkts: any[] | null = null;
    for (const key of Object.keys(byStream)) {
      const idx = Number(key);
      if (!outIndex.has(idx)) continue;
      if (transcodeAudio && aStream && idx === aStream.index) {
        audioPkts = byStream[key];
        continue;
      }
      for (const p of byStream[key]) {
        p.stream_index = outIndex.get(idx);
        batch.push(p);
      }
    }
    if (audioPkts && audioPkts.length && dec && enc && graph && aStream) {
      const frames = await av.ff_decode_filter_multi(
        dec.ctx,
        graph.src,
        graph.sink,
        dec.pkt,
        dec.frame,
        audioPkts,
        {},
      );
      if (frames.length) {
        const encPkts = await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, frames, {});
        for (const p of encPkts) {
          p.stream_index = outIndex.get(aStream.index);
          batch.push(p);
        }
      }
    }
    if (batch.length) await av.ff_write_multi(oc, pkt, batch);
    if (res === AVERROR_EOF) break;
    if (res < 0 && res !== EAGAIN && batch.length === 0) break;
  }
  if (transcodeAudio && dec && enc && graph && aStream) {
    const tailFrames = await av.ff_decode_filter_multi(
      dec.ctx,
      graph.src,
      graph.sink,
      dec.pkt,
      dec.frame,
      [],
      { fin: true },
    );
    const tail: any[] = [];
    if (tailFrames.length) {
      tail.push(...(await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, tailFrames, {})));
    }
    tail.push(...(await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, [], { fin: true })));
    for (const p of tail) p.stream_index = outIndex.get(aStream.index);
    if (tail.length) await av.ff_write_multi(oc, pkt, tail);
  }
  await av.av_write_trailer(oc);
  await av.ff_free_muxer(oc, pb);
  const out = await av.readFile('out.mp4');
  if (opts.onProgress) opts.onProgress({ fraction: 1 });
  return URL.createObjectURL(new Blob([out], { type: 'video/mp4' }));
}

/* ------------------------------------------------------------------ */
/* Streaming conversion: fragmented MP4 into a MediaSource buffer,    */
/* so playback starts on the first fragment instead of after the      */
/* whole file. Same engine and input side as convertToMp4; only the   */
/* muxer tail differs (writer device output, fragmentation via        */
/* av_opt_set, small read batches so fragments interleave). Proven    */
/* by the streaming prototype (~/workspace/introhater-webplayer/      */
/* streaming-prototype/FINDINGS.md).                                  */
/*                                                                    */
/* Contract: the promise resolves with a handle once the first        */
/* fragment has appended and playback has been started. Failures      */
/* before that point reject (typed like convertToMp4, plus            */
/* 'stream-unsupported') so the caller can fall back to the whole     */
/* file path. Failures after playback starts are reported through     */
/* onError and end the attempt; there is no mid-stream fallback.      */
/* ------------------------------------------------------------------ */

export interface ConvertStreamCallbacks {
  onProgress?: (p: ConvertProgress) => void;
  /** Playback of the converted copy has started. */
  onFirstFrame?: () => void;
  /** The stream failed after playback started. */
  onError?: (e: Error) => void;
  /** Diagnostic stage notes (engine ready, file opened, first
   * packets read), so a stuck conversion says where it stuck. */
  onStage?: (stage: string) => void;
}

export interface ConvertStreamHandle {
  /** Stop the conversion worker and release the media URL. */
  detach(): void;
}

const H264_CODEC_ID = 27;

function mediaSourceCtor(): any {
  const w = window as any;
  return w.MediaSource || w.ManagedMediaSource || null;
}

export async function convertToMp4Stream(
  url: string,
  video: HTMLVideoElement,
  opts: ConvertStreamCallbacks = {},
): Promise<ConvertStreamHandle> {
  const MS = mediaSourceCtor();
  if (!MS) throw new Error('stream-unsupported');
  const size = await inputSize(url);
  if (size > MAX_INPUT_BYTES) throw new Error('too-large');

  await loadEngineScript();
  const av: LibAVInstance = await createEngine();
  if (opts.onStage) opts.onStage('conversion engine ready');
  const ioState = { readFailed: false, stalled: false, lastProgressAt: Date.now() };

  let objectUrl: string | null = null;
  let terminated = false;
  const terminateAv = () => {
    if (terminated) return;
    terminated = true;
    try {
      if (typeof av.terminate === 'function') av.terminate();
    } catch {
      /* the worker is gone either way */
    }
  };
  const handle: ConvertStreamHandle = {
    detach() {
      terminateAv();
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          /* already gone */
        }
        objectUrl = null;
      }
    },
  };

  let started = false;
  let resolveStart: (() => void) | null = null;
  let rejectStart: ((e: Error) => void) | null = null;
  const startPromise = new Promise<void>((resolve, reject) => {
    resolveStart = resolve;
    rejectStart = reject;
  });
  const fail = (e: Error) => {
    if (!started) {
      if (rejectStart) rejectStart(e);
    } else if (opts.onError) {
      opts.onError(e);
    }
  };

  // Stall watchdog, same rule as the whole file path: no block
  // landed for 30s means the read is dead.
  const stallTimer = setInterval(() => {
    if (Date.now() - ioState.lastProgressAt > 30_000) {
      ioState.stalled = true;
      fail(new Error('read-stalled'));
      terminateAv();
    }
  }, 5_000);

  const body = runStreamBody(av, url, size, video, MS, ioState, opts, {
    onStarted(objectUrlFromBody: string) {
      objectUrl = objectUrlFromBody;
      started = true;
      if (resolveStart) resolveStart();
    },
    onDone() {
      clearInterval(stallTimer);
      // The worker is idle once every fragment is appended;
      // the appended bytes live in the MediaSource, so the
      // engine can go. The object URL stays until detach.
      terminateAv();
    },
  });
  body.catch((e: unknown) => {
    clearInterval(stallTimer);
    const err = e instanceof Error ? e : new Error(String(e));
    if (ioState.stalled) fail(new Error('read-stalled'));
    else if (ioState.readFailed) fail(new Error('read-refused'));
    else fail(err);
    if (!started) {
      terminateAv();
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          /* already gone */
        }
        objectUrl = null;
      }
    }
  });

  try {
    await startPromise;
  } catch (e) {
    clearInterval(stallTimer);
    throw e;
  }
  return handle;
}

interface StreamBodyHooks {
  onStarted(objectUrl: string): void;
  onDone(): void;
}

async function streamCodecString(
  av: LibAVInstance,
  vStream: any,
  aStream: any,
  transcodeAudio: boolean,
): Promise<string | null> {
  let vStr: string | null = null;
  try {
    const exPtr = await av.AVCodecParameters_extradata(vStream.codecpar);
    const exSize = await av.AVCodecParameters_extradata_size(vStream.codecpar);
    if (exPtr && exSize > 4) {
      const ex = await av.copyout_u8(exPtr, exSize);
      if (vStream.codec_id === H264_CODEC_ID) {
        const hex = (b: number) => ('0' + b.toString(16)).slice(-2).toUpperCase();
        vStr = 'avc1.' + hex(ex[1]) + hex(ex[2]) + hex(ex[3]);
      } else if (vStream.codec_id === HEVC_CODEC_ID) {
        // The full hvc1 parameter string needs the hvcC arrays;
        // the common profile shape is accepted or rejected by
        // isTypeSupported, and a wrong guess lands on the whole
        // file path, which handles HEVC well.
        vStr = 'hvc1.1.6.L120.90';
      }
    }
  } catch {
    vStr = null;
  }
  if (!vStr && vStream.codec_id === H264_CODEC_ID) vStr = 'avc1.640028';
  if (!vStr) return null;
  if (!aStream) return vStr;
  let aot = 2;
  if (!transcodeAudio) {
    try {
      const aPtr = await av.AVCodecParameters_extradata(aStream.codecpar);
      const aSize = await av.AVCodecParameters_extradata_size(aStream.codecpar);
      if (aPtr && aSize >= 1) {
        const aEx = await av.copyout_u8(aPtr, aSize);
        aot = aEx[0] >> 3;
      }
    } catch {
      aot = 2;
    }
  }
  return vStr + ', mp4a.40.' + aot;
}

/** Parse complete top level boxes in the staged bytes. */
function scanBoxes(buf: Uint8Array, maxEnd: number): { type: string; start: number; size: number }[] {
  const boxes: { type: string; start: number; size: number }[] = [];
  let off = 0;
  while (off + 8 <= maxEnd) {
    const size32 = ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    let size = size32;
    let header = 8;
    if (size32 === 1 && off + 16 <= maxEnd) {
      size = 0;
      for (let i = 0; i < 8; i++) size = size * 256 + buf[off + 8 + i];
      header = 16;
    } else if (size32 === 0) {
      size = maxEnd - off;
    }
    if (size < header || off + size > maxEnd) break;
    boxes.push({ type, start: off, size });
    off += size;
  }
  return boxes;
}

async function runStreamBody(
  av: LibAVInstance,
  url: string,
  size: number,
  video: HTMLVideoElement,
  MS: any,
  ioState: { readFailed: boolean; stalled: boolean; lastProgressAt: number },
  opts: ConvertStreamCallbacks,
  hooks: StreamBodyHooks,
): Promise<void> {
  let fetched = 0;
  await av.mkblockreaderdev('in.mkv', size);
  av.onblockread = (name: string, pos: number, length: number) => {
    const end = Math.min(pos + length - 1, size - 1);
    fetch(url, { headers: { Range: 'bytes=' + pos + '-' + end } })
      .then((r) => {
        if (!r.ok && r.status !== 206) throw new Error('range-' + r.status);
        return r.arrayBuffer();
      })
      .then((buf) => {
        fetched += buf.byteLength;
        ioState.lastProgressAt = Date.now();
        if (opts.onProgress) {
          opts.onProgress({ fraction: Math.min(0.98, fetched / size) });
        }
        return av.ff_block_reader_dev_send(name, pos, new Uint8Array(buf));
      })
      .catch(() => {
        ioState.readFailed = true;
        return av.ff_block_reader_dev_send(name, pos, null, { errorCode: -5 });
      });
  };

  const [fmtCtx, streams] = await av.ff_init_demuxer_file('in.mkv');
  const vStream = streams.find((s: any) => s.codec_type === 0);
  const aStream = streams.find((s: any) => s.codec_type === 1);
  if (!vStream) throw new Error('no-video-stream');
  if (vStream.codec_id !== H264_CODEC_ID && vStream.codec_id !== HEVC_CODEC_ID) {
    throw new Error('stream-unsupported');
  }
  const chosen: any[] = aStream ? [vStream, aStream] : [vStream];
  const outIndex = new Map(chosen.map((s: any, i: number) => [s.index, i]));
  const transcodeAudio = !!(aStream && aStream.codec_id !== AAC_CODEC_ID);
  if (opts.onStage) {
    const names: Record<number, string> = {
      27: 'H.264', 172: 'HEVC', 86018: 'AAC', 86019: 'AC3', 86020: 'EAC3',
      86021: 'DTS', 86017: 'MP3', 86076: 'TrueHD', 86028: 'FLAC',
    };
    const vn = names[vStream.codec_id] || 'codec ' + vStream.codec_id;
    const an = aStream ? names[aStream.codec_id] || 'codec ' + aStream.codec_id : 'no';
    opts.onStage(
      'file opened: ' + vn + ' video, ' + an + ' audio' +
        (transcodeAudio ? ', converting the audio' : ''),
    );
  }

  const codecs = await streamCodecString(av, vStream, aStream, transcodeAudio);
  if (!codecs) throw new Error('stream-unsupported');
  const mime = 'video/mp4; codecs="' + codecs + '"';
  if (!MS.isTypeSupported(mime)) throw new Error('stream-unsupported');

  // Audio chain, identical to the whole file path.
  let dec: any = null;
  let enc: any = null;
  let graph: any = null;
  const muxerStreams: any[] = [];
  for (const s of chosen) {
    if (transcodeAudio && s === aStream) continue;
    muxerStreams.push([s.codecpar, s.time_base_num, s.time_base_den]);
  }
  if (transcodeAudio && aStream) {
    const [, dCtx, dPkt, dFrame] = await av.ff_init_decoder(aStream.codec_id, {
      codecpar: aStream.codecpar,
      time_base: [aStream.time_base_num, aStream.time_base_den],
    });
    const srcRate = await av.AVCodecContext_sample_rate(dCtx);
    const srcFmt = await av.AVCodecContext_sample_fmt(dCtx);
    const srcLayout = await av.AVCodecContext_channel_layout(dCtx);
    const srcCh = await av.AVCodecContext_channels(dCtx);
    const [, gSrc, gSink] = await av.ff_init_filter_graph(
      'aresample',
      {
        type: 1,
        sample_rate: srcRate,
        sample_fmt: srcFmt,
        channel_layout: srcLayout,
        time_base: [aStream.time_base_num, aStream.time_base_den],
      },
      { type: 1, sample_fmt: 8, channel_layout: srcLayout, sample_rate: 48000 },
    );
    const [, eCtx, eFrame, ePkt] = await av.ff_init_encoder('aac', {
      ctx: {
        bit_rate: srcCh > 2 ? 192000 : 160000,
        sample_fmt: 8,
        sample_rate: 48000,
        channel_layout: srcLayout,
        channels: srcCh,
      },
      time_base: [1, 48000],
    });
    await av.av_buffersink_set_frame_size(
      gSink,
      (await av.AVCodecContext_frame_size(eCtx)) || 1024,
    );
    const encPar = await av.avcodec_parameters_alloc();
    await av.avcodec_parameters_from_context(encPar, eCtx);
    muxerStreams.splice(outIndex.get(aStream.index) ?? muxerStreams.length, 0, [
      encPar,
      1,
      48000,
    ]);
    dec = { ctx: dCtx, pkt: dPkt, frame: dFrame };
    enc = { ctx: eCtx, frame: eFrame, pkt: ePkt };
    graph = { src: gSrc, sink: gSink };
  }

  // MediaSource and the staging writer. A staged region is
  // final once the NEXT fragment's moof has arrived, because
  // the muxer patches the previous mdat header before starting
  // the next fragment; appends only ever move forward.
  const ms = new MS();
  if ((window as any).ManagedMediaSource && MS === (window as any).ManagedMediaSource) {
    (video as any).disableRemotePlayback = true;
  }
  const objectUrl = URL.createObjectURL(ms);
  video.src = objectUrl;
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('stream-unsupported')), 15_000);
    ms.addEventListener('sourceopen', () => {
      clearTimeout(to);
      resolve();
    }, { once: true });
  });
  const sb = ms.addSourceBuffer(mime);
  sb.mode = 'sequence';

  // The staging buffer holds only the un-appended tail: once
  // 8 MB has been handed to the SourceBuffer, the flushed
  // prefix is dropped (writes are sequential, so nothing ever
  // patches it). Without this, the buffer grew to the whole
  // output file in memory, which on a phone meant the
  // conversion slowed to a crawl on large files.
  const stage = { buf: new Uint8Array(0), base: 0, maxEnd: 0, flushed: 0 };
  let appendChain: Promise<void> = Promise.resolve();
  let firstAppendDone = false;
  let appendFailed = false;
  const enqueueAppend = (endExclusive: number) => {
    const bytes = stage.buf.slice(stage.flushed - stage.base, endExclusive - stage.base);
    stage.flushed = endExclusive;
    appendChain = appendChain
      .then(async () => {
        if (appendFailed) return;
        if (sb.updating) {
          await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
        }
        sb.appendBuffer(bytes);
        await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
        if (!firstAppendDone) {
          firstAppendDone = true;
          hooks.onStarted(objectUrl);
          try {
            const pr = video.play();
            if (pr && pr.catch) pr.catch(() => {});
          } catch {
            /* autoplay refusal surfaces as a tap prompt upstream */
          }
          if (opts.onFirstFrame) opts.onFirstFrame();
        }
      })
      .catch((e) => {
        // An append failure (for example the browser's media
        // buffer quota) used to vanish into an unhandled
        // rejection and the conversion silently stopped.
        if (!appendFailed) {
          appendFailed = true;
          if (opts.onError) opts.onError(e instanceof Error ? e : new Error(String(e)));
        }
      });
    return appendChain;
  };
  const maybeFlush = (final: boolean) => {
    if (stage.flushed - stage.base >= 8 * 1024 * 1024) {
      stage.buf = stage.buf.slice(stage.flushed - stage.base);
      stage.base = stage.flushed;
    }
    const boxes = scanBoxes(stage.buf, stage.maxEnd - stage.base);
    const moofs = boxes.filter((b) => b.type === 'moof');
    let target = 0;
    if (final) target = stage.maxEnd;
    else if (moofs.length >= 1) target = stage.base + moofs[moofs.length - 1].start;
    if (target > stage.flushed) void enqueueAppend(target);
  };
  av.onwrite = (_name: string, pos: number, chunk: Uint8Array) => {
    const idx = pos - stage.base;
    const need = idx + chunk.length;
    if (need > stage.buf.length) {
      const nb = new Uint8Array(Math.max(need, stage.buf.length * 2, 1 << 16));
      nb.set(stage.buf);
      stage.buf = nb;
    }
    stage.buf.set(chunk, idx);
    if (pos + chunk.length > stage.maxEnd) stage.maxEnd = pos + chunk.length;
    maybeFlush(false);
  };

  const [oc, , pb, outStreams] = await av.ff_init_muxer(
    { format_name: 'mp4', filename: 'out.mp4', device: true, open: true, codecpars: true },
    muxerStreams,
  );
  const vOutIdx = chosen.findIndex((s: any) => s.codec_type === 0);
  if (vOutIdx >= 0 && chosen[vOutIdx].codec_id === HEVC_CODEC_ID) {
    const tag = 'hvc1'
      .split('')
      .reduce((acc: number, ch: string, i: number) => acc | (ch.charCodeAt(0) << (8 * i)), 0);
    await av.AVCodecParameters_codec_tag_s(
      await av.AVStream_codecpar(outStreams[vOutIdx]),
      tag,
    );
  }
  const optRet = await av.av_opt_set(
    oc,
    'movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    1, // AV_OPT_SEARCH_CHILDREN
  );
  if (optRet < 0) throw new Error('stream-unsupported');
  const hdrRet = await av.avformat_write_header(oc, 0);
  if (hdrRet < 0) throw new Error('stream-unsupported');

  // Small read batches: the whole file path's 8 MB limit reads
  // everything before writing anything, which defeats streaming.
  const READ_LIMIT = 512 * 1024;
  const pkt = await av.av_packet_alloc();
  // First-append deadline: reads can keep trickling (a source
  // that serves bytes slowly but never stalls the watchdog)
  // while nothing playable is produced for minutes. If a full
  // minute passes with no first fragment, give up so the
  // player moves on instead of sitting on a black screen.
  const streamStart = Date.now();
  let firstReadNoted = false;
  for (;;) {
    if (!firstAppendDone && Date.now() - streamStart > 30_000) {
      throw new Error('first-frame-timeout');
    }
    const [res, byStream] = await av.ff_read_frame_multi(fmtCtx, pkt, { limit: READ_LIMIT });
    if (!firstReadNoted) {
      firstReadNoted = true;
      if (opts.onStage) opts.onStage('first packets read');
    }
    const batch: any[] = [];
    let audioPkts: any[] | null = null;
    for (const key of Object.keys(byStream)) {
      const idx = Number(key);
      if (!outIndex.has(idx)) continue;
      if (transcodeAudio && aStream && idx === aStream.index) {
        audioPkts = byStream[key];
        continue;
      }
      for (const p of byStream[key]) {
        p.stream_index = outIndex.get(idx);
        batch.push(p);
      }
    }
    if (audioPkts && audioPkts.length && dec && enc && graph && aStream) {
      const frames = await av.ff_decode_filter_multi(
        dec.ctx,
        graph.src,
        graph.sink,
        dec.pkt,
        dec.frame,
        audioPkts,
        {},
      );
      if (frames.length) {
        const encPkts = await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, frames, {});
        for (const p of encPkts) {
          p.stream_index = outIndex.get(aStream.index);
          batch.push(p);
        }
      }
    }
    if (batch.length) await av.ff_write_multi(oc, pkt, batch);
    if (res === AVERROR_EOF) break;
    if (res < 0 && res !== EAGAIN && batch.length === 0) break;
  }
  if (transcodeAudio && dec && enc && graph && aStream) {
    const tailFrames = await av.ff_decode_filter_multi(
      dec.ctx,
      graph.src,
      graph.sink,
      dec.pkt,
      dec.frame,
      [],
      { fin: true },
    );
    const tail: any[] = [];
    if (tailFrames.length) {
      tail.push(...(await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, tailFrames, {})));
    }
    tail.push(...(await av.ff_encode_multi(enc.ctx, enc.frame, enc.pkt, [], { fin: true })));
    for (const p of tail) p.stream_index = outIndex.get(aStream.index);
    if (tail.length) await av.ff_write_multi(oc, pkt, tail);
  }
  await av.av_write_trailer(oc);
  maybeFlush(true);
  await appendChain;
  if (opts.onProgress) opts.onProgress({ fraction: 1 });
  try {
    if (ms.readyState === 'open') ms.endOfStream();
  } catch {
    /* already closed */
  }
  await av.ff_free_muxer(oc, pb);
  hooks.onDone();
}
