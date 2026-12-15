import { HLS2MP4 } from './modules/hls2mp4/hls2mp4.mjs';
import * as idb from './indexed-db.js';

const LOG_PREFIX = '[M3U8 Downloader][offscreen]';
let currentClientId = null; // used to tag progress messages
let offscreenKeepAlivePort = null;
const segmentPipelines = new Map(); // clientId -> { segments: [], totalDuration, codecs, filename, title }

function coerceSegmentBuffer(raw) {
  try {
    if (!raw) return null;
    // Handle base64-wrapped entries: { b64: string }
    if (raw && typeof raw === 'object' && typeof raw.b64 === 'string') {
      try {
        const bin = atob(raw.b64);
        const len = bin.length;
        const arr = new Uint8Array(len);
        for (let i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
        return arr.buffer;
      } catch (_) { /* fall through to other shapes */ }
    }
    if (raw instanceof ArrayBuffer) return raw;
    if (ArrayBuffer.isView(raw)) {
      const view = raw;
      if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) return view.buffer;
      return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    }
    if (typeof raw === 'object') {
      if (raw.buffer instanceof ArrayBuffer) return raw.buffer;
      if (typeof raw.byteLength === 'number' && typeof raw.slice === 'function') {
        const sliced = raw.slice(0, raw.byteLength);
        if (sliced instanceof ArrayBuffer) return sliced;
      }
      if (raw.type === 'Buffer' && Array.isArray(raw.data)) return Uint8Array.from(raw.data).buffer;
      // DataView-like: has byteLength and getUint8
      if (typeof raw.byteLength === 'number' && typeof raw.getUint8 === 'function') {
        const view = new Uint8Array(raw.byteLength);
        for (let i = 0; i < raw.byteLength; i++) view[i] = raw.getUint8(i);
        return view.buffer;
      }
      // Array-like with numeric indices
      if (typeof raw.length === 'number' && raw.length >= 0 && raw.length <= 10_000_000) {
        const arr = new Uint8Array(raw.length);
        let ok = true;
        for (let i = 0; i < raw.length; i++) {
          const v = raw[i];
          if (typeof v !== 'number') { ok = false; break; }
          arr[i] = v;
        }
        if (ok) return arr.buffer;
      }
      const values = Object.values(raw);
      if (values.length && values.every((v) => typeof v === 'number')) return Uint8Array.from(values).buffer;
    }
    if (Array.isArray(raw)) return Uint8Array.from(raw).buffer;
  } catch (_) { /* ignore */ }
  return null;
}

function openOffscreenKeepAlive() {
  try {
    if (!offscreenKeepAlivePort) {
      offscreenKeepAlivePort = chrome.runtime.connect({ name: 'VDP_HLS_OFFSCREEN_KEEPALIVE' });
    }
  } catch (_) { /* ignore */ }
}

function closeOffscreenKeepAlive() {
  try {
    if (offscreenKeepAlivePort) {
      offscreenKeepAlivePort.disconnect();
      offscreenKeepAlivePort = null;
    }
  } catch (_) { /* ignore */ }
}

