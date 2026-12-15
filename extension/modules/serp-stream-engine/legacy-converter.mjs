// SERP legacy converter adapter: the call shapes the legacy offscreen pages use (HLS2MP4,
// SimpleHLS2MP4Converter, DASH2MP4) implemented over the SERP stream engine (./stream-engine.mjs)
// and Mediabunny 1.66.0 (./mediabunny.min.mjs, MPL-2.0, unmodified).
//
// Written by SERP. The interface was taken only from the legacy CALLERS (offscreen.js,
// offscreen-faststream-legacy.js, offscreen-hls.js, offscreen/faststream-legacy/*.js) and the
// fleet census (workspace docs/audits/2026-11-16-serp-video-tools-all-downloader/research/
// 8-legacy-census-2026-11-17.md, section B). The files this replaces were not opened.
// Canonical copy: scripts/stream-engine-adapter/canonical/ (synced into apps by
// scripts/stream-engine-adapter/sync-stream-engine-adapter.mjs).
//
// What it does: every conversion hands the caller's segment bytes to convertToMp4, which copies
// the packets (no decode, no encode) into one progressive MP4 with a single timeline starting at 0,
// so the file's duration is the media's real duration. The MP4 is collected as Blob parts, so the
// finished file sits in the browser's Blob storage rather than in one JavaScript buffer.
//
// Gaps (engine 1.1.0 gapPolicy): ./adapter-config.mjs is written per app by the sync script from the
// app's ADOPTED entry. "keep" (the live recorders: they leave a lost live segment out and the file
// keeps its hole, ~scripts/qa-tests/hls-live-gaps/hls-live-gaps.test.mjs:78) keeps an unannounced
// forward media-time jump as a hole; "close" (every other app, the engine default) closes it as
// engine 1.0.0 did. Fragment objects pass their fragment.sn as the segment's `sequence`, so under
// "close" a separate-rendition job whose numbers show a lost segment keeps picture and sound in step.

import * as BundledMediabunny from "./mediabunny.min.mjs";
import { convertToMp4, detectContainer, stripToTsSync, CANCELLED_MESSAGE as ENGINE_CANCELLED } from "./stream-engine.mjs";
import { GAP_POLICY } from "./adapter-config.mjs";

export const LEGACY_ADAPTER_VERSION = "1.2.0";
// The gap policy this copy of the adapter runs with (from ./adapter-config.mjs).
export const LEGACY_GAP_POLICY = GAP_POLICY;
// Callers compare the rejection text exactly (offscreen.js callers).
export const CONVERSION_CANCELLED = "Conversion cancelled";

let sharedLogger = null;

export function setLegacyConverterLogger(fn) {
  sharedLogger = typeof fn === "function" ? fn : null;
}

function log(label, payload) {
  if (!sharedLogger) return;
  try {
    sharedLogger(label, payload || {});
  } catch {}
}

// ---------------------------------------------------------------------------------------------
// Bytes from whatever the callers hand over
// ---------------------------------------------------------------------------------------------

function isBlobLike(value) {
  return Boolean(value) && typeof value === "object" && typeof value.arrayBuffer === "function" && typeof value.size === "number";
}

function isArrayBufferLike(value) {
  const tag = Object.prototype.toString.call(value);
  return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
}

/** Uint8Array view of an ArrayBuffer, typed array, DataView or Blob (cross-realm safe). */
export async function bytesOf(value) {
  const data = await value;
  if (data == null) return new Uint8Array(0);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (isArrayBufferLike(data)) return new Uint8Array(data);
  if (isBlobLike(data)) return new Uint8Array(await data.arrayBuffer());
  if (Array.isArray(data)) return Uint8Array.from(data);
  throw new TypeError("Unsupported segment data (" + Object.prototype.toString.call(data) + ")");
}

/**
 * Reads one fragment object as the callers build them:
 *   { track, fragment: { sn, cc }, getEntry() -> { getDataFromBlob() -> ArrayBuffer } }   (HLS)
 *   { track, getEntry() -> { getData() -> Blob } }                                            (DASH)
 * Raw bytes and { data } wrappers are accepted too (SimpleHLS2MP4Converter callers).
 */
export async function readFragmentBytes(item) {
  if (item && typeof item === "object" && typeof item.getEntry === "function") {
    const entry = await item.getEntry();
    if (entry && typeof entry.getDataFromBlob === "function") return bytesOf(entry.getDataFromBlob());
    if (entry && typeof entry.getData === "function") return bytesOf(entry.getData());
    if (entry && typeof entry.arrayBuffer === "function") return bytesOf(entry);
    throw new TypeError("Fragment entry has no data");
  }
  return bytesOf(unwrapData(item));
}

function unwrapData(item) {
  let value = item;
  // { data: bytes } and { data: { data: bytes } } wrappers (offscreen-faststream-legacy.js:572-574).
  for (let depth = 0; depth < 2; depth += 1) {
    if (value && typeof value === "object" && !ArrayBuffer.isView(value) && !isArrayBufferLike(value) && !isBlobLike(value) && "data" in value) value = value.data;
  }
  return value;
}

