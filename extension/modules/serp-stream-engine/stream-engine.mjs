// SERP stream engine: HLS segments -> one MP4, streamed to a positioned-write sink.
//
// Written by SERP against the public Mediabunny documentation (https://mediabunny.dev/guide/),
// RFC 8216 (HLS), ISO/IEC 14496-12 (ISO BMFF), ISO/IEC 13818-1 (MPEG-TS packets) and ISO/IEC 13818-7
// (ADTS). It replaces the converter that offscreen.js used to load from modules/hls2mp4 and
// modules/dash2mp4; it does not derive from those files. See docs/reference/stream-engine.md.
//
// What this module owns:
// - ordered segment delivery with bounded parallel read-ahead (fetching itself is the caller's
//   loadSegment, so SERP's fetch layer keeps Referer rules, retries and decryption);
// - the whole-segment check (a segment cut short is fetched again, then treated as failed);
// - the failed-segment rule (skip and count when continueOnSegmentError, otherwise stop);
// - one timeline across segments and discontinuities;
// - copying packets unchanged into one MP4 written chunk by chunk to the caller's sink;
// - the join-only fallback (segments saved back to back in their own format).
// Mediabunny (MPL-2.0, ./mediabunny.min.mjs) only demuxes bytes we hand it and muxes packets we add.
// It never fetches anything and never decodes or encodes.

import * as BundledMediabunny from "./mediabunny.min.mjs";

export const STREAM_ENGINE_VERSION = "1.1.0";
export const CANCELLED_MESSAGE = "Download cancelled by user";

const TS_PACKET = 188;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_BEFORE_START = 8;
// With continueOnSegmentError a separate audio rendition whose first segments failed is waited for:
// the main stream's segments are held (in memory) until the first audio segment arrives, up to this
// many bytes. The output's tracks are fixed when it starts, so starting without the audio would lose
// the whole audio track.
const MAX_PENDING_BYTES_WHILE_SKIPPING = 256 * 1024 * 1024;
// Two gaps closer than this (seconds) are one place in the missing-parts note.
const GAP_JOIN_SECONDS = 0.05;
// What to do when a stream's media time jumps forward and no skipped (failed) segment explains it.
// That is either a source clock jump without an EXT-X-DISCONTINUITY tag (a stitched VOD, an untagged
// ad splice) or segments the caller left out of the list (the legacy live recorders do).
//   "close" (default): the stream is re-anchored where it left off, so the output has no hole (as in
//            engine 1.0.0). One exception: in a job with a separate audio rendition a forward jump is
//            kept when the segments' `sequence` numbers (media sequence numbers, RFC 8216) show that
//            segments are missing just before it and their EXTINF can account for it. Closing such a
//            gap on one track would move picture against sound by the gap's length for the rest of
//            the file. Without sequence numbers, or with no sequence gap, the jump is closed.
//   "keep": every forward jump is kept, so the output has a hole as long as the jump (live
//            recordings keep true timing; a clock jump becomes a hole too). A separate rendition
//            that starts later than the main stream on the shared clock (its first segments were left
//            out, or it is on its own clock base) is placed that late, up to maxKeptGapSeconds.
// A jump larger than maxKeptGapSeconds (default DEFAULT_MAX_KEPT_GAP_SECONDS) is treated as a clock
// reset and re-anchored under both policies, as are backward jumps and EXT-X-DISCONTINUITY.
export const GAP_POLICIES = Object.freeze(["close", "keep"]);
export const DEFAULT_MAX_KEPT_GAP_SECONDS = 600;

export class StreamEngineError extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.name = "StreamEngineError";
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------------------------------------------------------------------------------------------
// Container sniffing and the whole-segment check
// ---------------------------------------------------------------------------------------------

const ISO_BOX_TYPES = new Set(["ftyp", "styp", "moov", "moof", "sidx", "mdat", "free", "skip", "emsg", "prft", "uuid", "ssix", "meta"]);