function logDebug(message, payload) {
  try {
    console.log(LOG_PREFIX, message, payload ?? '');
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_LOG', message, payload });
  } catch (err) {
    console.warn('OFFSCREEN_LOG failed', err);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureMp4Extension(filename) {
  if (!filename) return 'video.mp4';
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return `${filename}.mp4`;
  return `${filename.slice(0, dot)}.mp4`;
}

function ensureTsExtension(filename) {
  if (!filename) return 'video.ts';
  if (filename.toLowerCase().endsWith('.ts')) return filename;
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return `${filename}.ts`;
  return `${filename.slice(0, dot)}.ts`;
}

function parseAttributeList(line) {
  const attributes = {};
  if (!line) return attributes;
  const attrString = line.includes(':') ? line.slice(line.indexOf(':') + 1) : line;
  const regex = /([A-Z0-9\-]+)=(("[^"]*")|([^,]*))(?:,|$)/gi;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    const raw = match[3] || match[4] || '';
    attributes[key] = raw.replace(/^"|"$/g, '').trim();
  }
  return attributes;
}

function parseCodecs(codecsString) {
  if (!codecsString) return { videoCodec: null, audioCodec: null };
  const codecs = codecsString.split(',').map((item) => item.trim().replace(/^"|"$/g, ''));
  let videoCodec = null;
  let audioCodec = null;
  for (const codec of codecs) {
    if (!codec) continue;
    const lower = codec.toLowerCase();
    if (!videoCodec && (lower.startsWith('avc') || lower.startsWith('hvc') || lower.startsWith('hev') || lower.startsWith('vp') || lower.startsWith('dvh')))
      videoCodec = codec;
    else if (!audioCodec && (lower.startsWith('mp4a') || lower.startsWith('ac-3') || lower.startsWith('ec-3') || lower.startsWith('opus') || lower.startsWith('mp3')))
      audioCodec = codec;
    else if (!audioCodec)
      audioCodec = codec;
  }
  return { videoCodec, audioCodec };
}

const textDecoder = new TextDecoder('utf-8');

function bufferToText(buffer) {
  if (!buffer) return '';
  if (buffer instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(buffer));
  if (ArrayBuffer.isView(buffer)) return textDecoder.decode(buffer);
  return String(buffer);
}

async function bridgeFetch(url, { tabId, pageUrl, referer, headers, frameId } = {}) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  const requestId = `hls-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const payload = {
    type: 'HLS_PAGE_FETCH',
    tabId,
    requestId,
    url,
    options: {
      method: 'GET',
      credentials: 'include',
      mode: 'cors',
      referrer: referer || pageUrl || undefined,
      headers: headers || undefined,
    },
    frameId: (typeof frameId === 'number' && frameId >= 0) ? frameId : undefined,
  };
  return await new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response || response.success === false || response.ok === false) {
          reject(new Error(response && response.error ? response.error : 'Page fetch failed'));
          return;
        }
        resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function selectBestVariant(manifestText, manifestUrl) {
  const lines = manifestText.split(/\r?\n/);
  let bestVariant = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const attrs = parseAttributeList(line);
      let nextLine = '';
      let j = i + 1;
      while (j < lines.length) {
        nextLine = lines[j].trim();
        if (nextLine && !nextLine.startsWith('#')) break;
        j++;
      }
      if (!nextLine || nextLine.startsWith('#')) continue;
      const variantUrl = new URL(nextLine, manifestUrl).toString();
      const bandwidth = parseInt(attrs.bandwidth || attrs['average-bandwidth'] || '0', 10) || 0;
      if (!bestVariant || bandwidth >= bestVariant.bandwidth) {
        bestVariant = {
          url: variantUrl,
          bandwidth,
          codecs: attrs.codecs || null,
        };
      }
    }
  }
  return bestVariant;
}

async function resolveMediaPlaylist(manifestUrl, pageUrl, visited = new Set(), tabId, referer, frameId) {
  logDebug('offscreen: resolve manifest', { manifestUrl });
  if (visited.has(manifestUrl)) throw new Error('Detected circular HLS manifest references');
  visited.add(manifestUrl);
  let text = null;
  if (typeof tabId === 'number' && tabId >= 0) {
    try {
      const bridgeResponse = await bridgeFetch(manifestUrl, { tabId, pageUrl, referer, frameId });
      if (bridgeResponse) {
        if (bridgeResponse.status < 200 || bridgeResponse.status >= 300) {
          throw new Error(`Failed to fetch HLS manifest (${bridgeResponse.status})`);
        }
        text = bufferToText(bridgeResponse.body);
        // Defensive: if the bridge couldn't deliver the binary payload, it may stringify to "[object Object]".
        // Treat non-HLS output as a bridge failure and fall back to direct fetch.
        if (!/#EXTM3U/i.test(text)) {
          throw new Error('Page-context manifest body was not a valid HLS manifest');
        }
        try {
          const wantFull = (globalThis.SiteConfig && !!globalThis.SiteConfig.LOG_FULL_MANIFEST);
          if (wantFull) {
            logDebug('offscreen: manifest fetched (full, page-context)', { length: text.length, text });
          } else {
            logDebug('offscreen: manifest fetched (head, page-context)', { length: text.length, head: text.slice(0, 240) });
          }
        } catch (_) { /* ignore */ }
      }
    } catch (err) {
      logDebug('offscreen: page-context manifest fetch failed, falling back', { error: err?.message || String(err), manifestUrl });
      // Ensure direct-fetch fallback actually runs if bridge parsing failed.
      text = null;
    }
  }
  if (text == null) {
    const response = await fetch(manifestUrl, {
      referrer: referer || pageUrl || undefined,
      referrerPolicy: 'no-referrer-when-downgrade',
      credentials: 'include',
      mode: 'cors',
    });
    if (!response.ok) throw new Error(`Failed to fetch HLS manifest (${response.status})`);
    text = await response.text();
    try {
      const wantFull = (globalThis.SiteConfig && !!globalThis.SiteConfig.LOG_FULL_MANIFEST);
      if (wantFull) {
        logDebug('offscreen: manifest fetched (full, sw-fetch)', { length: text.length, text });
      } else {
        logDebug('offscreen: manifest fetched (head, sw-fetch)', { length: text.length, head: text.slice(0, 240) });
      }
    } catch (_) { /* ignore */ }
  }
  // DRM (SAMPLE-AES, FairPlay/Widevine/PlayReady key formats) stops here; AES-128 is decrypted per segment.
  assertHlsPlaylistNotProtected(text);
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    logDebug('offscreen: master playlist detected');
    const variant = selectBestVariant(text, manifestUrl);
    if (!variant || !variant.url) throw new Error('No playable HLS variants found');
    const resolved = await resolveMediaPlaylist(variant.url, pageUrl, visited, tabId, referer, frameId);
    if (variant.codecs && (!resolved.codecs || (!resolved.codecs.videoCodec && !resolved.codecs.audioCodec))) {
      resolved.codecs = parseCodecs(variant.codecs);
    }
    if (!resolved.variantUrl) resolved.variantUrl = variant.url;
    return resolved;
  }
  return {
    playlistUrl: manifestUrl,
    variantUrl: manifestUrl,
    text,
    codecs: null,
  };
}

// hls:aes128:start
// Standard HLS encryption (RFC 8216 4.3.2.4): METHOD=AES-128 encrypts each whole media segment
// with AES-128-CBC and PKCS#7 padding. The 16-byte key is fetched from the tag's URI (with the
// page's credentials and referer, like the segments); the IV is the tag's IV attribute, or the
// segment's media sequence number as a 128-bit big-endian integer. METHOD=NONE is clear.
// SAMPLE-AES / SAMPLE-AES-CTR, a non-identity KEYFORMAT (FairPlay, Widevine, PlayReady) or an
// skd:// key is DRM: the stream is refused with one "protected stream" error that releases a held
// trial download (telemetry code drm_protected), as Vimeo does for its DRM videos.
const HLS_PROTECTED_ERROR_CODE = 'HLS_PROTECTED';
const HLS_PROTECTED_TRIAL_ERROR_CODE = 'drm_protected';
const HLS_PROTECTED_MESSAGE = "This stream is DRM-protected and can't be downloaded.";

function createHlsProtectedError(detail) {
  const error = new Error(HLS_PROTECTED_MESSAGE);
  error.code = HLS_PROTECTED_ERROR_CODE;
  error.trialErrorCode = HLS_PROTECTED_TRIAL_ERROR_CODE;
  if (detail) error.detail = String(detail).slice(0, 120);
  return error;
}

function isHlsProtectedError(error) {
  return Boolean(error && typeof error === 'object' && error.code === HLS_PROTECTED_ERROR_CODE);
}

// The attribute list of a tag ("#EXT-X-KEY:METHOD=AES-128,URI=\"k\",IV=0x..") as an object with
// upper-case names; quoted values are unquoted.
function parseHlsAttributeList(line) {
  const out = {};
  const body = String(line || '').replace(/^#[A-Z0-9-]+:/i, '');
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    let value = m[2];
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') value = value.slice(1, -1);
    out[m[1].toUpperCase()] = value;
  }
  return out;
}

function hlsHexToBytes(hex) {
  const clean = String(hex || '').replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(clean) || clean.length > 32) return null;
  const padded = clean.padStart(32, '0');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// The default IV: the media sequence number as a 16-byte big-endian integer.
function hlsSequenceIv(sequence) {
  const iv = new Uint8Array(16);
  let n = Math.max(0, Math.floor(Number(sequence) || 0));
  for (let i = 15; i >= 8 && n > 0; i--) {
    iv[i] = n % 256;
    n = Math.floor(n / 256);
  }
  return iv;
}

// The key a #EXT-X-KEY line selects: null for METHOD=NONE, { method, uri, iv } for AES-128.
// Anything else is DRM and throws the protected-stream error.
function hlsKeyFromTag(line, playlistUrl) {
  const attrs = parseHlsAttributeList(line);
  const method = String(attrs.METHOD || '').toUpperCase();
  if (method === 'NONE') return null;
  const keyformat = String(attrs.KEYFORMAT || 'identity').toLowerCase();
  const uri = String(attrs.URI || '');
  if (method !== 'AES-128' || keyformat !== 'identity' || /^skd:/i.test(uri)) {
    throw createHlsProtectedError(`key method ${method || 'unknown'} format ${keyformat}`);
  }
  if (!uri) throw new Error('Encrypted HLS stream has no key address');
  let resolved;
  try {
    resolved = new URL(uri, playlistUrl).toString();
  } catch (_) {
    throw new Error('Encrypted HLS stream has an invalid key address');
  }
  const iv = attrs.IV ? hlsHexToBytes(attrs.IV) : null;
  if (attrs.IV && !iv) throw new Error('Encrypted HLS stream has an invalid IV');
  return { method: 'AES-128', uri: resolved, iv };
}

// Whether a playlist (master or media) declares a DRM key. AES-128 and NONE are not DRM.
function isProtectedHlsPlaylistText(text) {
  if (typeof text !== 'string' || !text) return false;
  const keyLines = text.match(/^#EXT-X-(?:SESSION-)?KEY:.*$/gim) || [];
  return keyLines.some((line) => {
    try {
      hlsKeyFromTag(line, 'https://invalid.invalid/');
      return false;
    } catch (error) {
      return isHlsProtectedError(error);
    }
  });
}

function assertHlsPlaylistNotProtected(text) {
  if (isProtectedHlsPlaylistText(text)) throw createHlsProtectedError('protected key in playlist');
}

// Checks a fetched key body and returns its 16 bytes.
function hlsKeyBytes(body) {
  let bytes = null;
  if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') bytes = new Uint8Array(body);
  else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (!bytes || bytes.byteLength !== 16) {
    throw new Error(`Encrypted HLS key has an unexpected size (${bytes ? bytes.byteLength : 0} bytes)`);
  }
  return bytes.slice(0);
}

// Decrypts one AES-128 segment (AES-128-CBC, PKCS#7 padding) and returns an ArrayBuffer.
async function decryptHlsAes128Segment(buffer, keyBytes, iv) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('This page cannot decrypt the stream (WebCrypto unavailable)');
  const key = await subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  try {
    return await subtle.decrypt({ name: 'AES-CBC', iv }, key, buffer);
  } catch (_) {
    throw new Error('Could not decrypt an HLS segment (wrong key or damaged data)');
  }
}

// Decrypts a segment parsed with its key ({ key: { uri, iv }, sequence }); clear segments pass
// through unchanged. getKeyBytes(uri) resolves to the 16 key bytes.
async function decryptHlsSegmentIfNeeded(buffer, segment, getKeyBytes) {
  const key = segment && segment.key;
  if (!key) return buffer;
  const keyBytes = await getKeyBytes(key.uri);
  return decryptHlsAes128Segment(buffer, keyBytes, key.iv || hlsSequenceIv(segment.sequence));
}

// A per-download key cache: one fetch per key URI; a failed fetch is tried again on next use.
function createHlsKeyCache(fetchKeyBody) {
  const cache = new Map();
  return function getKeyBytes(uri) {
    let pending = cache.get(uri);
    if (!pending) {
      pending = Promise.resolve().then(() => fetchKeyBody(uri)).then(hlsKeyBytes);
      cache.set(uri, pending);
      pending.catch(() => { if (cache.get(uri) === pending) cache.delete(uri); });
    }
    return pending;
  };
}

// #EXT-X-BYTERANGE:<length>[@<offset>] (RFC 8216 4.3.2.2): the segment is that sub-range of its
// URI; without an offset it starts right after the previous sub-range of the same URI. Single-file
// streams (Apple's bipbop examples: 181 segments of one 410 MB main.ts) list every segment this
// way. Each such segment is fetched with a Range header; fetching the whole URI per segment pulled
// the full file once per segment.
function parseHlsByteRange(value, previousEnd) {
  const match = /^\s*(\d+)(?:@(\d+))?\s*$/.exec(String(value || ''));
  if (!match) return null;
  const length = parseInt(match[1], 10);
  const offset = match[2] != null ? parseInt(match[2], 10) : (previousEnd || 0);
  if (!(length > 0) || !(offset >= 0)) return null;
  return { offset, length };
}

// Request headers for a segment: a Range header for a byte-range segment, none otherwise.
function hlsSegmentRequestHeaders(segment) {
  const range = segment && segment.byteRange;
  if (!range) return undefined;
  return { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` };
}