function isFragmentObject(item) {
  return Boolean(item) && typeof item === "object" && typeof item.getEntry === "function";
}

function trackOf(item) {
  const track = Number(item?.track);
  return track === 1 ? 1 : 0;
}

function sequenceOf(item, fallback) {
  const sn = Number(item?.fragment?.sn ?? item?.sn);
  return Number.isFinite(sn) ? sn : fallback;
}

// The media sequence number a fragment object carries (fragment.sn), or null. Raw bytes and { data }
// wrappers have none: an array index is not evidence of anything.
function explicitSequenceOf(item) {
  if (!isFragmentObject(item)) return null;
  const raw = item?.fragment?.sn ?? item?.sn;
  if (raw === null || raw === undefined || raw === "") return null;
  const sn = Number(raw);
  return Number.isFinite(sn) ? sn : null;
}

function discontinuityOf(item) {
  const cc = Number(item?.fragment?.cc ?? item?.cc);
  return Number.isFinite(cc) ? cc : 0;
}

/**
 * Splits a first fMP4 segment into its init part and media part. An init segment is the boxes before
 * the first moof (ftyp, moov, ...) when there is a moov; a segment that is the init segment and the
 * first fragment glued together gives both parts. A self-contained MP4 (moov + mdat, no moof) and
 * anything that is not ISO BMFF give no init.
 */
export function splitInitSegment(bytes) {
  if (detectContainer(bytes) !== "isobmff") return { init: null, media: bytes };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let sawMoov = false;
  let sawMdat = false;
  while (offset + 8 <= bytes.length) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (size === 1 && offset + 16 <= bytes.length) size = Number(view.getBigUint64(offset + 8));
    else if (size === 0) size = bytes.length - offset;
    if (size < 8) break;
    if (type === "moof") {
      if (!sawMoov || sawMdat) break;
      return { init: bytes.subarray(0, offset), media: bytes.subarray(offset) };
    }
    if (type === "mdat") sawMdat = true;
    if (type === "moov") sawMoov = true;
    offset += size;
  }
  if (sawMoov && !sawMdat) return { init: bytes, media: new Uint8Array(0) };
  return { init: null, media: bytes };
}

// Bytes the engine sees for one segment: TS with leading junk (a disguise prefix) is cut back to its
// first sync point, and fMP4/WebM media segments get their init segment in front.
function prepareSegmentBytes(bytes, init) {
  let out = bytes;
  if (detectContainer(out) === "unknown") {
    const stripped = stripToTsSync(out);
    if (stripped !== out && detectContainer(stripped) === "ts") out = stripped;
  }
  if (init && init.byteLength) {
    const joined = new Uint8Array(init.byteLength + out.byteLength);
    joined.set(init, 0);
    joined.set(out, init.byteLength);
    out = joined;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// One H.264 level per MPEG-TS stream
// ---------------------------------------------------------------------------------------------
//
// Some encoders write a different level into each segment's sequence parameter set (SPS): one public
// Loom (302f6b41..., checked 5 Dec 2026) has levels 3.1, 3.2 and 6.0 across its ~4 s segments. The
// MP4 keeps the first segment's SPS as the track's decoder configuration (avcC) and the later SPS
// in-band. ffmpeg and Chrome play that, but Apple's decoder (QuickTime, Finder preview, Safari) stops
// at the first in-band SPS whose level differs: the picture freezes after the first segment, seeking
// shows black, the sound keeps playing (skool-bulk-downloader support conv_c9c25326, 3 Dec 2026:
// "the video freezes after exactly 4 seconds").
//
// So before a TS stream is converted, its SPS are read (a read-only pass over the bytes the caller
// already holds) and, when they carry more than one level, every SPS is given the highest one as each
// segment is handed to the engine. A level is a ceiling, so the highest is valid for every segment.
// Only the level_idc byte changes (the fourth byte of the SPS NAL unit: header, profile_idc,
// constraint flags, level_idc): every TS packet, PES length and timestamp stays as it was. No
// emulation-prevention byte can sit before it (profile_idc is never 0) and a level is never 0-3, so
// the new byte cannot form or break a start code. Level 1b (level_idc 11 with constraint_set3 in the
// Baseline, Main and Extended profiles) would change meaning, so such streams are left as they are.

const TS_PACKET = 188;
const TS_SYNC = 0x47;
const TS_STREAM_TYPE_H264 = 0x1b;
const H264_NAL_SPS = 7;
const H264_LEVEL_1B_PROFILES = new Set([66, 77, 88]);
const SPS_LEVEL_INDEX = 3; // within the SPS NAL unit, header byte included

function tsFirstPacket(bytes) {
  const limit = Math.min(bytes.length - TS_PACKET * 2, TS_PACKET * 4);
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] === TS_SYNC && bytes[i + TS_PACKET] === TS_SYNC && bytes[i + TS_PACKET * 2] === TS_SYNC) return i;
  }
  return bytes.length >= TS_PACKET && bytes[0] === TS_SYNC ? 0 : -1;
}