function boxTypeAt(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

function id3Length(bytes, offset) {
  if (offset + 10 > bytes.length) return 0;
  if (bytes[offset] !== 0x49 || bytes[offset + 1] !== 0x44 || bytes[offset + 2] !== 0x33) return 0;
  const size = ((bytes[offset + 6] & 0x7f) << 21) | ((bytes[offset + 7] & 0x7f) << 14) | ((bytes[offset + 8] & 0x7f) << 7) | (bytes[offset + 9] & 0x7f);
  const footer = bytes[offset + 5] & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

function isAdtsSync(bytes, offset) {
  return offset + 7 <= bytes.length && bytes[offset] === 0xff && (bytes[offset + 1] & 0xf6) === 0xf0;
}

/** "ts", "isobmff", "adts" or "unknown" for one segment's bytes (after any prefix strip). */
export function detectContainer(input) {
  const bytes = toBytes(input);
  if (bytes.length >= TS_PACKET && bytes[0] === 0x47 && (bytes.length < 2 * TS_PACKET || bytes[TS_PACKET] === 0x47)) return "ts";
  if (bytes.length >= 8 && ISO_BOX_TYPES.has(boxTypeAt(bytes, 0))) return "isobmff";
  let offset = 0;
  while (id3Length(bytes, offset)) offset += id3Length(bytes, offset);
  if (isAdtsSync(bytes, offset)) return "adts";
  return "unknown";
}

function checkTs(bytes) {
  if (bytes.length < TS_PACKET) return { ok: false, reason: "shorter than one MPEG-TS packet" };
  const rest = bytes.length % TS_PACKET;
  const whole = bytes.length - rest;
  if (bytes[whole - TS_PACKET] !== 0x47) return { ok: false, reason: "last whole MPEG-TS packet has no sync byte" };
  if (rest) {
    // A packet that starts on the 188-byte grid but stops early was cut short. Anything else after the
    // last whole packet is trailing padding, which is dropped.
    if (bytes[whole] === 0x47) return { ok: false, reason: "last MPEG-TS packet is cut short (" + rest + " of 188 bytes)" };
    return { ok: true, bytes: bytes.subarray(0, whole), trimmed: rest };
  }
  return { ok: true, bytes };
}

function checkIsoBmff(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let sawMedia = false;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return { ok: false, reason: "trailing " + (bytes.length - offset) + " bytes are not a whole box" };
    let size = view.getUint32(offset);
    const type = boxTypeAt(bytes, offset);
    if (size === 1) {
      if (offset + 16 > bytes.length) return { ok: false, reason: "box " + type + " is cut short" };
      size = Number(view.getBigUint64(offset + 8));
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < 8) return { ok: false, reason: "box " + type + " has an invalid size" };
    if (offset + size > bytes.length) return { ok: false, reason: "box " + type + " is cut short (" + (bytes.length - offset) + " of " + size + " bytes)" };
    if (type === "mdat" || type === "moov") sawMedia = true;
    offset += size;
  }
  if (!sawMedia) return { ok: false, reason: "no moof/mdat or moov box" };
  return { ok: true, bytes };
}

function checkAdts(bytes) {
  let offset = 0;
  while (id3Length(bytes, offset)) offset += id3Length(bytes, offset);
  if (offset > bytes.length) return { ok: false, reason: "ID3 tag is cut short" };
  let frames = 0;
  while (offset < bytes.length) {
    if (!isAdtsSync(bytes, offset)) {
      if (offset + 7 > bytes.length && frames > 0 && bytes[offset] === 0xff) return { ok: false, reason: "last ADTS frame header is cut short" };
      break; // Not ADTS from here on (another ID3 tag or padding): nothing more to check.
    }
    const frameLength = ((bytes[offset + 3] & 0x03) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >> 5);
    if (frameLength < 7) return { ok: false, reason: "ADTS frame with an invalid length" };
    if (offset + frameLength > bytes.length) return { ok: false, reason: "last ADTS frame is cut short" };
    offset += frameLength;
    frames += 1;
  }
  if (!frames) return { ok: false, reason: "no ADTS frames" };
  return { ok: true, bytes };
}

/**
 * Structural check that one media segment arrived whole. Content-Length is not enough (a cut
 * segment can still match its header), so the container's own framing is checked:
 * MPEG-TS 188-byte packets with a complete final packet, ISO BMFF boxes that add up exactly,
 * ADTS frames that add up exactly. Unknown containers pass (Mediabunny decides).
 */
export function checkWholeSegment(input, container = detectContainer(input)) {
  const bytes = toBytes(input);
  if (!bytes.length) return { ok: false, reason: "empty segment", container };
  let result;
  if (container === "ts") result = checkTs(bytes);
  else if (container === "isobmff") result = checkIsoBmff(bytes);
  else if (container === "adts") result = checkAdts(bytes);
  else result = { ok: true, bytes };
  return { ...result, container };
}

/**
 * True when the last PES packet of some elementary stream in an MPEG-TS segment declares a length
 * (PES_packet_length, ISO/IEC 13818-1 2.4.3.7) that the segment's remaining packets do not reach. A
 * segment cut on a whole 188-byte packet passes the packet-grid check; this catches it whenever the
 * cut lands inside such a PES (audio PES packets normally declare their length; video PES packets
 * often use 0, "unbounded", and cannot be checked this way).
 */
export function tsLastPesIncomplete(input) {
  const bytes = toBytes(input);
  const open = new Map(); // pid -> { need, got }
  for (let offset = 0; offset + TS_PACKET <= bytes.length; offset += TS_PACKET) {
    if (bytes[offset] !== 0x47) return false; // not on the packet grid: not ours to judge
    const pid = ((bytes[offset + 1] & 0x1f) << 8) | bytes[offset + 2];
    if (pid < 0x10 || pid === 0x1fff) continue; // tables and null packets
    const control = (bytes[offset + 3] >> 4) & 0x03;
    if (!(control & 0x01)) continue; // no payload
    let start = offset + 4;
    if (control & 0x02) start += 1 + bytes[offset + 4];
    if (start >= offset + TS_PACKET) continue;
    const payload = offset + TS_PACKET - start;
    if (bytes[offset + 1] & 0x40) {
      const isPes = payload >= 6 && bytes[start] === 0 && bytes[start + 1] === 0 && bytes[start + 2] === 1;
      const declared = isPes ? (bytes[start + 4] << 8) | bytes[start + 5] : 0;
      if (declared > 0) open.set(pid, { need: 6 + declared, got: payload });
      else open.delete(pid);
    } else if (open.has(pid)) {
      open.get(pid).got += payload;
    }
  }
  for (const pes of open.values()) {
    if (pes.got < pes.need) return true;
  }
  return false;
}

/** Drops bytes before the first offset where three MPEG-TS sync bytes line up 188 bytes apart. */
export function stripToTsSync(input) {
  const bytes = toBytes(input);
  for (let offset = 0; offset + 2 * TS_PACKET < bytes.length; offset += 1) {
    if (bytes[offset] === 0x47 && bytes[offset + TS_PACKET] === 0x47 && bytes[offset + 2 * TS_PACKET] === 0x47) {
      return offset > 0 ? bytes.subarray(offset) : bytes;
    }
  }
  return bytes;
}

// Works across realms (an ArrayBuffer from another document or test context fails instanceof).
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const tag = Object.prototype.toString.call(input);
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") return new Uint8Array(input);
  return new Uint8Array(0);
}

function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sinks: positioned writes (Mediabunny patches one size field behind the write head)
// ---------------------------------------------------------------------------------------------