// The segment's bytes from a response body: a 206 is the range itself; a server that ignores
// Range answers 200 with the whole resource, which is cut down to the segment.
function hlsSegmentBodyForRange(buffer, segment, status) {
  const range = segment && segment.byteRange;
  if (!range || !buffer) return buffer;
  const start = status === 206 ? 0 : range.offset;
  if (start === 0 && buffer.byteLength === range.length) return buffer;
  const part = buffer.slice(start, start + range.length);
  if (!part.byteLength) throw new Error('HLS byte-range segment response was empty');
  return part;
}

// The media playlist parser shared by the content and offscreen paths; each segment carries the
// key in force for it (null when clear).
function parseHlsMediaPlaylist(text, playlistUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let currentDuration = null;
  let totalDuration = 0;
  let targetDuration = null;
  let sequenceStart = 0;
  let currentKey = null;
  let pendingByteRange = null;
  const byteRangeEnds = new Map();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const durationString = line.split(':')[1] || '0';
      currentDuration = parseFloat(durationString.split(',')[0]) || 0;
    } else if (line.startsWith('#EXT-X-TARGETDURATION')) {
      targetDuration = parseFloat(line.split(':')[1]) || null;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      sequenceStart = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      currentKey = hlsKeyFromTag(line, playlistUrl);
    } else if (line.startsWith('#')) {
      continue;
    } else {
      const segmentUrl = new URL(line, playlistUrl).toString();
      const duration = currentDuration != null ? currentDuration : (targetDuration || 0);
      const sequence = sequenceStart + segments.length;
      totalDuration += duration;
      const segment = { url: segmentUrl, duration, sequence, key: currentKey };
      if (pendingByteRange != null) {
        const byteRange = parseHlsByteRange(pendingByteRange, byteRangeEnds.get(segmentUrl));
        if (byteRange) {
          segment.byteRange = byteRange;
          byteRangeEnds.set(segmentUrl, byteRange.offset + byteRange.length);
        }
        pendingByteRange = null;
      }
      segments.push(segment);
      currentDuration = null;
    }
  }
  return { segments, totalDuration, targetDuration };
}
// hls:aes128:end