function tsPayloadStart(bytes, off) {
  const afc = (bytes[off + 3] >> 4) & 3;
  if (afc === 0 || afc === 2) return -1;
  const p = afc === 3 ? off + 5 + bytes[off + 4] : off + 4;
  return p < off + TS_PACKET ? p : -1;
}

// The H.264 elementary-stream PIDs named by the segment's PAT/PMT.
function tsH264Pids(bytes, start) {
  let pmtPids = new Set();
  const pids = new Set();
  for (let off = start; off + TS_PACKET <= bytes.length && !pids.size; off += TS_PACKET) {
    if (bytes[off] !== TS_SYNC || !(bytes[off + 1] & 0x40)) continue;
    const pid = ((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2];
    if (pid !== 0 && !pmtPids.has(pid)) continue;
    const p = tsPayloadStart(bytes, off);
    if (p < 0) continue;
    const s = p + 1 + bytes[p];
    const packetEnd = off + TS_PACKET;
    if (s + 12 > packetEnd) continue;
    const end = Math.min(packetEnd, s + 3 + (((bytes[s + 1] & 0x0f) << 8) | bytes[s + 2]) - 4);
    if (pid === 0 && bytes[s] === 0x00) {
      const found = new Set();
      for (let q = s + 8; q + 4 <= end; q += 4) {
        if ((bytes[q] << 8 | bytes[q + 1]) !== 0) found.add(((bytes[q + 2] & 0x1f) << 8) | bytes[q + 3]);
      }
      if (found.size) pmtPids = found;
    } else if (pid !== 0 && bytes[s] === 0x02) {
      for (let q = s + 12 + (((bytes[s + 10] & 0x0f) << 8) | bytes[s + 11]); q + 5 <= end; q += 5 + (((bytes[q + 3] & 0x0f) << 8) | bytes[q + 4])) {
        if (bytes[q] === TS_STREAM_TYPE_H264) pids.add(((bytes[q + 1] & 0x1f) << 8) | bytes[q + 2]);
      }
    }
  }
  return pids;
}

/**
 * The SPS NAL units of one MPEG-TS segment's H.264 stream: [{ levelAt, level, level1b }], levelAt
 * being the offset of level_idc in `bytes`. Follows start codes and SPS across TS packet boundaries.
 * Anything that is not TS with an H.264 stream gives [].
 */
export function tsH264Sps(bytes) {
  if (!(bytes instanceof Uint8Array)) return [];
  const start = tsFirstPacket(bytes);
  if (start < 0) return [];
  const pids = tsH264Pids(bytes, start);
  if (!pids.size) return [];
  const found = [];
  let zeros = 0;
  let header = false; // the next payload byte is a NAL header
  let sps = null; // { at: [offsets of the first four NAL bytes], data: [their values] }
  const keep = () => {
    if (sps && sps.data.length > SPS_LEVEL_INDEX) {
      const [, profile, flags, level] = sps.data;
      found.push({ levelAt: sps.at[SPS_LEVEL_INDEX], level, level1b: H264_LEVEL_1B_PROFILES.has(profile) && (flags & 0x10) !== 0 && level === 11 });
    }
    sps = null;
  };
  for (let off = start; off + TS_PACKET <= bytes.length; off += TS_PACKET) {
    if (bytes[off] !== TS_SYNC || !pids.has(((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2])) continue;
    let p = tsPayloadStart(bytes, off);
    if (p < 0) continue;
    if (bytes[off + 1] & 0x40) {
      // A new PES packet: step over its header.
      sps = null;
      zeros = 0;
      header = false;
      if (p + 9 > off + TS_PACKET || bytes[p] !== 0 || bytes[p + 1] !== 0 || bytes[p + 2] !== 1) continue;
      p += 9 + bytes[p + 8];
    }
    for (let i = p; i < off + TS_PACKET; i += 1) {
      const b = bytes[i];
      if (header) {
        header = false;
        if ((b & 0x1f) === H264_NAL_SPS) sps = { at: [i], data: [b] };
      } else if (b === 1 && zeros >= 2) {
        sps = null;
        header = true;
      } else if (sps) {
        sps.at.push(i);
        sps.data.push(b);
        if (sps.data.length > SPS_LEVEL_INDEX) keep();
      }
      zeros = b === 0 ? zeros + 1 : 0;
    }
  }
  return found;
}

/**
 * The level every SPS of one TS stream should carry: the highest of its levels when there is more
 * than one, else null (nothing to change). items: the stream's items ({ read() }), read once here;
 * an item that cannot be read is left to the conversion to report.
 */
export async function tsH264TargetLevel(items, prefix, signal) {
  const levels = new Set();
  for (let i = 0; i < items.length; i += 1) {
    if (signal?.aborted) throw new Error(CONVERSION_CANCELLED);
    let bytes;
    try {
      bytes = prepareSegmentBytes(await items[i].read(), prefix);
    } catch {
      continue;
    }
    // Only MPEG-TS streams: the first readable segment decides.
    if (!levels.size && i === 0 && detectContainer(bytes) !== "ts") return null;
    for (const sps of tsH264Sps(bytes)) {
      if (sps.level1b) return null;
      levels.add(sps.level);
    }
  }
  return levels.size > 1 ? { level: Math.max(...levels), levels: [...levels].sort((a, b) => a - b) } : null;
}

/** `bytes` with every SPS level set to `level` (a copy when anything changes; the caller's bytes stay). */
export function withTsH264Level(bytes, level) {
  if (!level) return bytes;
  const list = tsH264Sps(bytes).filter((sps) => sps.level !== level);
  if (!list.length) return bytes;
  const out = new Uint8Array(bytes);
  for (const sps of list) out[sps.levelAt] = level;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Program tables for MPEG-TS segments that start without them
// ---------------------------------------------------------------------------------------------
//
// Each segment is opened on its own, and the demuxer needs the PAT and PMT to find the streams. Loom
// (ca6a726e..., checked 6 Dec 2026) writes them only at the start of its first video segment: segment
// 1 has its first PAT 8150 packets in (near its end), segment 14 has none. Every later segment then
// failed with "could not extract AVCDecoderConfigurationRecord", was left out as a damaged segment,
// and the MP4's video track ended after ~4 s while the separate audio kept going: the picture froze
// at 4 s and seeking past it showed black (skool-bulk-downloader support conv_c9c25326, still seen on
// 4.0.34). So a TS segment whose first elementary-stream packet comes before any PAT gets the first
// PAT and PMT packets seen in its stream put in front. Its own bytes are unchanged.

function tsPid(bytes, off) {
  return ((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2];
}

/** The first PAT packet and the PMT packets it names, as one 188-byte-aligned copy, or null. */
export function tsProgramTables(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  const start = tsFirstPacket(bytes);
  if (start < 0) return null;
  let pat = null;
  let pmtPids = null;
  const pmts = new Map();
  for (let off = start; off + TS_PACKET <= bytes.length; off += TS_PACKET) {
    if (bytes[off] !== TS_SYNC || !(bytes[off + 1] & 0x40)) continue;
    const pid = tsPid(bytes, off);
    const p = tsPayloadStart(bytes, off);
    if (p < 0) continue;
    const s = p + 1 + bytes[p];
    if (s + 12 > off + TS_PACKET) continue;
    if (pid === 0 && !pat && bytes[s] === 0x00) {
      const end = Math.min(off + TS_PACKET, s + 3 + (((bytes[s + 1] & 0x0f) << 8) | bytes[s + 2]) - 4);
      const found = new Set();
      for (let q = s + 8; q + 4 <= end; q += 4) {
        if ((bytes[q] << 8 | bytes[q + 1]) !== 0) found.add(((bytes[q + 2] & 0x1f) << 8) | bytes[q + 3]);
      }
      if (!found.size) continue;
      pat = bytes.subarray(off, off + TS_PACKET);
      pmtPids = found;
    } else if (pmtPids && pmtPids.has(pid) && !pmts.has(pid) && bytes[s] === 0x02) {
      pmts.set(pid, bytes.subarray(off, off + TS_PACKET));
      if (pmts.size === pmtPids.size) break;
    }
  }
  if (!pat || !pmts.size) return null;
  const out = new Uint8Array(TS_PACKET * (1 + pmts.size));
  out.set(pat, 0);
  let at = TS_PACKET;
  for (const packet of pmts.values()) {
    out.set(packet, at);
    at += TS_PACKET;
  }
  return out;
}

/** True when a TS segment's first non-PSI packet comes before any PAT (a demuxer cannot start it). */
export function tsStartsWithoutPat(bytes) {
  if (!(bytes instanceof Uint8Array)) return false;
  const start = tsFirstPacket(bytes);
  if (start < 0) return false;
  for (let off = start; off + TS_PACKET <= bytes.length; off += TS_PACKET) {
    if (bytes[off] !== TS_SYNC) continue;
    const pid = tsPid(bytes, off);
    if (pid === 0) return false;
    if (pid === 0x1fff || pid < 0x20) continue;
    // A PMT (table_id 2) before the PAT still leaves the demuxer without the PAT.
    return true;
  }
  return false;
}

/**
 * The program tables of one TS stream (from its first segment that has them), or null when the stream
 * is not TS or every segment already starts with its own. items: the stream's items ({ read() }).
 */
export async function tsStreamProgramTables(items, prefix, signal) {
  let tables = null;
  let needed = false;
  for (let i = 0; i < items.length && !(tables && needed); i += 1) {
    if (signal?.aborted) throw new Error(CONVERSION_CANCELLED);
    let bytes;
    try {
      bytes = prepareSegmentBytes(await items[i].read(), prefix);
    } catch {
      continue;
    }
    if (i === 0 && detectContainer(bytes) !== "ts") return null;
    if (!tables) {
      const found = tsProgramTables(bytes);
      if (found) tables = found.slice();
    }
    if (tsStartsWithoutPat(bytes)) needed = true;
  }
  return tables && needed ? tables : null;
}

/** `bytes` with `tables` in front when it starts without a PAT (else `bytes` itself). */
export function withTsProgramTables(bytes, tables) {
  if (!tables || !tsStartsWithoutPat(bytes)) return bytes;
  const start = tsFirstPacket(bytes);
  const body = start > 0 ? bytes.subarray(start) : bytes;
  const out = new Uint8Array(tables.length + body.length);
  out.set(tables, 0);
  out.set(body, tables.length);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Output: positioned writes collected as Blob parts
// ---------------------------------------------------------------------------------------------

/**
 * Sink for convertToMp4 that turns every write into a Blob part at once, so the MP4 is held by the
 * browser's Blob storage instead of a growing JavaScript buffer. A write inside earlier output (the
 * muxer filling in a box size) rebuilds only the part it touches, from Blob slices.
 */
export function createBlobPartsSink() {
  const parts = []; // { position, size, blob } in order, contiguous
  let size = 0;
  let aborted = false;
  const blobOf = (bytes) => new Blob([bytes]);
  return {
    get size() {
      return size;
    },
    get aborted() {
      return aborted;
    },
    async write(position, data) {
      const bytes = data instanceof Uint8Array ? data : await bytesOf(data);
      const end = position + bytes.byteLength;
      if (position > size) {
        parts.push({ position: size, size: position - size, blob: blobOf(new Uint8Array(position - size)) });
        size = position;
      }
      if (position < size) {
        for (const part of parts) {
          const partEnd = part.position + part.size;
          if (partEnd <= position || part.position >= end) continue;
          const from = Math.max(position, part.position);
          const to = Math.min(end, partEnd);
          part.blob = new Blob([
            part.blob.slice(0, from - part.position),
            bytes.subarray(from - position, to - position),
            part.blob.slice(to - part.position),
          ]);
        }
      }
      if (end > size) {
        const tail = bytes.subarray(size - position);
        parts.push({ position: size, size: tail.byteLength, blob: blobOf(tail) });
        size = end;
      }
    },
    async close() {},
    async abort() {
      aborted = true;
      parts.length = 0;
      size = 0;
    },
    toBlob(type = "video/mp4") {
      return new Blob(parts.map((part) => part.blob), { type });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Mediabunny with a track filter (video-only / audio-only conversions)
// ---------------------------------------------------------------------------------------------

function mediabunnyKeeping(types) {
  const MB = BundledMediabunny;
  if (types.has("video") && types.has("audio")) return MB;
  class FilteredInput extends MB.Input {
    async getTracks() {
      const tracks = await super.getTracks();
      return tracks.filter((track) => types.has(track.type));
    }
  }
  return { ...MB, Input: FilteredInput };
}

// ---------------------------------------------------------------------------------------------
// One conversion
// ---------------------------------------------------------------------------------------------

/**
 * streams: [{ role: "main"|"audio", init: Uint8Array|null, items: [{ read() -> Uint8Array, discontinuity, sequence }], seconds }]
 *   (sequence: the fragment's media sequence number, or null when the caller gave none)
 * keep: Set of "video"/"audio" for the main stream (separate audio keeps only audio).
 * gapPolicy: "close" | "keep" (defaults to this app's adapter-config.mjs).
 * Resolves to a video/mp4 Blob; rejects with Error("Conversion cancelled") on cancel.
 */
export async function runConversion({ streams, keep, signal, onProgress, label, gapPolicy = GAP_POLICY }) {
  const usable = streams.filter((stream, index) => index === 0 || stream.items.length);
  if (!usable.length || !usable[0].items.length) throw new Error("No segments to convert");
  // Per-segment durations are not part of the legacy call shape. The total (level.details.totalduration
  // or the DASH duration) spread evenly is close enough for the engine's two uses of it: interleaving a
  // separate audio rendition with the video, and keeping a left-out segment's gap in the timeline.
  // Without a total, a single stream gets 0 and two streams are interleaved by their share of segments.
  const engineStreams = usable.map((stream) => {
    let per = 0;
    if (stream.seconds > 0) per = stream.seconds / stream.items.length;
    else if (usable.length > 1) per = 1 / stream.items.length;
    // An ISO BMFF init segment goes through the engine's own init path (EXT-X-MAP); any other init
    // (WebM DASH) is put in front of each media segment.
    const isoInit = Boolean(stream.init) && detectContainer(stream.init) === "isobmff";
    return {
      role: stream.role,
      init: isoInit ? { bytes: stream.init } : null,
      prefix: isoInit ? null : stream.init,
      segments: stream.items.map((item) => {
        const segment = { duration: per, discontinuity: item.discontinuity || 0, item };
        if (item.sequence !== null && item.sequence !== undefined) segment.sequence = item.sequence;
        return segment;
      }),
    };
  });
  // With a separate audio rendition the engine itself takes video from the main stream and audio from
  // the audio stream, so the filter only applies to single-stream conversions.
  const MB = usable.length > 1 ? BundledMediabunny : mediabunnyKeeping(keep);
  const sink = createBlobPartsSink();
  const started = Date.now();
  log("convert-start", { label, gapPolicy, streams: usable.map((stream) => ({ role: stream.role, segments: stream.items.length, init: Boolean(stream.init) })) });
  try {
    // One H.264 level per TS stream (see tsH264TargetLevel above).
    const h264Levels = [];
    // Program tables for TS segments that start without them (see tsProgramTables above).
    const programTables = [];
    for (let s = 0; s < engineStreams.length; s += 1) {
      const target = engineStreams[s].init ? null : await tsH264TargetLevel(usable[s].items, engineStreams[s].prefix, signal);
      h264Levels.push(target ? target.level : null);
      if (target) log("h264-level", { label, stream: engineStreams[s].role, levels: target.levels, level: target.level });
      const tables = engineStreams[s].init ? null : await tsStreamProgramTables(usable[s].items, engineStreams[s].prefix, signal);
      programTables.push(tables);
      if (tables) log("ts-program-tables", { label, stream: engineStreams[s].role });
    }
    const summary = await convertToMp4({
      streams: engineStreams,
      sink,
      mediabunny: MB,
      signal,
      concurrency: 1,
      window: 2,
      // The bytes are already downloaded: reading them again gives the same answer.
      wholeSegmentRetries: 0,
      // A damaged segment is left out (its gap stays in the timeline) instead of failing the file.
      continueOnSegmentError: true,
      // A segment the caller left out of the list: "keep" keeps its hole, "close" closes it.
      gapPolicy,
      loadSegment: async (job) => withTsProgramTables(withTsH264Level(prepareSegmentBytes(await job.segment.item.read(), engineStreams[job.stream].prefix), h264Levels[job.stream]), programTables[job.stream]),
      loadInit: async (stream) => stream.init.bytes,
      onProgress: ({ completed, total }) => {
        if (typeof onProgress === "function" && total > 0) onProgress(Math.min(1, completed / total));
      },
    });
    const blob = sink.toBlob("video/mp4");
    try {
      // Extra information for callers that want it; old callers ignore it.
      Object.defineProperty(blob, "serpConversion", {
        value: {
          engine: summary.engine,
          engineVersion: summary.engineVersion,
          adapterVersion: LEGACY_ADAPTER_VERSION,
          missingSegments: summary.missingSegments,
          missingSeconds: summary.missingSeconds,
          gapPolicy: summary.gapPolicy,
          keptGaps: summary.keptGaps,
          keptGapSeconds: summary.keptGapSeconds,
          tracks: summary.tracks,
          h264Levels,
        },
        enumerable: false,
      });
    } catch {}
    log("convert-done", { label, ms: Date.now() - started, size: blob.size, missingSegments: summary.missingSegments, keptGaps: summary.keptGaps, keptGapSeconds: summary.keptGapSeconds, tracks: summary.tracks });
    if (typeof onProgress === "function") onProgress(1);
    return blob;
  } catch (error) {
    if (signal?.aborted || error?.code === "cancelled" || error?.message === ENGINE_CANCELLED) {
      log("convert-cancelled", { label });
      throw new Error(CONVERSION_CANCELLED);
    }
    log("convert-failed", { label, message: String(error?.message || error), code: error?.code });
    const failure = new Error(String(error?.message || error));
    failure.code = error?.code;
    failure.cause = error;
    throw failure;
  }
}

/**
 * Builds the stream list from fragment-like items. The first item of a stream that is an ISO BMFF
 * init segment (ftyp/moov, no media) becomes that stream's init segment.
 */
export async function streamFromItems(role, items, { init = null, seconds = 0, sortBySequence = false } = {}) {
  let list = items.map((item, index) => ({ item, index, sn: sequenceOf(item, index) }));
  if (sortBySequence) list = list.slice().sort((a, b) => a.sn - b.sn || a.index - b.index);
  let initBytes = init ? await bytesOf(init) : null;
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!initBytes && i === 0) {
      const { init: found, media } = splitInitSegment(await readFragmentBytes(entry.item));
      if (found) initBytes = found;
      if (media.byteLength) out.push({ read: async () => media, discontinuity: discontinuityOf(entry.item), sequence: explicitSequenceOf(entry.item) });
      continue;
    }
    out.push({ read: () => readFragmentBytes(entry.item), discontinuity: discontinuityOf(entry.item), sequence: explicitSequenceOf(entry.item) });
  }
  return { role, init: initBytes && initBytes.byteLength ? initBytes : null, items: out, seconds: Number(seconds) || 0 };
}

// ---------------------------------------------------------------------------------------------
// Minimal event emitter (on / off / emit), as the callers use it
// ---------------------------------------------------------------------------------------------

export class SerpEvents {
  constructor() {
    this._listeners = new Map();
  }
  on(event, fn) {
    if (typeof fn !== "function") return this;
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return this;
  }
  off(event, fn) {
    this._listeners.get(event)?.delete(fn);
    return this;
  }
  once(event, fn) {
    const wrapped = (...args) => {
      this.off(event, wrapped);
      fn(...args);
    };
    return this.on(event, wrapped);
  }
  emit(event, ...args) {
    for (const fn of [...(this._listeners.get(event) || [])]) {
      try {
        fn(...args);
      } catch {}
    }
  }
  removeAllListeners() {
    this._listeners.clear();
  }
}

function codecWanted(value) {
  // A level names its codecs; "" means "leave this kind of track out" (whop/loom video-only and
  // audio-only passes). A missing field means "keep".
  return value !== "";
}

function keepFromLevel(level) {
  const keep = new Set();
  if (codecWanted(level?.videoCodec)) keep.add("video");
  if (codecWanted(level?.audioCodec)) keep.add("audio");
  if (!keep.size) {
    keep.add("video");
    keep.add("audio");
  }
  return keep;
}

function secondsOf(level) {
  const total = Number(level?.details?.totalduration ?? level?.totalduration ?? level?.duration);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

// ---------------------------------------------------------------------------------------------
// HLS2MP4
// ---------------------------------------------------------------------------------------------

export class HLS2MP4 extends SerpEvents {
  /** Optional logger hook (loom, whop): fn(label, payload). */
  static setLogger(fn) {
    setLegacyConverterLogger(fn);
  }

  constructor() {
    super();
    // Accepted for the loom/whop callers. noEdts: the output never needs an edit list because its
    // timeline starts at 0. forceZeroCts: not applied; the packets keep their real composition times,
    // which B-frame video needs to play and seek correctly (see REPORT.md, "loom/whop flags").
    this.forceZeroCts = false;
    this.noEdts = false;
    this._controller = null;
    this._resetStreaming();
  }

  _resetStreaming() {
    this._setup = null;
    this._setupCancelled = false;
    this._videoFragments = [];
    this._audioFragments = [];
  }

  async _run(parts, label) {
    const controller = new AbortController();
    this._controller = controller;
    try {
      const { level, videoInit, audioLevel, audioInit, videoItems, audioItems } = parts;
      const streams = [];
      let keep;
      if (videoItems.length) {
        streams.push(await streamFromItems("main", videoItems, { init: videoInit, seconds: secondsOf(level), sortBySequence: true }));
        keep = audioItems.length ? new Set(["video"]) : keepFromLevel(level);
      }
      if (audioItems.length) {
        // Audio only (the loom/whop audio pass): the audio rendition is the only stream.
        const role = streams.length ? "audio" : "main";
        streams.push(await streamFromItems(role, audioItems, { init: audioInit, seconds: secondsOf(audioLevel) || secondsOf(level), sortBySequence: true }));
        if (role === "main") keep = new Set(["audio"]);
      }
      if (!streams.length) throw new Error("No segments to convert");
      return await runConversion({
        streams,
        keep,
        signal: controller.signal,
        onProgress: (fraction) => this.emit("progress", fraction),
        label,
      });
    } finally {
      if (this._controller === controller) this._controller = null;
    }
  }

  /**
   * convert(level, videoInit, audioLevel, audioInit, fragments) -> Blob (video/mp4).
   * Fragments with track 1 are a separate audio rendition; track 0 (or no track) is the main stream.
   * videoInit and audioInit are optional init segments (every legacy caller passes null; an fMP4
   * init segment sent as the first fragment is found on its own).
   */
  async convert(level, videoInit, audioLevel, audioInit, fragments) {
    const list = Array.isArray(fragments) ? fragments : [];
    return this._run(
      {
        level,
        videoInit,
        audioLevel,
        audioInit,
        videoItems: list.filter((item) => trackOf(item) === 0),
        audioItems: list.filter((item) => trackOf(item) === 1),
      },
      "HLS2MP4.convert",
    );
  }

  /** Streaming form: setup, then pushFragment / pushFragmentAudio in any order, then finalize. */
  setup(level, videoInit, audioLevel, audioInit) {
    this._resetStreaming();
    this._setup = { level: level || {}, videoInit: videoInit || null, audioLevel: audioLevel || null, audioInit: audioInit || null };
  }

  async pushFragment(fragment) {
    if (this._setupCancelled) throw new Error(CONVERSION_CANCELLED);
    this._videoFragments.push(fragment);
  }

  async pushFragmentAudio(fragment) {
    if (this._setupCancelled) throw new Error(CONVERSION_CANCELLED);
    this._audioFragments.push(fragment);
  }

  async finalize() {
    if (this._setupCancelled) {
      this._resetStreaming();
      throw new Error(CONVERSION_CANCELLED);
    }
    const setup = this._setup || { level: {}, videoInit: null, audioLevel: null, audioInit: null };
    const videoItems = this._videoFragments;
    const audioItems = this._audioFragments;
    this._videoFragments = [];
    this._audioFragments = [];
    try {
      return await this._run({ ...setup, videoItems, audioItems }, "HLS2MP4.finalize");
    } finally {
      this._resetStreaming();
    }
  }

  /**
   * Stops the running conversion; it rejects with Error("Conversion cancelled"). Between setup() and
   * finalize() it also makes the pending pushes and finalize() reject. The instance stays usable.
   */
  cancel() {
    if (this._controller) this._controller.abort();
    if (this._setup) {
      this._videoFragments = [];
      this._audioFragments = [];
      this._setupCancelled = true;
    }
  }

  /** Stops anything running and releases held fragments and listeners. Safe to call more than once. */
  destroy() {
    if (this._controller) this._controller.abort();
    this._resetStreaming();
    this.removeAllListeners();
  }
}

// ---------------------------------------------------------------------------------------------
// SimpleHLS2MP4Converter
// ---------------------------------------------------------------------------------------------

export class SimpleHLS2MP4Converter {
  /** new SimpleHLS2MP4Converter({ onProgress(fraction) }) ; one instance may run many conversions. */
  constructor(options = {}) {
    this.onProgress = typeof options?.onProgress === "function" ? options.onProgress : null;
    this._controller = null;
  }

  /**
   * convertSegments(segments, { videoCodec, audioCodec, duration, initSegmentData, audioInitData })
   * segments: ArrayBuffer / typed array / Blob items, { data } wrappers, or fragment objects.
   * Fragment objects with track 1 form a separate audio rendition (audioInitData is its init segment).
   */
  async convertSegments(segments, options = {}) {
    const list = Array.isArray(segments) ? segments : Array.from(segments || []);
    const controller = new AbortController();
    this._controller = controller;
    try {
      const fragments = list.some(isFragmentObject);
      const hasAudioStream = fragments && list.some((item) => isFragmentObject(item) && trackOf(item) === 1);
      const seconds = Number(options?.duration ?? options?.totalDuration) || 0;
      const main = await streamFromItems("main", hasAudioStream ? list.filter((item) => trackOf(item) === 0) : list, {
        init: options?.initSegmentData || null,
        seconds,
        sortBySequence: fragments,
      });
      const streams = [main];
      if (hasAudioStream) {
        streams.push(await streamFromItems("audio", list.filter((item) => trackOf(item) === 1), { init: options?.audioInitData || null, seconds, sortBySequence: true }));
      }
      return await runConversion({
        streams,
        keep: hasAudioStream ? new Set(["video"]) : keepFromLevel(options),
        signal: controller.signal,
        onProgress: (fraction) => {
          try {
            this.onProgress?.(fraction);
          } catch {}
        },
        label: "SimpleHLS2MP4Converter.convertSegments",
      });
    } finally {
      if (this._controller === controller) this._controller = null;
    }
  }

  /** Stops the running conversion (rejects with Error("Conversion cancelled")); the instance stays usable. */
  cancel() {
    this._controller?.abort();
  }

  /** Stops anything running. Safe to call more than once; the instance stays usable. */
  destroy() {
    this._controller?.abort();
  }
}

// ---------------------------------------------------------------------------------------------
// DASH2MP4
// ---------------------------------------------------------------------------------------------

export class DASH2MP4 extends SerpEvents {
  constructor() {
    super();
    this._controller = null;
  }

  /**
   * convert(videoMime, videoDuration, videoInit, audioMime, audioDuration, audioInit, fragments) -> Blob.
   * fragments: { track: 0 (video) | 1 (audio), getEntry() -> { getData() -> Blob } }.
   * Video and audio may be ISO BMFF or WebM; the output is one MP4.
   */
  async convert(videoMime, videoDuration, videoInit, audioMime, audioDuration, audioInit, fragments) {
    const controller = new AbortController();
    this._controller = controller;
    try {
      const list = Array.isArray(fragments) ? fragments : [];
      const videoItems = list.filter((item) => trackOf(item) === 0);
      const audioItems = list.filter((item) => trackOf(item) === 1);
      const streams = [];
      const keep = new Set();
      if (videoItems.length) {
        streams.push(await streamFromItems("main", videoItems, { init: videoInit, seconds: Number(videoDuration) || 0 }));
        keep.add("video");
        if (!audioItems.length) keep.add("audio");
      }
      if (audioItems.length) {
        const audio = await streamFromItems(videoItems.length ? "audio" : "main", audioItems, { init: audioInit, seconds: Number(audioDuration) || Number(videoDuration) || 0 });
        streams.push(audio);
        if (!videoItems.length) keep.add("audio");
      }
      return await runConversion({
        streams,
        keep,
        signal: controller.signal,
        onProgress: (fraction) => this.emit("progress", fraction),
        label: "DASH2MP4.convert",
      });
    } finally {
      if (this._controller === controller) this._controller = null;
    }
  }

  cancel() {
    this._controller?.abort();
  }

  destroy() {
    this._controller?.abort();
    this.removeAllListeners();
  }
}