/** In-memory sink for tests and for documents without disk storage. */
export function createMemorySink() {
  const parts = []; // { position, data } sorted, non-overlapping
  let size = 0;
  let closed = false;
  let aborted = false;
  return {
    get size() {
      return size;
    },
    get closed() {
      return closed;
    },
    get aborted() {
      return aborted;
    },
    async write(position, data) {
      const bytes = new Uint8Array(toBytes(data));
      const end = position + bytes.length;
      if (position >= size) {
        if (position > size) parts.push({ position: size, data: new Uint8Array(position - size) });
        parts.push({ position, data: bytes });
        size = end;
        return;
      }
      // Overwrite inside what is already written (and append any tail).
      for (const part of parts) {
        const partEnd = part.position + part.data.length;
        if (partEnd <= position || part.position >= end) continue;
        const from = Math.max(position, part.position);
        const to = Math.min(end, partEnd);
        part.data.set(bytes.subarray(from - position, to - position), from - part.position);
      }
      if (end > size) {
        parts.push({ position: size, data: bytes.slice(size - position) });
        size = end;
      }
    },
    async close() {
      closed = true;
    },
    async abort() {
      aborted = true;
      parts.length = 0;
      size = 0;
    },
    toUint8Array() {
      return concatBytes(parts.map((part) => part.data));
    },
    toBlob(type = "video/mp4") {
      return new Blob(parts.map((part) => part.data), { type });
    },
  };
}