function parseMediaPlaylist(text, playlistUrl) {
  return parseHlsMediaPlaylist(text, playlistUrl);
}

async function fetchSegmentBuffers(segments, options = {}) {
  // Default to a conservative concurrency to avoid server 429 throttling seen on some hosts.
  const initialConcurrency = Math.min(options.concurrency || 4, segments.length || 1);
  const maxRetries = Math.max(1, options.maxRetries || 8);
  const backoffBaseMs = Math.max(100, options.backoffBaseMs || 400);
  const backoffJitterMs = Math.max(0, options.backoffJitterMs || 200);

  let dynamicConcurrency = initialConcurrency;
  let globalBackoffUntil = 0;
  logDebug('offscreen: fetch segments start', { total: segments.length, concurrency: dynamicConcurrency });

  const results = new Array(segments.length);
  let fetched = 0;
  let index = 0;
  let active = 0;
  let lastReportedPercent = -1;

  async function waitForSlot() {
    // Coarse-grained gating to honor dynamicConcurrency
    while (active >= dynamicConcurrency) {
      await sleep(50);
    }
  }

  // segment (optional): a parsed media segment; a byte-range segment is fetched with a Range header.
  async function fetchWithRetry(url, attempt = 1, segment = null) {
    const rangeHeaders = hlsSegmentRequestHeaders(segment);
    try {
      const tabId = (typeof options.tabId === 'number') ? options.tabId : -1;
      if (tabId >= 0) {
        try {
          const bridgeResponse = await bridgeFetch(url, { tabId, pageUrl: options.pageUrl, referer: options.referer, frameId: options.frameId, headers: rangeHeaders });
          if (bridgeResponse) {
            if (bridgeResponse.status >= 200 && bridgeResponse.status < 300) {
              const ab = coerceSegmentBuffer(bridgeResponse.body);
              if (ab) return hlsSegmentBodyForRange(ab, segment, bridgeResponse.status);
              throw new Error('Page-context fetch returned a non-binary body');
            }
            throw new Error(`Failed to fetch HLS segment (${bridgeResponse.status})`);
          }
        } catch (bridgeError) {
          logDebug('offscreen: segment page fetch failed, retry with service worker', { url, error: bridgeError?.message || String(bridgeError) });
        }
      }
      const res = await fetch(url, {
        referrer: options.referer || options.pageUrl || undefined,
        referrerPolicy: 'no-referrer-when-downgrade',
        credentials: 'include',
        mode: 'cors',
        headers: rangeHeaders,
      });
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
          let delay = backoffBaseMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * backoffJitterMs);
          const retryAfter = res.headers?.get?.('Retry-After');
          const ra = retryAfter ? parseInt(retryAfter, 10) : 0;
          if (!Number.isNaN(ra) && ra > 0) delay = Math.max(delay, ra * 1000);
          if (res.status === 429 && dynamicConcurrency > 2) dynamicConcurrency = 2;
          globalBackoffUntil = Date.now() + delay;
          logDebug('offscreen: HLS segment retry', { status: res.status, attempt, delayMs: delay });
          await sleep(delay);
          return fetchWithRetry(url, attempt + 1, segment);
        }
        throw new Error(`Failed to fetch HLS segment (${res.status})`);
      }
      return hlsSegmentBodyForRange(await res.arrayBuffer(), segment, res.status);
    } catch (err) {
      if (attempt < maxRetries) {
        const delay = backoffBaseMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * backoffJitterMs);
        globalBackoffUntil = Date.now() + delay;
        logDebug('offscreen: HLS segment retry (network)', { attempt, delayMs: delay, error: err?.message });
        await sleep(delay);
        return fetchWithRetry(url, attempt + 1, segment);
      }
      throw err;
    }
  }

  // AES-128 keys are fetched like segments (page context first, then with credentials and referer).
  const getKeyBytes = options.getKeyBytes || createHlsKeyCache((uri) => fetchWithRetry(uri, 1));

  async function worker() {
    while (true) {
      const now = Date.now();
      if (globalBackoffUntil > now) await sleep(globalBackoffUntil - now);
      const current = index++;
      if (current >= segments.length) break;
      const segment = segments[current];
      await waitForSlot();
      active++;
      let buffer;
      try {
        buffer = await fetchWithRetry(segment.url, 1, segment);
        buffer = await decryptHlsSegmentIfNeeded(buffer, segment, getKeyBytes);
      } finally {
        active--;
      }
      // Hand the bytes to the browser's blob store (which can page them to disk) instead of keeping every segment
      // of a full film alive as an ArrayBuffer in this document until the transmux ends.
      results[current] = { buffer: toSegmentPart(buffer), sn: segment.sequence, duration: segment.duration };
      buffer = null;
      fetched++;
      // Report every whole percent (every segment when there are fewer than 100).
      const percent = Math.floor((fetched * 100) / segments.length);
      if (percent !== lastReportedPercent || fetched === segments.length) {
        lastReportedPercent = percent;
        logDebug('offscreen: segment progress', { fetched, total: segments.length });
        try { chrome.runtime.sendMessage({ type: 'HLS_PROGRESS', clientId: options.clientId, phase: 'fetch', fetched, total: segments.length }); } catch (_) {}
      }
    }
  }

  // Start with the initial pool size.
  const workers = [];
  for (let i = 0; i < initialConcurrency; i++) workers.push(worker());
  await Promise.all(workers);
  logDebug('offscreen: fetch segments complete', { total: segments.length });
  return results;
}

