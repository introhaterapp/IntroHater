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
  const LibAV = (window as any).LibAV;
  if (!LibAV) throw new Error('engine-missing');
  const av: LibAVInstance = await LibAV.LibAV();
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