function sinkToWritable(sink, state) {
  return new WritableStream({
    async write(chunk) {
      if (state.signal?.aborted) throw cancelledError();
      try {
        await sink.write(chunk.position, chunk.data);
      } catch (error) {
        // Output storage failed (disk full, file closed): not a conversion problem, no fallback.
        state.outputError = new StreamEngineError("Could not write the output file: " + String(error?.message || error), "output", { cause: error });
        throw state.outputError;
      }
      state.bytesWritten += chunk.data.byteLength;
      state.size = Math.max(state.size, chunk.position + chunk.data.byteLength);
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Ordered read-ahead: at most `concurrency` loads in flight and at most `window` loaded-but-unused
// segments held, delivered strictly in job order.
// load(index, signal) gets the read-ahead's own signal: it aborts when the caller's signal aborts or
// stop() is called, so loads still running when the download ends stop too (and must not retry).
// settled() resolves once no load is running.
// ---------------------------------------------------------------------------------------------

export function createReadAhead({ count, concurrency = 1, window, load, signal, stopOnError = false }) {
  const limit = Math.max(1, Math.floor(Number(concurrency) || 1));
  const ahead = Math.max(limit, Math.floor(Number(window) || limit * 2));
  const slots = new Array(count);
  let next = 0;
  let consumed = 0;
  let active = 0;
  let maxActive = 0;
  let maxHeld = 0;
  let stopped = false;
  const loads = new AbortController();
  const idleWaiters = [];
  const onOuterAbort = () => loads.abort();
  if (signal?.aborted) loads.abort();
  else signal?.addEventListener?.("abort", onOuterAbort, { once: true });

  const pump = () => {
    while (!stopped && !loads.signal.aborted && active < limit && next < count && next < consumed + ahead) {
      const index = next;
      next += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      slots[index] = promise;
      Promise.resolve()
        .then(() => {
          if (loads.signal.aborted) throw cancelledError();
          return load(index, loads.signal);
        })
        .then(
          (value) => settle({ ok: true, value }),
          (error) => {
            // A failure that will stop the download: start nothing more.
            if (stopOnError) stopped = true;
            settle({ ok: false, error });
          },
        )
        .finally(() => {
          active -= 1;
          maxHeld = Math.max(maxHeld, next - consumed - active);
          pump();
          if (!active) for (const resolve of idleWaiters.splice(0)) resolve();
        });
    }
  };

  return {
    async take(index) {
      if (index !== consumed) throw new Error("read-ahead must be consumed in order");
      pump();
      const result = await abortable(slots[index], signal);
      slots[index] = null;
      consumed = index + 1;
      pump();
      return result;
    },
    stop() {
      stopped = true;
      signal?.removeEventListener?.("abort", onOuterAbort);
      loads.abort();
    },
    settled() {
      return active ? new Promise((resolve) => idleWaiters.push(resolve)) : Promise.resolve();
    },
    stats() {
      return { maxActive, maxHeld, started: next, consumed, concurrency: limit, window: ahead };
    },
  };
}

// A load error the caller marked as never skippable (DRM refusal): same message, code "segment".
function fatalError(error) {
  if (error instanceof StreamEngineError) return error;
  return new StreamEngineError(String(error?.message || error), "segment", { cause: error, fatal: true });
}

function cancelledError() {
  return new StreamEngineError(CANCELLED_MESSAGE, "cancelled");
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isCancelled(error, signal) {
  return Boolean(signal?.aborted) || error?.code === "cancelled" || String(error?.message || "") === CANCELLED_MESSAGE;
}

// One load of a media segment, with the whole-segment check and its extra loads. A load error the
// caller marks `incomplete` (an AES-128 segment that does not decrypt because it was cut short) counts
// as a failed check, so it gets the same extra loads.
async function loadWholeSegment({ job, loadSegment, retries, signal, onRefetch }) {
  let lastReason = "";
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) throw cancelledError();
    let bytes = null;
    try {
      bytes = toBytes(await loadSegment(job, { attempt, signal }));
    } catch (error) {
      if (isCancelled(error, signal) || !error?.incomplete) throw error;
      lastReason = String(error?.message || error);
    }
    if (bytes) {
      const check = checkWholeSegment(bytes);
      if (check.ok) {
        if (signal?.aborted) throw cancelledError();
        return { bytes: check.bytes, raw: bytes, attempts: attempt + 1, container: check.container };
      }
      lastReason = check.reason;
    }
    if (attempt < retries) onRefetch?.();
  }
  throw new StreamEngineError("Segment " + (job.index + 1) + " is incomplete (" + lastReason + ")", "segment", { incomplete: true });
}

// Missing parts by time. Every skipped segment is an interval on its stream's playlist clock; the
// intervals of all streams are joined, so one gap in both the video and a separate audio rendition is
// one place. missingSeconds is the joined length (rounded to 0.1 s).
function missingByTime(intervals) {
  const sorted = intervals.slice().sort((a, b) => a.start - b.start);
  let places = 0;
  let seconds = 0;
  let open = null;
  for (const item of sorted) {
    if (open && item.start <= open.end + GAP_JOIN_SECONDS) {
      open.end = Math.max(open.end, item.end);
      continue;
    }
    if (open) seconds += open.end - open.start;
    open = { start: item.start, end: item.end };
    places += 1;
  }
  if (open) seconds += open.end - open.start;
  return { missingPlaces: places, missingSeconds: Math.round(seconds * 10) / 10 };
}

// ---------------------------------------------------------------------------------------------
// Jobs: one entry per media segment, video/main and audio streams interleaved by playlist time.
// ---------------------------------------------------------------------------------------------

/**
 * streams: [{ role: "main" | "audio", init?: {...}|null, segments: [{ duration, discontinuity }] }]
 * Returns the jobs in the order they are consumed: by playlist start time, main first on ties.
 */
export function planJobs(streams) {
  const jobs = [];
  const cursors = streams.map(() => ({ index: 0, time: 0 }));
  let globalIndex = 0;
  while (true) {
    let pick = -1;
    for (let s = 0; s < streams.length; s += 1) {
      if (cursors[s].index >= streams[s].segments.length) continue;
      if (pick < 0 || cursors[s].time < cursors[pick].time) pick = s;
    }
    if (pick < 0) break;
    const cursor = cursors[pick];
    const segment = streams[pick].segments[cursor.index];
    const duration = Number(segment?.duration) > 0 ? Number(segment.duration) : 0;
    jobs.push({
      stream: pick,
      index: cursor.index,
      globalIndex,
      start: cursor.time,
      duration,
      discontinuity: Number(segment?.discontinuity) || 0,
      last: cursor.index === streams[pick].segments.length - 1,
      segment,
    });
    globalIndex += 1;
    cursor.index += 1;
    cursor.time += duration;
  }
  return jobs;
}

// ---------------------------------------------------------------------------------------------
// Segment demux (Mediabunny reads bytes we supply) and timeline mapping
// ---------------------------------------------------------------------------------------------

async function demuxSegment(MB, bytes) {
  const input = new MB.Input({ source: new MB.BufferSource(bytes), formats: MB.ALL_FORMATS });
  try {
    const tracks = [];
    for (const track of await input.getTracks()) {
      if (track.type !== "video" && track.type !== "audio") continue;
      const packets = [];
      const sink = new MB.EncodedPacketSink(track);
      for await (const packet of sink.packets()) packets.push(packet);
      let start = Infinity;
      let end = -Infinity;
      for (const packet of packets) {
        start = Math.min(start, packet.timestamp);
        end = Math.max(end, packet.timestamp + packet.duration);
      }
      tracks.push({ track, type: track.type, packets, start, end });
    }
    return { input, tracks };
  } catch (error) {
    input.dispose?.();
    throw error;
  }
}

// The segment's media span across all its tracks (audio often starts a few ms before video).
function referenceTrack(tracks) {
  let start = Infinity;
  let end = -Infinity;
  for (const entry of tracks) {
    if (!entry.packets.length) continue;
    start = Math.min(start, entry.start);
    end = Math.max(end, entry.end);
  }
  return Number.isFinite(start) ? { start, end } : null;
}

/**
 * Media time -> output time for one stream. Each stream keeps one offset while its media time
 * continues the previous segment; a new offset is taken at an EXT-X-DISCONTINUITY, or when the
 * segment's media time does not continue from where the stream left off (timestamp reset, 33-bit
 * MPEG-TS wrap, or per-segment timestamps as in packed audio). Skipped segments advance the
 * expected position by their EXTINF so the gap stays in the output. A forward jump that no skipped
 * segment explains follows the gap policy (see GAP_POLICIES): kept under "keep", or under "close" in a
 * job with a separate rendition when missing sequence numbers explain it (lostSegmentsExplain).
 */
function createTimeline() {
  return {
    offset: null,
    discontinuity: null,
    expected: 0,
    lastEnd: null,
    skippedSince: 0,
    reanchors: 0,
    keptGaps: 0,
    keptGapSeconds: 0,
    lastSequence: null,
    lastDuration: 0,
  };
}

// A segment's media sequence number (`segment.sequence`), or null when the caller gave none.
function sequenceOf(job) {
  const value = job?.segment?.sequence;
  if (value === null || value === undefined || value === "") return null;
  const sequence = Number(value);
  return Number.isFinite(sequence) ? sequence : null;
}

// Explicit evidence of lost segments before this one: its sequence number is more than one past the
// previous segment of the same stream (placed or skipped), and the EXTINF of the missing segments can
// account for the jump (when the durations are known).
function lostSegmentsExplain(timeline, job, jump, tolerance) {
  const sequence = sequenceOf(job);
  if (sequence === null || timeline.lastSequence === null) return false;
  const missing = sequence - timeline.lastSequence - 1;
  if (missing < 1) return false;
  const each = Math.max(job.duration || 0, timeline.lastDuration || 0);
  return each <= 0 || jump <= missing * each + tolerance;
}

function mapSegmentOffset(timeline, job, ref, tolerance, gaps) {
  const expected = timeline.lastEnd === null ? job.start : timeline.lastEnd + timeline.skippedSince;
  if (timeline.offset === null) {
    timeline.offset = expected - ref.start;
  } else {
    const candidate = ref.start + timeline.offset;
    const newDiscontinuity = timeline.discontinuity !== null && job.discontinuity !== timeline.discontinuity;
    const jump = candidate - expected;
    const keepJump = gaps.keep || (gaps.separate && lostSegmentsExplain(timeline, job, jump, tolerance));
    if (!newDiscontinuity && jump > tolerance && jump <= gaps.maxSeconds && keepJump) {
      // Unannounced gap kept: the media time stays, the output has a hole of `jump` seconds.
      timeline.keptGaps += 1;
      timeline.keptGapSeconds += jump;
    } else if (newDiscontinuity || Math.abs(jump) > tolerance) {
      timeline.offset = expected - ref.start;
      timeline.reanchors += 1;
    }
  }
  timeline.discontinuity = job.discontinuity;
  timeline.skippedSince = 0;
  timeline.lastSequence = sequenceOf(job);
  timeline.lastDuration = job.duration || 0;
  return timeline.offset;
}

// Mirrors the container rule that a packet may not go behind the previous group of pictures;
// such packets (overlapping segments) are dropped instead of failing the whole file.
function packetOrderOk(state, timestamp, type) {
  if (state.maxTimestamp === null) return type === "key";
  const floor = type === "key" ? state.maxTimestamp : state.maxBeforeLastKey;
  if (floor !== null && timestamp < floor) return false;
  return true;
}

function packetOrderDigest(state, timestamp, type) {
  if (type === "key") state.maxBeforeLastKey = state.maxTimestamp;
  state.maxTimestamp = Math.max(state.maxTimestamp ?? -Infinity, timestamp);
}

// ---------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------

/**
 * Converts HLS segments to one MP4 by copying packets (no decode, no encode).
 *
 * options:
 *   streams            [{ role: "main"|"audio", init: object|null, segments: [{ duration, discontinuity, ... }] }]
 *   loadSegment(job, { attempt, signal }) -> Uint8Array | ArrayBuffer   (clear bytes; network retries are the caller's)
 *   loadInit(stream, streamIndex, { signal }) -> Uint8Array | ArrayBuffer  (EXT-X-MAP bytes; failure is fatal)
 *   sink               { write(position, data), close(), abort() }
 *   concurrency        parallel segment loads (config.hls.segmentConcurrency)
 *   window             loaded-but-unconsumed segments held at most (default 2 x concurrency)
 *   wholeSegmentRetries  extra loads for a segment that arrives cut short (default 2)
 *   continueOnSegmentError  skip a segment that still fails (and report it) instead of stopping
 *   gapPolicy          "close" (default) | "keep": an unannounced forward jump in media time (see GAP_POLICIES)
 *   maxKeptGapSeconds  largest forward jump kept as a gap, a finite number > 0 (default DEFAULT_MAX_KEPT_GAP_SECONDS)
 *   segments[].sequence  optional media sequence number; a gap in it is the evidence "close" needs to
 *                      keep a lost segment's gap in a job with a separate rendition
 *   isFatalLoadError(error) -> boolean   errors never skipped (DRM refusals)
 *   signal             AbortSignal (cancel)
 *   onProgress({ completed, total, skipped, phase })
 *   mediabunny         module namespace override (tests)
 * Resolves to a summary; rejects with StreamEngineError (code "cancelled", "segment", "no-media",
 * "init" or "convert"). On rejection the sink has been aborted. Rejects with TypeError, before
 * anything is loaded or written, for an unknown gapPolicy or a maxKeptGapSeconds that is not a finite
 * number > 0.
 * Summary: keptGaps counts the forward jumps kept as holes (all streams); keptGapSeconds is the
 * largest total kept on one stream, i.e. how much hole the file's timeline has (a hole on both
 * streams at the same time counts once).
 */
export async function convertToMp4(options) {
  const MB = options.mediabunny || BundledMediabunny;
  const streams = options.streams || [];
  const signal = options.signal || null;
  const sink = options.sink;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const onSegmentLoaded = typeof options.onSegmentLoaded === "function" ? options.onSegmentLoaded : () => {};
  const onSegmentSkipped = typeof options.onSegmentSkipped === "function" ? options.onSegmentSkipped : () => {};
  const isFatalLoadError = typeof options.isFatalLoadError === "function" ? options.isFatalLoadError : () => false;
  const wholeRetries = Math.max(0, Number.isFinite(Number(options.wholeSegmentRetries)) ? Number(options.wholeSegmentRetries) : 2);
  if (!streams.length || !streams[0].segments?.length) throw new StreamEngineError("No HLS segments provided", "no-media");
  if (!sink) throw new StreamEngineError("Stream engine needs an output sink", "convert");
  const gapPolicy = options.gapPolicy === undefined || options.gapPolicy === null ? "close" : options.gapPolicy;
  if (!GAP_POLICIES.includes(gapPolicy)) throw new TypeError("gapPolicy must be one of " + GAP_POLICIES.join(", "));
  let maxSeconds = DEFAULT_MAX_KEPT_GAP_SECONDS;
  if (options.maxKeptGapSeconds !== undefined && options.maxKeptGapSeconds !== null) {
    maxSeconds = typeof options.maxKeptGapSeconds === "number" ? options.maxKeptGapSeconds : NaN;
    if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new TypeError("maxKeptGapSeconds must be a finite number greater than 0");
  }
  const keepPolicy = gapPolicy === "keep";
  const gaps = {
    keep: keepPolicy,
    // With a separate audio rendition, "close" keeps a jump that missing sequence numbers explain, so
    // the two tracks stay aligned (see GAP_POLICIES).
    separate: streams.filter((stream) => stream?.segments?.length).length > 1,
    maxSeconds,
  };

  const jobs = planJobs(streams);
  const total = jobs.length;
  const state = { signal, bytesWritten: 0, size: 0 };
  const summary = {
    engine: "serp-stream-engine",
    engineVersion: STREAM_ENGINE_VERSION,
    totalSegments: total,
    convertedSegments: 0,
    missingSegments: 0,
    missingVideoSegments: 0,
    missingAudioSegments: 0,
    missingPlaces: 0,
    missingSeconds: 0,
    skipped: [],
    incompleteRefetches: 0,
    droppedPackets: 0,
    reanchors: 0,
    gapPolicy,
    keptGaps: 0,
    keptGapSeconds: 0,
    tracks: [],
    readAhead: null,
    bytesWritten: 0,
    size: 0,
  };
  const missingIntervals = [];
  const timelines = streams.map(() => createTimeline());
  const inits = streams.map(() => null);
  let output = null;
  let started = false;
  const outTracks = []; // { stream, type, source, decoderConfig, sent, order }
  const pending = []; // demuxed segments waiting for every stream's first segment
  const firstSeen = streams.map(() => null);
  const streamDone = streams.map(() => false);
  const convertedPerStream = streams.map(() => 0);
  let demuxFailures = 0;
  let pendingBytes = 0;
  const looseExtinf = streams.map(() => false);

  const throwIfCancelled = () => {
    if (signal?.aborted) throw cancelledError();
  };

  // fMP4 fragments are checked on their own; the init segment is prepended at demux time.
  const loadWhole = async (job, loadSignal) => {
    const loaded = await loadWholeSegment({
      job,
      loadSegment: options.loadSegment,
      retries: wholeRetries,
      signal: loadSignal,
      onRefetch: () => {
        summary.incompleteRefetches += 1;
      },
    });
    onSegmentLoaded(job);
    return loaded;
  };

  const readAhead = createReadAhead({
    count: total,
    concurrency: options.concurrency,
    window: options.window,
    signal,
    stopOnError: !options.continueOnSegmentError,
    load: (index, loadSignal) => loadWhole(jobs[index], loadSignal),
  });

  const skipJob = (job, error) => {
    summary.missingSegments += 1;
    if (job.stream > 0 && streams[job.stream].role === "audio") summary.missingAudioSegments += 1;
    else summary.missingVideoSegments += 1;
    missingIntervals.push({ start: job.start, end: job.start + job.duration });
    timelines[job.stream].skippedSince += job.duration;
    if (sequenceOf(job) !== null) timelines[job.stream].lastSequence = sequenceOf(job);
    summary.skipped.push({
      stream: streams[job.stream].role || (job.stream ? "audio" : "main"),
      segment: job.index,
      seconds: job.duration,
      reason: String(error?.message || error),
    });
    onSegmentSkipped(job, error);
  };

  const failOrSkip = (job, error) => {
    if (isCancelled(error, signal)) throw cancelledError();
    if (isFatalLoadError(error)) throw fatalError(error);
    if (!options.continueOnSegmentError) {
      if (error instanceof StreamEngineError) throw error;
      throw new StreamEngineError(String(error?.message || error), "segment", { cause: error });
    }
    skipJob(job, error);
  };

  const startOutput = async () => {
    output = new MB.Output({
      format: new MB.Mp4OutputFormat({ fastStart: false }),
      target: new MB.StreamTarget(sinkToWritable(sink, state), { chunked: true, chunkSize: options.chunkSize || DEFAULT_CHUNK_BYTES }),
    });
    const hasSeparateAudio = streams.some((stream, index) => index > 0 && stream.role === "audio" && firstSeen[index]);
    for (let s = 0; s < streams.length; s += 1) {
      const first = firstSeen[s];
      if (!first) continue;
      const wanted = s === 0 ? (hasSeparateAudio ? ["video"] : ["video", "audio"]) : ["audio"];
      for (const type of wanted) {
        const entry = first.tracks.find((item) => item.type === type && item.packets.length);
        if (!entry) continue;
        const codec = await entry.track.getCodec();
        if (!codec) throw new StreamEngineError("Unsupported " + type + " codec in the HLS stream", "convert");
        const decoderConfig = await entry.track.getDecoderConfig();
        if (!decoderConfig) throw new StreamEngineError("No decoder configuration for the " + type + " track", "convert");
        const source = type === "video" ? new MB.EncodedVideoPacketSource(codec) : new MB.EncodedAudioPacketSource(codec);
        const metadata = {};
        if (type === "audio") {
          let language = null;
          try {
            language = await entry.track.getLanguageCode();
          } catch {}
          if (language && /^[a-z]{3}$/.test(language) && language !== "und") metadata.languageCode = language;
        }
        if (type === "video") output.addVideoTrack(source, metadata);
        else output.addAudioTrack(source, metadata);
        outTracks.push({ stream: s, type, codec, source, decoderConfig, sent: false, order: { maxTimestamp: null, maxBeforeLastKey: null } });
        summary.tracks.push({ type, codec, stream: streams[s].role || (s ? "audio" : "main") });
      }
    }
    if (!outTracks.length) throw new StreamEngineError("The HLS stream has no audio or video track", "convert");
    await output.start();
    started = true;
  };

  const addSegment = async (job, demuxed, offset) => {
    // Interleave this segment's tracks by time so the muxer never has to hold much.
    const queues = [];
    for (const out of outTracks) {
      if (out.stream !== job.stream) continue;
      const entry = demuxed.tracks.find((item) => item.type === out.type);
      if (entry && entry.packets.length) queues.push({ out, packets: entry.packets, at: 0 });
    }
    while (true) {
      throwIfCancelled();
      let pick = null;
      for (const queue of queues) {
        if (queue.at >= queue.packets.length) continue;
        if (!pick || queue.packets[queue.at].timestamp < pick.packets[pick.at].timestamp) pick = queue;
      }
      if (!pick) break;
      const packet = pick.packets[pick.at];
      pick.at += 1;
      const out = pick.out;
      const timestamp = packet.timestamp + offset;
      if (timestamp < 0 || !packetOrderOk(out.order, timestamp, packet.type)) {
        summary.droppedPackets += 1;
        continue;
      }
      packetOrderDigest(out.order, timestamp, packet.type);
      const copy = packet.clone({ timestamp });
      if (!out.sent) {
        out.sent = true;
        await out.source.add(copy, { decoderConfig: out.decoderConfig });
      } else {
        await out.source.add(copy);
      }
    }
  };

  const placeSegment = async (job, demuxed) => {
    const ref = referenceTrack(demuxed.tracks);
    const timeline = timelines[job.stream];
    let offset;
    if (job.stream > 0 && timeline.offset === null && timelines[0].offset !== null) {
      // A separate audio rendition shares the main stream's clock (RFC 8216 4.3.2.4 / 4.3.4.2): start it
      // on the main stream's offset when that puts it near its playlist position.
      // With gapPolicy "keep" the audio may also start later than its playlist position by up to
      // maxKeptGapSeconds (its first segments were left out of the list).
      const shared = ref.start + timelines[0].offset;
      const lead = shared - job.start;
      const slack = Math.max(2, job.duration);
      if (Math.abs(lead) <= slack || (keepPolicy && lead > 0 && lead <= gaps.maxSeconds)) timeline.offset = timelines[0].offset;
    }
    const tolerance = Math.max(1, (job.duration || 0) * 0.5);
    offset = mapSegmentOffset(timeline, job, ref, tolerance, gaps);
    await addSegment(job, demuxed, offset);
    timeline.lastEnd = ref.end + offset;
    summary.convertedSegments += 1;
    convertedPerStream[job.stream] += 1;
  };

  const flushPending = async () => {
    while (pending.length) {
      const item = pending.shift();
      try {
        await placeSegment(item.job, item.demuxed);
      } finally {
        item.demuxed.input.dispose?.();
      }
    }
  };

  // One clock for all streams at the start: the earliest first packet of any stream (relative to its
  // playlist position) becomes the output's zero, so a separate audio rendition that starts slightly
  // before the video (B-frame delay, AAC priming) keeps its first packets instead of going negative.
  // With gapPolicy "keep" a stream that starts later on that clock by up to maxKeptGapSeconds (its
  // first segments were left out of the list) is kept on it too, so it starts after a hole instead of
  // being pulled to the start and out of step with the other stream.
  const anchorStreams = () => {
    const firsts = [];
    for (let s = 0; s < streams.length; s += 1) {
      const item = pending.find((entry) => entry.job.stream === s);
      const ref = item ? referenceTrack(item.demuxed.tracks) : null;
      if (ref) firsts.push({ s, job: item.job, lead: ref.start - item.job.start });
    }
    if (!firsts.length) return;
    const anchor = Math.min(...firsts.map((entry) => entry.lead));
    for (const entry of firsts) {
      const late = entry.lead - anchor;
      if (late <= Math.max(2, entry.job.duration || 0) || (keepPolicy && late <= gaps.maxSeconds)) timelines[entry.s].offset = -anchor;
    }
  };

  const readyToStart = () => streams.every((_, index) => firstSeen[index] || streamDone[index]);

  try {
    // Init segments (EXT-X-MAP) first: a missing init segment is fatal, as it was before.
    for (let s = 0; s < streams.length; s += 1) {
      if (!streams[s].init) continue;
      throwIfCancelled();
      try {
        const bytes = toBytes(await options.loadInit(streams[s], s, { signal }));
        const check = checkWholeSegment(bytes, "isobmff");
        if (!check.ok && !/no moof\/mdat or moov/.test(check.reason)) throw new Error("init segment " + check.reason);
        inits[s] = bytes;
      } catch (error) {
        if (isCancelled(error, signal)) throw cancelledError();
        if (error instanceof StreamEngineError) throw error;
        throw new StreamEngineError(String(error?.message || error), "init", { cause: error });
      }
    }

    for (let i = 0; i < total; i += 1) {
      const job = jobs[i];
      const result = await readAhead.take(i);
      throwIfCancelled();
      const lastOfStream = job.last;
      if (!result.ok) {
        failOrSkip(job, result.error);
      } else {
        let bytes = result.value.bytes;
        let demuxed = null;
        try {
          demuxed = await demuxSegment(MB, inits[job.stream] ? concatBytes([inits[job.stream], bytes]) : bytes);
          let ref = referenceTrack(demuxed.tracks);
          // Second check, for segments that pass the framing check but may still be cut: media far
          // shorter than its EXTINF (under half); for MPEG-TS (which can be cut on a whole 188-byte
          // packet) also media under 90% of its EXTINF, or a last length-declaring PES packet that
          // stops early. Load it once more; a different answer replaces it, the same answer is kept.
          // Some playlists overstate EXTINF: once a 90% refetch returns the same bytes, that stream
          // keeps only the half and PES checks, so the extra loads stop after one.
          const span = ref ? ref.end - ref.start : 0;
          const isTs = result.value.container === "ts";
          const tooShort = job.duration >= 1 && span < job.duration * 0.5;
          const short = isTs && job.duration >= 1 && !looseExtinf[job.stream] && span < job.duration * 0.9;
          const pesCut = isTs && tsLastPesIncomplete(bytes);
          if (ref && (tooShort || short || pesCut)) {
            summary.incompleteRefetches += 1;
            let again = null;
            try {
              again = toBytes(await options.loadSegment(job, { attempt: wholeRetries + 1, signal }));
            } catch (error) {
              if (isCancelled(error, signal)) throw error;
            }
            // A failed second load keeps the first answer.
            const check = again ? checkWholeSegment(again) : { ok: false };
            if (check.ok && check.bytes.byteLength !== bytes.byteLength) {
              demuxed.input.dispose?.();
              bytes = check.bytes;
              demuxed = await demuxSegment(MB, inits[job.stream] ? concatBytes([inits[job.stream], bytes]) : bytes);
              ref = referenceTrack(demuxed.tracks);
            } else if (check.ok && short && !tooShort && !pesCut) {
              looseExtinf[job.stream] = true;
            }
          }
          // Bytes arrived whole but hold nothing we can copy (unsupported codec or container): a
          // conversion problem (demux: true), so the caller may fall back to the original format.
          if (!ref) throw new StreamEngineError("Segment " + (job.index + 1) + " has no audio or video packets", "segment", { demux: true });
        } catch (error) {
          demuxed?.input?.dispose?.();
          demuxed = null;
          if (isCancelled(error, signal)) throw cancelledError();
          demuxFailures += 1;
          const reason = String(error?.message || error);
          // The first segment of a stream that arrived whole but cannot be read means the stream
          // itself cannot be converted (codec or container): a conversion failure now, so the caller
          // saves the original format without first downloading and skipping every segment.
          if (!firstSeen[job.stream]) {
            throw new StreamEngineError(error instanceof StreamEngineError ? reason : "Segment " + (job.index + 1) + " could not be read: " + reason, "convert", { cause: error, demux: true });
          }
          failOrSkip(job, error instanceof StreamEngineError ? error : new StreamEngineError("Segment " + (job.index + 1) + " could not be read: " + reason, "segment", { cause: error, demux: true }));
        }
        if (demuxed) {
          if (!firstSeen[job.stream]) firstSeen[job.stream] = demuxed;
          if (started) {
            try {
              await placeSegment(job, demuxed);
            } finally {
              demuxed.input.dispose?.();
            }
          } else {
            pending.push({ job, demuxed });
            pendingBytes += bytes.byteLength;
          }
        }
      }
      if (lastOfStream) streamDone[job.stream] = true;
      if (!started && readyToStart() && firstSeen[0]) {
        await startOutput();
        anchorStreams();
        await flushPending();
      } else if (!started && (options.continueOnSegmentError ? pendingBytes > MAX_PENDING_BYTES_WHILE_SKIPPING : pending.length > MAX_PENDING_BEFORE_START)) {
        const missing = streams.findIndex((_, index) => !firstSeen[index]);
        throw new StreamEngineError(missing > 0 ? "No audio segments were successfully downloaded" : "No segments were successfully downloaded", "no-media");
      }
      onProgress({ completed: i + 1, total, skipped: summary.missingSegments, phase: "segments" });
    }

    if (!started) {
      if (!firstSeen[0]) {
        throw new StreamEngineError(
          demuxFailures ? "No segment could be read as audio or video" : "No segments were successfully downloaded",
          demuxFailures ? "convert" : "no-media",
        );
      }
      await startOutput();
      anchorStreams();
      await flushPending();
    }
    if (streams.length > 1 && streams[1].segments?.length && !convertedPerStream[1]) {
      throw new StreamEngineError("No audio segments were successfully downloaded", "no-media");
    }
    if (!convertedPerStream[0]) throw new StreamEngineError("No segments were successfully downloaded", "no-media");

    throwIfCancelled();
    onProgress({ completed: total, total, skipped: summary.missingSegments, phase: "finalizing" });
    for (const out of outTracks) out.source.close();
    await output.finalize();
    await sink.close();
    readAhead.stop();
    Object.assign(summary, missingByTime(missingIntervals));
    summary.reanchors = timelines.reduce((sum, timeline) => sum + timeline.reanchors, 0);
    summary.keptGaps = timelines.reduce((sum, timeline) => sum + timeline.keptGaps, 0);
    summary.keptGapSeconds = Math.round(Math.max(0, ...timelines.map((timeline) => timeline.keptGapSeconds)) * 1000) / 1000;
    summary.readAhead = readAhead.stats();
    summary.bytesWritten = state.bytesWritten;
    summary.size = state.size;
    return summary;
  } catch (error) {
    // Loads still running are aborted and waited for, so none retries, reports progress or holds a
    // Referer rule after the caller hears the outcome (or starts the original-format fallback).
    readAhead.stop();
    await readAhead.settled();
    for (const item of pending) item.demuxed.input.dispose?.();
    pending.length = 0;
    try {
      if (output && output.state !== "finalized" && output.state !== "canceled") await output.cancel();
    } catch {}
    try {
      await sink.abort();
    } catch {}
    if (isCancelled(error, signal)) throw cancelledError();
    if (state.outputError) throw state.outputError;
    if (error instanceof StreamEngineError) throw error;
    throw new StreamEngineError(String(error?.message || error), "convert", { cause: error });
  }
}

/**
 * Join-only save: the main stream's segments (init segment first for fMP4) written back to back in
 * their own format. Used as the fallback when the MP4 cannot be built. Same read-ahead, whole-
 * segment check and failed-segment rule as convertToMp4.
 */
export async function joinSegments(options) {
  const stream = options.stream;
  const signal = options.signal || null;
  const sink = options.sink;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const isFatalLoadError = typeof options.isFatalLoadError === "function" ? options.isFatalLoadError : () => false;
  const wholeRetries = Math.max(0, Number.isFinite(Number(options.wholeSegmentRetries)) ? Number(options.wholeSegmentRetries) : 2);
  const onSegmentLoaded = typeof options.onSegmentLoaded === "function" ? options.onSegmentLoaded : () => {};
  const onSegmentSkipped = typeof options.onSegmentSkipped === "function" ? options.onSegmentSkipped : () => {};
  const jobs = planJobs([stream]);
  const summary = { totalSegments: jobs.length, joinedSegments: 0, missingSegments: 0, missingVideoSegments: 0, missingAudioSegments: 0, missingPlaces: 0, missingSeconds: 0, skipped: [], size: 0 };
  const missingIntervals = [];
  let position = 0;
  const write = async (bytes) => {
    if (signal?.aborted) throw cancelledError();
    await sink.write(position, bytes);
    position += bytes.byteLength;
  };
  const readAhead = createReadAhead({
    count: jobs.length,
    concurrency: options.concurrency,
    window: options.window,
    signal,
    stopOnError: !options.continueOnSegmentError,
    load: async (index, loadSignal) => {
      const loaded = await loadWholeSegment({ job: jobs[index], loadSegment: options.loadSegment, retries: wholeRetries, signal: loadSignal });
      onSegmentLoaded(jobs[index]);
      return loaded.raw; // join-only keeps the bytes exactly as fetched (no trailing-byte trim)
    },
  });
  try {
    if (stream.init) await write(toBytes(await options.loadInit(stream, 0, { signal })));
    for (let i = 0; i < jobs.length; i += 1) {
      const result = await readAhead.take(i);
      if (result.ok) {
        await write(result.value);
        summary.joinedSegments += 1;
      } else {
        if (isCancelled(result.error, signal)) throw cancelledError();
        if (isFatalLoadError(result.error) || !options.continueOnSegmentError) throw result.error;
        summary.missingSegments += 1;
        summary.missingVideoSegments += 1;
        missingIntervals.push({ start: jobs[i].start, end: jobs[i].start + jobs[i].duration });
        summary.skipped.push({ stream: "main", segment: i, seconds: jobs[i].duration, reason: String(result.error?.message || result.error) });
        onSegmentSkipped(jobs[i], result.error);
      }
      onProgress({ completed: i + 1, total: jobs.length, skipped: summary.missingSegments, phase: "segments" });
    }
    if (!summary.joinedSegments) throw new StreamEngineError("No segments were successfully downloaded", "no-media");
    await sink.close();
    readAhead.stop();
    Object.assign(summary, missingByTime(missingIntervals));
    summary.size = position;
    return summary;
  } catch (error) {
    readAhead.stop();
    await readAhead.settled();
    try {
      await sink.abort();
    } catch {}
    if (isCancelled(error, signal)) throw cancelledError();
    throw error;
  }
}