async function hydrateSegmentsFromIdb(descriptors, storagePrefix, options = {}) {
  if (!Array.isArray(descriptors) || !descriptors.length) {
    throw new Error('No segment descriptors provided');
  }
  const segments = [];
  logDebug('offscreen: hydrate segments from idb', { count: descriptors.length, storagePrefix: storagePrefix || null });
  for (let i = 0; i < descriptors.length; i++) {
    const descriptor = descriptors[i] || {};
    const key = typeof descriptor.storageKey === 'string' && descriptor.storageKey.length
      ? descriptor.storageKey
      : (storagePrefix ? `${storagePrefix}${String(i).padStart(6, '0')}` : null);
    if (!key) {
      throw new Error(`Missing storage key for segment index ${i}`);
    }
    let value;
    try {
      value = await idb.get(key);
    } catch (err) {
      throw new Error(`IndexedDB read failed for key ${key}: ${err?.message || String(err)}`);
    }
    let buffer = null;
    if (value instanceof ArrayBuffer) {
      buffer = value;
    } else if (value instanceof Blob) {
      buffer = await value.arrayBuffer();
    } else if (value && typeof value === 'object') {
      if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) {
        const view = value;
        buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
      } else if (value.buffer instanceof ArrayBuffer) {
        buffer = value.buffer;
      }
    }
    if (!(buffer instanceof ArrayBuffer)) {
      throw new Error(`Segment missing or invalid for key ${key}`);
    }
    const duration = typeof descriptor.duration === 'number' ? descriptor.duration : 0;
    const sequence = typeof descriptor.sequence === 'number' ? descriptor.sequence : i;
    segments.push({
      buffer,
      duration,
      sequence,
      sn: sequence
    });
    if (options.clientId && ((i + 1) % 25 === 0 || i + 1 === descriptors.length)) {
      try {
        chrome.runtime.sendMessage({
          type: 'HLS_PROGRESS',
          clientId: options.clientId,
          phase: 'hydrate',
          fetched: i + 1,
          total: descriptors.length
        });
      } catch (_) { /* ignore */ }
    }
  }
  return segments;
}

// A fetched segment is kept as a Blob part; the converter reads one segment at a time back into memory.
function toSegmentPart(buffer) {
  const isArrayBuffer = Object.prototype.toString.call(buffer) === '[object ArrayBuffer]'; // cross-realm safe
  return (typeof Blob === 'function' && isArrayBuffer) ? new Blob([buffer]) : buffer;
}

function createFragmentsFromBuffers(buffers) {
  return buffers.map((entry) => {
    const source = entry.buffer;
    return {
      track: 0,
      fragment: { sn: entry.sn, cc: 0 },
      async getEntry() {
        return {
          async getDataFromBlob() {
            return (typeof Blob === 'function' && source instanceof Blob) ? source.arrayBuffer() : source;
          },
        };
      },
    };
  });
}

async function convertSegmentsToBlob(buffers, totalDuration, codecInfo = {}) {
  const converter = new HLS2MP4();
  converter.on('progress', (progress) => {
    logDebug('offscreen: transmux progress', { progress });
    try { chrome.runtime.sendMessage({ type: 'HLS_PROGRESS', clientId: currentClientId, phase: 'transmux', progress }); } catch (_) {}
  });
  const level = {
    videoCodec: codecInfo.videoCodec || 'avc1.42E01E',
    audioCodec: codecInfo.audioCodec || 'mp4a.40.2',
    details: {
      totalduration: totalDuration || buffers.reduce((sum, entry) => sum + (entry.duration || 0), 0) || buffers.length,
    },
  };
  const fragments = createFragmentsFromBuffers(buffers);
  return converter.convert(level, null, null, null, fragments);
}

// Offscreen documents expose only chrome.runtime, so the save is owned by the background: it submits exactly one
// native download for this authorized execution (clientId) and asks this document to release the blob only after
// Chrome reports a native terminal state. There is no anchor fallback and no success without a native download id.
const retainedSaveUrls = new Map(); // blob URL -> clientId (kept alive until OFFSCREEN_HLS_RELEASE_BLOB)

async function triggerDownload(blob, filename, clientId = currentClientId) {
  if (chrome && chrome.downloads && typeof chrome.downloads.download === 'function') {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const downloadId = await chrome.downloads.download({ url: objectUrl, filename, saveAs: true });
      logDebug('offscreen: download triggered (downloads API saveAs)', { filename, downloadId });
      setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }, 120000);
      return downloadId;
    } catch (error) {
      try { URL.revokeObjectURL(objectUrl); } catch (_) {}
      throw error;
    }
  }

  if (typeof clientId !== 'string' || !clientId) throw new Error('Save was not accepted');
  const objectUrl = URL.createObjectURL(blob);
  const response = await new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_HLS_SAVE', clientId, blobUrl: objectUrl, filename }, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(resp);
      });
    } catch (err) {
      resolve({ success: false, error: err?.message || String(err) });
    }
  });
  if (response && response.success === true && typeof response.downloadId === 'number') {
    retainedSaveUrls.set(objectUrl, clientId);
    logDebug('offscreen: background-owned save submitted', { filename, downloadId: response.downloadId });
    return response.downloadId;
  }
  // Only a definitive refusal proves nothing was submitted. Any other outcome (ambiguous/lost acknowledgement, or a
  // native save cancelled in flight) keeps the blob alive until the background releases it.
  if (response && response.rejected === true) {
    try { URL.revokeObjectURL(objectUrl); } catch (_) {}
  } else {
    retainedSaveUrls.set(objectUrl, clientId);
  }
  logDebug('offscreen: background-owned save not accepted', response);
  throw new Error((response && response.error) || 'Save was not accepted');
}

async function processHlsRequest({ url, filename, title, pageUrl, clientId, tabId, referer, frameId }) {
  logDebug('offscreen: process start', { url, filename });
  currentClientId = clientId || currentClientId;
  const manifest = await resolveMediaPlaylist(url, pageUrl, new Set(), tabId, referer, frameId);
  logDebug('offscreen: manifest resolved', { playlistUrl: manifest.playlistUrl, variantUrl: manifest.variantUrl, codecs: manifest.codecs });
  try {
    const seeds = [];
    if (manifest.playlistUrl) seeds.push(manifest.playlistUrl);
    if (manifest.variantUrl && manifest.variantUrl !== manifest.playlistUrl) seeds.push(manifest.variantUrl);
    if (seeds.length) {
      chrome.runtime.sendMessage({ type: 'HLS_REGISTER_CONTEXT', urls: seeds, pageUrl, tabId });
    }
  } catch (_) { /* ignore diagnostics send failures */ }
  const playlist = parseMediaPlaylist(manifest.text, manifest.playlistUrl);
  if (!playlist.segments.length) throw new Error('No segments found in HLS manifest');
  try {
    const segmentOrigins = new Set();
    for (let i = 0; i < playlist.segments.length && i < 12; i++) {
      const segUrl = playlist.segments[i]?.url;
      if (!segUrl) continue;
      try {
        const segOrigin = new URL(segUrl).origin;
        if (segOrigin) segmentOrigins.add(segOrigin);
      } catch (_) { /* ignore */ }
    }
    if (segmentOrigins.size) {
      chrome.runtime.sendMessage({ type: 'HLS_REGISTER_CONTEXT', origins: Array.from(segmentOrigins), pageUrl, tabId });
    }
  } catch (_) { /* ignore */ }
  logDebug('offscreen: playlist parsed', { segments: playlist.segments.length, totalDuration: playlist.totalDuration });

  const buffers = await fetchSegmentBuffers(playlist.segments, { pageUrl, clientId: currentClientId, tabId, referer, frameId });
  logDebug('offscreen: segments fetched', { segments: buffers.length });

  let blob;
  let targetFilename = ensureMp4Extension(filename || title || 'video.mp4');
  try {
    blob = await convertSegmentsToBlob(buffers, playlist.totalDuration, manifest.codecs || {});
    logDebug('offscreen: transmux succeeded', { size: blob.size });
  } catch (err) {
    logDebug('offscreen: transmux failed, fallback to TS', { error: err?.message });
    blob = new Blob(buffers.map((entry) => entry.buffer), { type: 'video/mp2t' });
    targetFilename = ensureTsExtension(targetFilename);
  }

  const downloadId = await triggerDownload(blob, targetFilename, clientId || null);
  try { chrome.runtime.sendMessage({ type: 'HLS_DONE', clientId, filename: targetFilename, downloadId }); } catch (_) {}
  return downloadId;
}

function decodeRelayedBlobBytes(message) {
  const expected = Number(message?.byteLength);
  if (typeof message?.dataBase64 !== 'string' || !message.dataBase64 || !Number.isInteger(expected) || expected <= 0) {
    throw new Error('Save request carried no file data');
  }
  const binary = atob(message.dataBase64);
  if (binary.length !== expected) {
    throw new Error(`Save request data was incomplete (${binary.length} of ${expected} bytes)`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return;
  if (message.type === 'OFFSCREEN_PROCESS_HLS') {
    openOffscreenKeepAlive();
    processHlsRequest(message)
      .then((downloadId) => sendResponse({ success: true, downloadId }))
      .catch((error) => {
        logDebug('offscreen: processing failed', { error: error?.message || String(error) });
        const errorCode = isHlsProtectedError(error) ? HLS_PROTECTED_TRIAL_ERROR_CODE : undefined;
        try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: message.clientId, error: error?.message || 'Stream processing failed', errorCode }); } catch (_) {}
        sendResponse({ success: false, error: error?.message || 'Stream processing failed', errorCode });
      })
      .finally(() => { closeOffscreenKeepAlive(); });
    return true;
  }
  if (message.type === 'OFFSCREEN_SEGMENT_PIPELINE_INIT') {
    // Only process relayed messages (background guarantees offscreen is ready)
    if (!message.relayed) return false;
    try {
      openOffscreenKeepAlive();
      const clientId = message.clientId;
      if (!clientId) { sendResponse({ success: false, error: 'Missing clientId' }); return false; }
      currentClientId = clientId;
      const entry = {
        segments: [],
        totalDuration: typeof message.totalDuration === 'number' ? message.totalDuration : 0,
        codecs: message.codecs || {},
        filename: message.filename || 'video.mp4',
        title: message.title || null
      };
      segmentPipelines.set(clientId, entry);
      logDebug('offscreen: pipeline init', { clientId, totalDuration: entry.totalDuration });
      sendResponse({ success: true });
    } catch (error) {
      sendResponse({ success: false, error: error?.message || String(error) });
    } finally {
      closeOffscreenKeepAlive();
    }
    return true;
  }
  if (message.type === 'OFFSCREEN_SEGMENT_PIPELINE_APPEND') {
    // Only process relayed messages (background guarantees offscreen is ready)
    if (!message.relayed) return false;
    (async () => {
      try {
        openOffscreenKeepAlive();
        const clientId = message.clientId;
        if (!clientId || !segmentPipelines.has(clientId)) throw new Error('Unknown or missing clientId');
        const entry = segmentPipelines.get(clientId);
        const incoming = Array.isArray(message.segments) ? message.segments : [];
        if (!incoming.length) throw new Error('No segments in batch');
        let appended = 0;
        for (let i = 0; i < incoming.length; i++) {
          const it = incoming[i];
          // Accept base64-wrapped, raw ArrayBuffer, typed view, or legacy wrappers
          const raw = (it && typeof it === 'object' && typeof it.b64 === 'string')
            ? it
            : ((it instanceof ArrayBuffer || ArrayBuffer.isView(it)) ? it : (it && (it.data ?? it.buffer ?? it)));
          const buffer = coerceSegmentBuffer(raw);
          if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
            try {
              const diag = {
                index: i,
                kind: raw?.constructor?.name || typeof raw,
                byteLength: (raw && typeof raw.byteLength === 'number') ? raw.byteLength : null,
                hasBufferProp: !!(raw && raw.buffer),
                isView: (raw && ArrayBuffer.isView(raw)) || false,
                keys: (raw && typeof raw === 'object') ? Object.keys(raw).slice(0, 12) : []
              };
              // If it's array-like, grab the first few numeric entries
              if (raw && typeof raw === 'object' && typeof raw.length === 'number' && raw.length > 0) {
                const len = Math.min(8, raw.length);
                const preview = [];
                for (let k = 0; k < len; k++) preview.push(typeof raw[k] === 'number' ? raw[k] : null);
                diag.preview = preview;
              }
              logDebug('offscreen: append invalid buffer diag', diag);
            } catch (_) { /* ignore */ }
            throw new Error(`Invalid segment buffer in batch at ${i}`);
          }
          entry.segments.push({
            buffer,
            duration: 0,
            sequence: entry.segments.length
          });
          appended++;
        }
        try { chrome.runtime.sendMessage({ type: 'HLS_PROGRESS', clientId, phase: 'hydrate', fetched: entry.segments.length, total: message.totalExpected || undefined }); } catch (_) {}
        sendResponse({ success: true, appended });
      } catch (error) {
        logDebug('offscreen: pipeline append failed', { error: error?.message || String(error) });
        sendResponse({ success: false, error: error?.message || 'Append failed' });
      } finally {
        closeOffscreenKeepAlive();
      }
    })();
    return true;
  }
  if (message.type === 'OFFSCREEN_SEGMENT_PIPELINE_FINALIZE') {
    // Only process relayed messages (background guarantees offscreen is ready)
    if (!message.relayed) return false;
    (async () => {
      try {
        openOffscreenKeepAlive();
        const clientId = message.clientId;
        if (!clientId || !segmentPipelines.has(clientId)) throw new Error('Unknown or missing clientId');
        currentClientId = clientId;
        const entry = segmentPipelines.get(clientId);
  // Sort by sequence to be safe
        entry.segments.sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
  if (!entry.segments.length) throw new Error('No segments appended');
        const totalDuration = entry.totalDuration || entry.segments.reduce((s, e) => s + (e.duration || 0), 0);
        const codecInfo = entry.codecs || {};
        let targetFilename = ensureMp4Extension(entry.filename || (entry.title ? `${entry.title}.mp4` : 'video.mp4'));
        logDebug('offscreen: pipeline finalize begin', { clientId, segments: entry.segments.length, totalDuration });
        let blob;
        try {
          blob = await convertSegmentsToBlob(entry.segments, totalDuration, codecInfo);
          logDebug('offscreen: pipeline transmux succeeded', { size: blob.size || 0 });
        } catch (err) {
          logDebug('offscreen: pipeline transmux failed, fallback to TS', { error: err?.message });
          blob = new Blob(entry.segments.map((s) => s.buffer), { type: 'video/mp2t' });
          targetFilename = ensureTsExtension(targetFilename);
        }
  const downloadId = await triggerDownload(blob, targetFilename, clientId);
  try { chrome.runtime.sendMessage({ type: 'HLS_DONE', clientId, filename: targetFilename, downloadId }); } catch (_) {}
  // Success: cleanup the pipeline for this client to free memory
  if (clientId) segmentPipelines.delete(clientId);
  sendResponse({ success: true, downloadId, filename: targetFilename });
      } catch (error) {
        const errMsg = error?.message || String(error);
        logDebug('offscreen: pipeline finalize failed', { error: errMsg });
        // Suppress UI error for benign condition: pipeline gone after successful finalize
        if (!/Unknown or missing clientId/i.test(errMsg)) {
          try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: message.clientId, error: errMsg || 'Finalize failed' }); } catch (_) {}
        }
        sendResponse({ success: false, error: errMsg || 'Finalize failed' });
      } finally {
        closeOffscreenKeepAlive();
      }
    })();
    return true;
  }
  if (message.type === 'OFFSCREEN_PROCESS_SEGMENT_DATA') {
    (async () => {
      try {
        openOffscreenKeepAlive();
        currentClientId = message.clientId || currentClientId;
        
        const segments = Array.isArray(message.segments) ? message.segments.map((entry, index) => {
          const raw = entry && entry.buffer;
          let buffer = null;
          if (raw instanceof ArrayBuffer) buffer = raw;
          else if (raw && typeof raw.byteLength === 'number' && raw.buffer instanceof ArrayBuffer) buffer = raw.buffer;
          if (!buffer) {
            throw new Error(`Invalid segment buffer at index ${index}`);
          }
          return {
            buffer,
            duration: entry && typeof entry.duration === 'number' ? entry.duration : 0,
            sequence: entry && typeof entry.sequence === 'number' ? entry.sequence : index,
          };
        }) : [];
        
        if (!segments.length) throw new Error('No segment data provided');
        
        const totalDuration = message.totalDuration || segments.reduce((sum, entry) => sum + (entry.duration || 0), 0);
        const codecInfo = message.codecs || {};
        const baseFilename = ensureMp4Extension(message.filename || (message.title ? `${message.title}.mp4` : 'video.mp4'));
        logDebug('offscreen: process pre-fetched segments start', { segments: segments.length, totalDuration });
        
        let blob;
        let targetFilename = baseFilename;
        try {
          blob = await convertSegmentsToBlob(segments, totalDuration, codecInfo);
          logDebug('offscreen: transmux succeeded (content pipeline)', { size: blob.size || 0 });
        } catch (err) {
          logDebug('offscreen: transmux failed, fallback to TS (content pipeline)', { error: err?.message });
          blob = new Blob(segments.map((entry) => entry.buffer), { type: 'video/mp2t' });
          targetFilename = ensureTsExtension(targetFilename);
        }
        
        const downloadId = await triggerDownload(blob, targetFilename, message.clientId || null);
        try { chrome.runtime.sendMessage({ type: 'HLS_DONE', clientId: message.clientId, filename: targetFilename, downloadId }); } catch (_) {}
        sendResponse({ success: true, downloadId });
      } catch (error) {
        logDebug('offscreen: process segment data failed', { error: error?.message || String(error) });
        try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: message.clientId, error: error?.message || 'Segment processing failed' }); } catch (_) {}
        sendResponse({ success: false, error: error?.message || 'Segment processing failed' });
      } finally {
        closeOffscreenKeepAlive();
      }
    })();
    return true;
  }
  if (message.type === 'OFFSCREEN_TRANSMUX_AND_DOWNLOAD') {
    (async () => {
      try {
        openOffscreenKeepAlive();
        currentClientId = message.clientId || currentClientId;
        const descriptors = Array.isArray(message.segmentMetadata) ? message.segmentMetadata.filter(Boolean) : [];
        if (!descriptors.length) throw new Error('No segment descriptors provided');
        
        logDebug('offscreen: transmux request received', { segments: descriptors.length, storagePrefix: message.storagePrefix });
        
        // Hydrate segments from IndexedDB
        const segments = [];
        for (let i = 0; i < descriptors.length; i++) {
          const entry = descriptors[i];
          if (!entry || !entry.storageKey) {
            throw new Error(`Missing storageKey for segment ${i}`);
          }
          
          let raw = null;
          try {
            raw = await idb.get(entry.storageKey);
          } catch (err) {
            throw new Error(`Failed to read segment ${i} from IndexedDB: ${err?.message || String(err)}`);
          }
          
          if (!raw) {
            throw new Error(`Segment ${i} not found in IndexedDB (key=${entry.storageKey})`);
          }
          
          let buffer = null;
          if (raw instanceof ArrayBuffer) {
            buffer = raw;
          } else if (raw instanceof Blob) {
            buffer = await raw.arrayBuffer();
          } else if (ArrayBuffer.isView(raw) && raw.buffer instanceof ArrayBuffer) {
            const view = raw;
            buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
          } else if (raw && typeof raw === 'object' && raw.buffer instanceof ArrayBuffer) {
            buffer = raw.buffer;
          }
          
          if (!(buffer instanceof ArrayBuffer)) {
            throw new Error(`Segment ${i} has invalid data type`);
          }
          
          segments.push({
            buffer,
            duration: typeof entry.duration === 'number' ? entry.duration : 0,
            sequence: typeof entry.sequence === 'number' ? entry.sequence : i
          });
          
          // Progress update every 25 segments
          if (currentClientId && ((i + 1) % 25 === 0 || i + 1 === descriptors.length)) {
            try {
              chrome.runtime.sendMessage({
                type: 'HLS_CONTENT_PROGRESS',
                clientId: currentClientId,
                phase: 'hydrate_offscreen',
                fetched: i + 1,
                total: descriptors.length
              });
            } catch (_) { /* ignore */ }
          }
        }
        
        const totalDuration = message.totalDuration || segments.reduce((sum, entry) => sum + (entry.duration || 0), 0);
        const codecInfo = message.codecInfo || {};
        const baseFilename = ensureMp4Extension(message.filename || 'video.mp4');
        logDebug('offscreen: hydration complete, starting transmux', { segments: segments.length, totalDuration });

        let blob;
        let targetFilename = baseFilename;
        try {
          blob = await convertSegmentsToBlob(segments, totalDuration, codecInfo);
          logDebug('offscreen: transmux succeeded', { size: blob.size || 0 });
        } catch (err) {
          logDebug('offscreen: transmux failed, fallback to TS', { error: err?.message });
          blob = new Blob(segments.map((entry) => entry.buffer), { type: 'video/mp2t' });
          targetFilename = ensureTsExtension(targetFilename);
        }

        const downloadId = await triggerDownload(blob, targetFilename, message.clientId || null);
        logDebug('offscreen: download triggered', { downloadId, filename: targetFilename });
        
        // Cleanup IndexedDB after successful download
        if (message.storagePrefix) {
          try {
            await idb.removeByPrefix(message.storagePrefix);
            logDebug('offscreen: cleaned up IndexedDB segments', { prefix: message.storagePrefix });
          } catch (err) {
            logDebug('offscreen: IndexedDB cleanup failed', { error: err?.message });
          }
        }
        
        sendResponse({ success: true, downloadId, filename: targetFilename });
      } catch (error) {
        logDebug('offscreen: transmux request failed', { error: error?.message || String(error) });
        try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: message.clientId, error: error?.message || 'Transmux failed' }); } catch (_) {}
        sendResponse({ success: false, error: error?.message || 'Transmux failed' });
      } finally {
        closeOffscreenKeepAlive();
      }
    })();
    return true;
  }
  if (message.type === 'OFFSCREEN_PROCESS_SEGMENTS_IDB') {
    (async () => {
      try {
        openOffscreenKeepAlive();
        currentClientId = message.clientId || currentClientId;
        const descriptors = Array.isArray(message.segments) ? message.segments.filter(Boolean) : [];
        if (!descriptors.length) throw new Error('No segment descriptors provided');
        const segments = await hydrateSegmentsFromIdb(descriptors, message.storagePrefix || null, { clientId: currentClientId });
        const totalDuration = message.totalDuration || segments.reduce((sum, entry) => sum + (entry.duration || 0), 0);
        const codecInfo = message.codecs || {};
        const baseFilename = ensureMp4Extension(message.filename || (message.title ? `${message.title}.mp4` : 'video.mp4'));
        logDebug('offscreen: process idb segments start', { segments: segments.length, totalDuration, storagePrefix: message.storagePrefix || null });

        let blob;
        let targetFilename = baseFilename;
        try {
          blob = await convertSegmentsToBlob(segments, totalDuration, codecInfo);
          logDebug('offscreen: transmux succeeded (idb pipeline)', { size: blob.size || 0 });
        } catch (err) {
          logDebug('offscreen: transmux failed, fallback to TS (idb pipeline)', { error: err?.message });
          blob = new Blob(segments.map((entry) => entry.buffer), { type: 'video/mp2t' });
          targetFilename = ensureTsExtension(targetFilename);
        }

        const downloadId = await triggerDownload(blob, targetFilename, message.clientId || null);
        try { chrome.runtime.sendMessage({ type: 'HLS_DONE', clientId: message.clientId, filename: targetFilename, downloadId }); } catch (_) {}
        sendResponse({ success: true, downloadId });
      } catch (error) {
        logDebug('offscreen: process idb segments failed', { error: error?.message || String(error) });
        try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: message.clientId, error: error?.message || 'Segment processing failed' }); } catch (_) {}
        sendResponse({ success: false, error: error?.message || 'Segment processing failed' });
      } finally {
        closeOffscreenKeepAlive();
      }
    })();
    return true;
  }
  if (message.type === 'OFFSCREEN_HLS_RELEASE_BLOB') {
    // Background-only: release a retained save blob after Chrome's native terminal state for that execution.
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
    const blobUrl = typeof message.blobUrl === 'string' ? message.blobUrl : '';
    if (blobUrl && retainedSaveUrls.get(blobUrl) === message.clientId) {
      retainedSaveUrls.delete(blobUrl);
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
    }
    return false;
  }
  if (message.type === 'OFFSCREEN_DOWNLOAD_BLOB') {
    // Background-only. Messages are JSON-serialised, so the bytes arrive as base64 with their length (background.js
    // triggerBlobDownload); a raw ArrayBuffer would arrive as {} and become a 15-byte '[object Object]' file.
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
    try {
      const { mimeType, filename } = message;
      const bytes = decodeRelayedBlobBytes(message);
      const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
      triggerDownload(blob, filename || 'video.mp4', message.clientId || null)
        .then((downloadId) => sendResponse({ success: true, downloadId }))
        .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
    } catch (error) {
      sendResponse({ success: false, error: error?.message || String(error) });
    }
    return true;
  }
});

logDebug('offscreen: ready');
