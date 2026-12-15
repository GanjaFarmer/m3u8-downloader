var CLink64GmbH = (function () {
	const LOG_PREFIX = '[M3U8 Downloader][content]';
	const BRIDGE_MAGIC = '__VDP_HLS_BRIDGE__';
	const pageFetchRequests = new Map();
	let pageBridgeInjected = false;
	const HLS_FETCH_CONCURRENCY = 2;
	let frameContextRegistered = false;
	const SEGMENT_PREFIX = 'm3u8_segment_';
	const UI_STRINGS = {
		rights: 'I confirm that I am the rights owner of this video or that I have been authorized to download this video.',
		close: 'Close',
		downloadInstructionsTitle: 'How to download the video:',
		downloadInstructionsStep1: "Right click 'Download link' and select 'Save link as'.",
		downloadInstructionsStep2: "Or left click 'Download link', then right click the playing video and select 'Save video as'.",
		downloadLink: 'Download Link'
	};
	let idbModulePromise = null;
	let downloadManagerCompatPromise = null;

	function isTopFrame() {
		try { return window.top === window; } catch (_) { return false; }
	}

	async function waitForBody(maxMs = 10000) {
		const start = Date.now();
		while (Date.now() - start < maxMs) {
			try { if (document && document.body) return true; } catch (_) {}
			await new Promise(r => setTimeout(r, 50));
		}
		return false;
	}

	async function ensureDownloadManagerCompat() {
		if (downloadManagerCompatPromise) return downloadManagerCompatPromise;
		downloadManagerCompatPromise = (async () => {
			// Only show the in-page download manager in the top frame.
			if (!isTopFrame()) return null;

			await waitForBody(10000);

			const moduleUrl = chrome.runtime.getURL('download-manager/integration-helper.js');
			const mod = await import(moduleUrl);
			const manager = mod.createModularDownloadManager();
			return mod.createCompatibilityLayer(manager);
		})().catch((err) => {
			logDebug('download manager init failed', { error: err?.message || String(err) });
			return null;
		});
		return downloadManagerCompatPromise;
	}

	async function ensureIdbModule() {
		if (!idbModulePromise) {
			try {
				idbModulePromise = import(chrome.runtime.getURL('indexed-db.js'));
			} catch (err) {
				logDebug('ensureIdbModule: import failed', { error: err?.message || String(err) });
				throw err;
			}
		}
		return idbModulePromise;
	}

	async function hasSegment(key) {
		const idb = await ensureIdbModule();
		return await idb.has(key);
	}

	async function removeSegments(keys) {
		if (!Array.isArray(keys) || !keys.length)
			return;
		try {
			const idb = await ensureIdbModule();
			await idb.removeMany(keys);
		} catch (err) {
			logDebug('removeSegments failed', { error: err?.message || String(err) });
		}
	}

	async function removeSegmentsByPrefix(prefix) {
		if (!prefix)
			return;
		try {
			const idb = await ensureIdbModule();
			await idb.removeByPrefix(prefix);
		} catch (err) {
			logDebug('removeSegmentsByPrefix failed', { error: err?.message || String(err) });
		}
	}

	function ensureMp4Extension(filename) {
		if (!filename)
			return 'video.mp4';
		const dot = filename.lastIndexOf('.');
		if (dot === -1)
			return `${filename}.mp4`;
		return `${filename.slice(0, dot)}.mp4`;
	}

	function registerFrameContext() {
		if (frameContextRegistered)
			return;
		frameContextRegistered = true;
		try {
			const pageUrl = (typeof location !== 'undefined' && location.href) ? location.href : null;
			if (!pageUrl)
				return;
			const payload = { type: 'HLS_FRAME_READY', pageUrl };
			try {
				const origin = location.origin;
				if (origin && origin !== 'null') {
					payload.origins = [origin];
				}
			} catch (_) { /* ignore */ }
			chrome.runtime.sendMessage(payload, () => {
				if (chrome.runtime.lastError) {
					/* handled */
				}
			});
		} catch (_) {
			/* ignore */
		}
	}

	registerFrameContext();

	function parseAttributeList(line) {
		const attributes = {};
		if (!line)
			return attributes;
		const attrString = line.includes(':') ? line.slice(line.indexOf(':') + 1) : line;
		const regex = /([A-Z0-9\-]+)=("[^"]*"|[^,]*)/gi;
		let match;
		while ((match = regex.exec(attrString)) !== null) {
			const key = match[1].toLowerCase();
			const raw = match[2] || '';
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
					bestVariant = { url: variantUrl, bandwidth, codecs: attrs.codecs || null };
				}
			}
		}
		return bestVariant;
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

	async function bridgeFetch(url, options = {}) {
		return await new Promise((resolve, reject) => {
			try {
				ensurePageBridgeInjected();
				const requestId = `bridge-${Date.now()}-${Math.random().toString(16).slice(2)}`;
				const timeout = setTimeout(() => {
					pageFetchRequests.delete(requestId);
					reject(new Error('Bridge fetch timeout'));
				}, 60000);
				pageFetchRequests.set(requestId, {
					resolve: (payload) => {
						try { clearTimeout(timeout); } catch (_) {}
						if (!payload || !payload.ok) {
							reject(new Error(payload && payload.error ? payload.error : 'Bridge fetch failed'));
							return;
						}
						const status = payload.status || 200;
						const buf = payload.body ? payload.body.slice(0) : new ArrayBuffer(0);
						resolve({
							ok: true,
							status,
							statusText: payload.statusText || 'OK',
							headers: payload.headers || {},
							arrayBuffer: async () => buf,
							text: async () => new TextDecoder().decode(new Uint8Array(buf))
						});
					}
				});
				window.postMessage({ type: `${BRIDGE_MAGIC}:fetch`, requestId, url, options }, '*');
			} catch (err) {
				reject(err);
			}
		});
	}

	async function fetchWithCredentials(url, init = {}, refOverride) {
		const options = {
			credentials: 'include',
			mode: 'cors',
			referrer: refOverride || location.href,
			referrerPolicy: 'strict-origin-when-cross-origin',
			cache: 'no-store',
			...init
		};
		// Add a hard timeout for the in-context fetch to avoid hanging
		const controller = new AbortController();
		const timeoutMs = 15000;
		let timer = null;
		try {
			options.signal = controller.signal;
			timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs);
			const response = await fetch(url, options);
			if (!response.ok) {
				// Try bridging via page context on non-OK
				return await bridgeFetch(url, { method: options.method || 'GET', headers: options.headers || {}, referrer: options.referrer });
			}
			return response;
		} catch (err) {
			// Try bridging via page context on error/abort
			return await bridgeFetch(url, { method: options.method || 'GET', headers: options.headers || {}, referrer: options.referrer });
		} finally {
			if (timer) { try { clearTimeout(timer); } catch (_) {} }
		}
	}

	// segment (optional): a parsed media segment; a byte-range segment is fetched with a Range header.
	async function fetchSegmentWithRetry(url, referer, tries = 6, segment = null) {
		const rangeHeaders = hlsSegmentRequestHeaders(segment);
		let lastErr = null;
		for (let attempt = 0; attempt < tries; attempt++) {
			try {
				const resp = await fetchWithCredentials(url, rangeHeaders ? { headers: rangeHeaders } : {}, referer);
				return resp;
			} catch (err) {
				lastErr = err;
				if (attempt < tries - 1) {
					// Backoff: 300ms, 600ms, 1200ms
					await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt)));
					continue;
				}
				throw lastErr;
			}
		}
	}

	async function resolveHlsPlaylist(manifestUrl, visited = new Set(), referer) {
		if (visited.has(manifestUrl))
			throw new Error('Circular HLS manifest references');
		visited.add(manifestUrl);
		const response = await fetchWithCredentials(manifestUrl, {}, referer);
		const text = await response.text();
		// DRM stops here; AES-128 segments are decrypted as they are fetched.
		assertHlsPlaylistNotProtected(text);
		if (/#EXT-X-STREAM-INF/i.test(text)) {
			const variant = selectBestVariant(text, manifestUrl);
			if (!variant || !variant.url)
				throw new Error('No playable HLS variants found');
			const resolved = await resolveHlsPlaylist(variant.url, visited, referer);
			if (variant.codecs && (!resolved.codecs || (!resolved.codecs.videoCodec && !resolved.codecs.audioCodec))) {
				resolved.codecs = parseCodecs(variant.codecs);
			}
			if (!resolved.variantUrl)
				resolved.variantUrl = variant.url;
			return resolved;
		}
		return {
			playlistUrl: manifestUrl,
			variantUrl: manifestUrl,
			text,
			codecs: null,
		};
	}

	async function fetchAllSegments(segments, clientId, referer, frameId, storagePrefix, storedKeysCollector) {
		if (!Array.isArray(segments) || !segments.length)
			return [];
		const metadata = new Array(segments.length);
		let completed = 0;
		const queue = segments.map((_, index) => index).reverse();
		const limit = Math.min(HLS_FETCH_CONCURRENCY, segments.length);
		const progressTotal = segments.length;
		const keyCollector = Array.isArray(storedKeysCollector) ? storedKeysCollector : null;
		const idb = await ensureIdbModule();
		// AES-128 keys are fetched with the page's credentials and referer, like the segments.
		const getKeyBytes = createHlsKeyCache(async (uri) => {
			const keyResponse = await fetchSegmentWithRetry(uri, referer, 3);
			if (keyResponse && keyResponse.ok === false)
				throw new Error(`Failed to fetch HLS key (${keyResponse.status})`);
			return await keyResponse.arrayBuffer();
		});
		async function worker() {
			while (queue.length) {
				const index = queue.pop();
				const segment = segments[index];
				const storageKey = `${storagePrefix}${String(index).padStart(6, '0')}`;
				const duration = typeof segment.duration === 'number' ? segment.duration : 0;
				const sequence = typeof segment.sequence === 'number' ? segment.sequence : index;
				const response = await fetchSegmentWithRetry(segment.url, referer, 3, segment);
				const body = hlsSegmentBodyForRange(await response.arrayBuffer(), segment, response.status);
				const buffer = await decryptHlsSegmentIfNeeded(body, segment, getKeyBytes);
				await idb.set(storageKey, buffer);
				if (index === 0 || index === segments.length - 1) {
					logDebug(`Stored segment ${index}`, { storageKey, byteLength: buffer.byteLength, clientId });
				}
				if (keyCollector)
					keyCollector.push(storageKey);
				metadata[index] = {
					storageKey,
					duration,
					sequence,
					byteLength: buffer.byteLength
				};
				completed++;
				if (clientId && (completed === progressTotal || completed % 5 === 0)) {
					try {
						chrome.runtime.sendMessage({ type: 'HLS_CONTENT_PROGRESS', clientId, phase: 'fetch', fetched: completed, total: progressTotal, frameId });
					} catch (_) {}
				}
			}
		}
		await Promise.all(new Array(limit).fill(0).map(() => worker()));
		return metadata;
	}

	async function verifyAllSegments(metadata, clientId, frameId) {
		if (!Array.isArray(metadata) || !metadata.length)
			throw new Error('No segment metadata to verify');
		for (let i = 0; i < metadata.length; i++) {
			const entry = metadata[i];
			if (!entry || !entry.storageKey) {
				throw new Error(`Missing metadata for segment index ${i}`);
			}
			const exists = await hasSegment(entry.storageKey);
			if (!exists) {
				throw new Error(`Segment missing in IndexedDB (key=${entry.storageKey})`);
			}
			if (clientId && ((i + 1) === metadata.length || ((i + 1) % 25 === 0))) {
				try {
					chrome.runtime.sendMessage({
						type: 'HLS_CONTENT_PROGRESS',
						clientId,
						phase: 'verify',
						fetched: i + 1,
						total: metadata.length,
						frameId
					});
				} catch (_) {}
			}
		}
	}

	async function hydrateSegments(metadata, clientId) {
		const idb = await ensureIdbModule();
		const hydrated = [];
		for (let i = 0; i < metadata.length; i++) {
			const entry = metadata[i];
			let raw = null;
			try {
				raw = await idb.get(entry.storageKey);
			} catch (err) {
				throw new Error(`Failed to read segment ${i}: ${err?.message || String(err)}`);
			}
			if (!raw) {
				throw new Error(`Segment missing in IndexedDB (key=${entry.storageKey})`);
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
				throw new Error(`Segment ${i} has invalid data`);
			}
			hydrated.push({
				buffer,
				duration: typeof entry.duration === 'number' ? entry.duration : 0,
				sequence: typeof entry.sequence === 'number' ? entry.sequence : i
			});
			if (clientId && ((i + 1) % 25 === 0 || i + 1 === metadata.length)) {
				try {
					chrome.runtime.sendMessage({
						type: 'HLS_CONTENT_PROGRESS',
						clientId,
						phase: 'hydrate',
						fetched: i + 1,
						total: metadata.length
					});
				} catch (_) { /* ignore */ }
			}
		}
		return hydrated;
	}

	async function startContentSideHlsDownload(payload) {
		const { url, filename, title, pageUrl, clientId } = payload || {};
		if (!url)
			throw new Error('Missing stream URL');
		// Keep content-script downloads enabled regardless of iframe/domain so we retain page auth (Skool pattern).
		
		const frameId = typeof payload?.frameId === 'number' ? payload.frameId : -1;
		const refererHint = payload?.referer || location.href;
		const safeClientId = clientId ? String(clientId).replace(/[^a-z0-9_-]+/gi, '').slice(0, 24) : '';
		// Use clientId directly for consistent prefix across retries, or generate unique prefix if no clientId
		const storagePrefix = safeClientId 
			? `${SEGMENT_PREFIX}${safeClientId}_`
			: `${SEGMENT_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_`;
		logDebug('Starting HLS download in content', { url, clientId, storagePrefix, frameLocation: location.href });
		const storedKeys = [];
		try {
			try {
				chrome.runtime.sendMessage({ type: 'HLS_CONTENT_PROGRESS', clientId, phase: 'init', fetched: 0, total: 0, frameId });
			} catch (_) {}
			const manifest = await resolveHlsPlaylist(url, new Set(), refererHint);
			const playlist = parseMediaPlaylist(manifest.text, manifest.playlistUrl);
			if (!playlist.segments.length)
				throw new Error('No segments found in HLS manifest');
			try {
				chrome.runtime.sendMessage({ type: 'HLS_CONTENT_PROGRESS', clientId, phase: 'manifest', fetched: 0, total: playlist.segments.length, frameId });
			} catch (_) {}
			const segmentMetadata = await fetchAllSegments(playlist.segments, clientId, refererHint, frameId, storagePrefix, storedKeys);
			const finalizedMetadata = segmentMetadata.filter(Boolean);
			if (finalizedMetadata.length !== playlist.segments.length) {
				throw new Error(`Segment download incomplete (${finalizedMetadata.length}/${playlist.segments.length})`);
			}
			await verifyAllSegments(finalizedMetadata, clientId, frameId);
			
			// Hydrate buffers locally
			const hydrated = await hydrateSegments(finalizedMetadata, clientId);
			const totalDuration = playlist.totalDuration || hydrated.reduce((sum, s) => sum + (s.duration || 0), 0);
			const totalBytes = finalizedMetadata.reduce((sum, seg) => sum + (seg.byteLength || 0), 0);
			const baseFilename = ensureMp4Extension(filename || (title ? `${title}.mp4` : 'video.mp4'));

			// Use a batched pipeline to avoid exceeding message size limits
			// Limit batch size by total bytes to keep messages under Chrome limits
			const MAX_BATCH_BYTES = 256 * 1024; // ~256KB per message (safer for MV3; base64 adds ~33%)
			const BATCH_COUNT = 40; // fallback upper bound by count
			function buildBatches(items) {
				const batches = [];
				let current = [];
				let currentBytes = 0;
				for (let i = 0; i < items.length; i++) {
					const it = items[i];
					const size = (it && it.buffer && it.buffer.byteLength) ? it.buffer.byteLength : 0;
					const wouldExceed = (currentBytes + size) > MAX_BATCH_BYTES || current.length >= BATCH_COUNT;
					if (current.length && wouldExceed) {
						batches.push(current);
						current = [];
						currentBytes = 0;
					}
					current.push(it);
					currentBytes += size;
				}
				if (current.length) batches.push(current);
				return batches;
			}
			// Open a keepalive connection during the pipeline to avoid SW suspension
			let keepalivePort = null;
			try { keepalivePort = chrome.runtime.connect({ name: 'VDP_HLS_KEEPALIVE' }); } catch (_) {}
			const initResp = await new Promise((resolveInit) => {
				chrome.runtime.sendMessage({
					type: 'OFFSCREEN_SEGMENT_PIPELINE_INIT',
					clientId,
					totalDuration,
					codecs: manifest.codecs || {},
					filename: baseFilename,
					title: title || undefined,
					relayed: true
				}, (resp) => {
					if (chrome.runtime.lastError) {
						resolveInit({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					resolveInit(resp || { success: false, error: 'No response from offscreen (init)' });
				});
			});
			if (!initResp || !initResp.success) {
				throw new Error(initResp?.error || 'Offscreen pipeline init failed');
			}

			const batches = buildBatches(hydrated);
			let sentCount = 0;
			for (let bi = 0; bi < batches.length; bi++) {
				const batch = batches[bi];
				// Content-side diagnostics for the first item of this batch
				try {
					const first = batch[0];
					const raw = first && first.buffer;
					logDebug('content: pipeline append batch diag', {
						clientId,
						batchIndex: bi,
						batchCount: batch.length,
						firstKind: raw?.constructor?.name || typeof raw,
						firstByteLength: (raw && typeof raw.byteLength === 'number') ? raw.byteLength : null
					});
				} catch (_) { /* ignore */ }

				// Helper: base64 encode an ArrayBuffer efficiently
				function bufferToBase64(ab) {
					try {
						const view = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
						let result = '';
						const chunk = 0x8000; // 32KB chunks to avoid call stack limits
						for (let i = 0; i < view.length; i += chunk) {
							const sub = view.subarray(i, i + chunk);
							result += String.fromCharCode.apply(null, sub);
						}
						return btoa(result);
					} catch (e) {
						// Fallback (slower): iterate byte-by-byte
						const view = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
						let s = '';
						for (let i = 0; i < view.length; i++) s += String.fromCharCode(view[i]);
						return btoa(s);
					}
				}
				const appendResp = await new Promise((resolveBatch) => {
					chrome.runtime.sendMessage({
						type: 'OFFSCREEN_SEGMENT_PIPELINE_APPEND',
						clientId,
						// Robust path: send base64-encoded chunks to avoid structured clone edge cases across MV3 contexts
						segments: batch.map((s, idxInBatch) => {
							const buf = (s && s.buffer && typeof s.buffer.slice === 'function') ? s.buffer.slice(0) : s.buffer;
							const b64 = bufferToBase64(buf);
							return { b64, len: buf ? buf.byteLength : 0, duration: s.duration, sequence: s.sequence };
						}),
						totalExpected: hydrated.length,
						relayed: true
					}, (resp) => {
						if (chrome.runtime.lastError) {
							resolveBatch({ success: false, error: chrome.runtime.lastError.message });
							return;
						}
						resolveBatch(resp || { success: false, error: 'No response from offscreen (append)' });
					});
				});
				if (!appendResp || !appendResp.success) {
					throw new Error(appendResp?.error || 'Offscreen pipeline append failed');
				}
				sentCount += batch.length;
				try {
					chrome.runtime.sendMessage({
						type: 'HLS_CONTENT_PROGRESS',
						clientId,
						phase: 'transmux',
						fetched: Math.min(sentCount, hydrated.length),
						total: hydrated.length,
						message: 'Segments piped to offscreen'
					});
				} catch (_) { /* ignore */ }
			}

			const offscreenResponse = await new Promise((resolveFinalize) => {
				chrome.runtime.sendMessage({ type: 'OFFSCREEN_SEGMENT_PIPELINE_FINALIZE', clientId, relayed: true }, (resp) => {
					if (chrome.runtime.lastError) {
						resolveFinalize({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					resolveFinalize(resp || { success: false, error: 'No response from offscreen (finalize)' });
				});
			});

			if (!offscreenResponse || !offscreenResponse.success) {
				throw new Error(offscreenResponse?.error || 'Offscreen transmux failed');
			}

			try { chrome.runtime.sendMessage({ type: 'HLS_DONE', clientId, filename: offscreenResponse.filename || baseFilename, downloadId: offscreenResponse.downloadId }); } catch (_) {}
			try { chrome.runtime.sendMessage({ type: 'HLS_CONTENT_COMPLETE', clientId, filename: offscreenResponse.filename || baseFilename, totalBytes }); } catch (_) {}
			try {
				chrome.runtime.sendMessage({
					type: 'HLS_CONTENT_PROGRESS',
					clientId,
					phase: 'complete',
					fetched: totalBytes,
					total: totalBytes,
					frameId,
					message: 'Download complete'
				});
			} catch (_) { /* ignore */ }
			// Clean up our own IndexedDB since the offscreen path didn't use it
			try { await removeSegmentsByPrefix(storagePrefix); } catch (_) {}
			storedKeys.length = 0;
			try { if (keepalivePort) keepalivePort.disconnect(); } catch (_) {}
			return;
	} catch (err) {
		try { if (keepalivePort) keepalivePort.disconnect(); } catch (_) {}
		// Only clean up on error
		await removeSegments(storedKeys);
		await removeSegmentsByPrefix(storagePrefix);
		throw err;
	}
}
	function logDebug(message, payload) {
		try {
			const logger = (typeof globalThis !== 'undefined' && globalThis.VDPLogger) ? globalThis.VDPLogger : null;
			if (logger) {
				if (payload !== undefined) {
					logger.debug(`${LOG_PREFIX} ${message}`, payload);
				}
				else {
					logger.debug(`${LOG_PREFIX} ${message}`);
				}
				return;
			}
			// Fallback to console if logger not available
			if (payload !== undefined) {
				console.log(LOG_PREFIX, message, payload);
			}
			else {
				console.log(LOG_PREFIX, message);
			}
		}
		catch (err) {
			// Guard logging failures so we never break the detector.
		}
	}

	function ensurePageBridgeInjected() {
		if (pageBridgeInjected)
			return;
		if (!document || !document.documentElement) {
			document.addEventListener('DOMContentLoaded', ensurePageBridgeInjected, { once: true });
			return;
		}
		try {
			const script = document.createElement('script');
			script.type = 'text/javascript';
			script.src = chrome.runtime.getURL('page-bridge.js');
			script.async = false;
			document.documentElement.appendChild(script);
			script.remove();
			pageBridgeInjected = true;
			logDebug('ensurePageBridgeInjected: injected page bridge');
		} catch (err) {
			logDebug('ensurePageBridgeInjected: failed', { error: err?.message || String(err) });
		}
	}

	window.addEventListener('message', (event) => {
		try {
			if (!event || event.source !== window)
				return;
			const data = event.data;
			if (!data || data.type !== `${BRIDGE_MAGIC}:response`)
				return;
			const pending = pageFetchRequests.get(data.requestId);
			if (!pending)
				return;
			pageFetchRequests.delete(data.requestId);
			if (pending.timeout)
				clearTimeout(pending.timeout);
			const payload = data.ok ? {
				success: true,
				ok: true,
				status: data.status,
				statusText: data.statusText,
				headers: data.headers || {},
				body: data.body ? data.body.slice(0) : null,
			} : {
				success: false,
				ok: false,
				error: data.error || 'Page fetch failed'
			};
			pending.resolve(payload);
		} catch (err) {
			logDebug('page bridge message failed', { error: err?.message || String(err) });
		}
	});
	var lastUrl = false;
	var allUrlsList = [];
	var loadedUrlsList = [];
	var embedInfo = false;

	function co(type, classname, parent, params, text) {
		let curelement = document.createElement(type);
		if (text)
			curelement.textContent = text;
		if (classname)
			curelement.className = classname;
		if (params) {
			for (let item in params) {
				curelement.setAttribute(item, params[item]);
			}
		}
		if (parent)
			parent.appendChild(curelement);
		return curelement;
	}

	function GetTagParam(cururl, tag) {
		var idx = cururl.indexOf(tag + '="');
		if (idx >= 0) {
			idx += tag.length + 2;
			var idx2 = cururl.indexOf('"', idx);
			if (idx2 > idx)
				return cururl.substr(idx, idx2 - idx);
		}
		var idx = cururl.indexOf(tag + "='");
		if (idx >= 0) {
			idx += tag.length + 2;
			var idx2 = cururl.indexOf("\'", idx);
			if (idx2 > idx)
				return cururl.substr(idx, idx2 - idx);
		}
		return false;
	}

	function isForbidden() {
		if (!document.location.href)
			return false;
		if (document.location.protocol != "https:")
			return true; // Not Allowed
		// Only for chromecast links
		if (document.location.hostname.endsWith(".youtube.com"))
			return true; // Not Allowed
		if (document.location.hostname.endsWith("tiktok.com"))
			return true; // Not Allowed
		if (document.location.hostname.endsWith("instagram.com"))
			return true; // Not Allowed
		if (document.location.hostname.endsWith("vk.com"))
			return true; // Not Allowed
		if (document.location.hostname.endsWith("dailymotion.com"))
			return true; // Not Allowed
		return false;
	}

	function sendAllLinks() {
		var url = document.location.href;

		if (lastUrl != url) {
			if (isForbidden()) {
				//console.log("Forbidden site");
				return;
			}
			var title = document.title;
			lastUrl = url;
			chrome.runtime.sendMessage({ msg: "msgSetUrl" }, function (response) {
				if (typeof (response) == 'undefined' && chrome.runtime.lastError)
					return;
				if (response) {
					if (document.location.href.indexOf("vimeo.com") >= 0)
						findVimeoVideos(response.tabId);
					else
						scanPage(response.tabId);
				}
			});
		}
	}

	function scanPage(tabId) {
		var url = document.location.href;
		allUrlsList = [];
		var html = document.documentElement.outerHTML;
		var aExt = ["m3u8", "mp4", "mov", "m4v", "webm", "mpg", "mp3", "aac", "m4s", "ts", "flv"];
		for (var mode = 0; mode < aExt.length; mode++) {		
			var ext = aExt[mode];
			for (var idx = 0; ;) {

				var curobj = FindFirstUrl(html, "." + ext, idx);
				if (!curobj || !curobj.start)
					break;
				idx = curobj.start;

			var ob = { 'url': curobj.mp4, 'title': document.title, 'type': (ext == "m3u8" || ext == "m4s" ? ext : "video"), 'ext': ext };
			ob.pageUrl = url;
				if (ext === "m3u8" || ext === "m4s") {
					ob.streamType = ext;
				}
				ob.mime = "video/" + ext;
				addOnce(allUrlsList, ob);
				logDebug('scanPage: discovered media tag', ob);
			}
		}

		for (var idx = 0; idx < document.links.length; idx++) {
			var link = document.links[idx];
			var cururl = isSupportedUrl(link.href);
			if (cururl) {
				var title = '';
				if (link.hasAttribute('title'))
					title = myTrim(link.getAttribute('title'));
				if (!title && link.hasAttribute('alt'))
					title = myTrim(link.getAttribute('alt'));
				if (!title)
					title = myTrim(link.innerText);

				if (!title)
					title = document.title;
				var cl = "";
				if (link.hasAttribute('class'))
					cl = myTrim(link.getAttribute('class'));

			var ob = { 'url': cururl, 'title': title, 'class': cl, 'id': (link.id ? link.id : ""), 'value': '', 'type': 'extern' };
			ob.pageUrl = url;
				addOnce(allUrlsList, ob);
			}
		}

		type = "video";
		var aElements = document.getElementsByTagName('video');
		for (var idx = 0; idx < aElements.length; idx++) {
			var link = aElements[idx];
			var cururl = false;
			if (link.src)
				cururl = link.src;
			if (!cururl && link.hasAttribute('data-thumb')) {
				cururl = myTrim(link.getAttribute('data-thumb'));
				if (cururl.indexOf("http") == -1)
					cururl = "http:" + cururl;
			}
			var cururl = isSupportedUrl(cururl);
			if (cururl) {
				var title = '';
				if (link.hasAttribute('alt'))
					title = myTrim(link.getAttribute('alt'));
				else if (link.hasAttribute('title'))
					title = myTrim(link.getAttribute('title'));
				if (!title)
					title = document.title;
				var cl = "";
				if (link.hasAttribute('class'))
					cl = myTrim(link.getAttribute('class'));

			var videoItem = { 'url': cururl, 'title': title, 'type': type };
			videoItem.pageUrl = url;
				addOnce(allUrlsList, videoItem);
				logDebug('scanPage: discovered <video> source', videoItem);
			}
		}

		if (tabId != -1) {
			var fGreenArrow = false;
			if (allUrlsList.length > 0)
				fGreenArrow = true;

			if (!embedInfo)
				embedInfo = getEmbedInfo();
			//if (embedInfo != false)
			//	fGreenArrow = true;

			if (fGreenArrow) {
				chrome.runtime.sendMessage({ "msg": "msgSetIcon", "tabId": tabId, "fVideo": true }, function (response) {
					if (typeof (response) == 'undefined' && chrome.runtime.lastError)
						return;
				});
			}
		}
	}

	function myTrim(txt) {
		if (!txt)
			return '';
		return txt.replace(/^[\s_]+|[\s_]+$/gi, '').replace(/(_){2,}/g, "_");
	}

	function isSupportedUrl(url) {
		if (!url || !url.toLowerCase)
			return false;
		if ((url.toLowerCase().indexOf('javascript:') != -1) || (url.toLowerCase().indexOf('javascript :') != -1))
			return false;
		if ((url.toLowerCase().indexOf('mailto:') != -1) || (url.toLowerCase().indexOf('mailto :') != -1))
			return false;
		if (url.indexOf("data:image") != -1)
			return false;
		if ((url.indexOf(".mp4") == -1) && (url.indexOf(".flv") == -1) && (url.indexOf(".mov") == -1))
			return false;
		return url;
	}


	function OnAddToVideoList(info, play) {
		var info = JSON.parse(info.info);
		if (!info.title) {
			info.title = document.title;
		}
		if (typeof (info.thumbnail_url) == "string") {
			if (info.thumbnail_url.indexOf("//") == 0) {
				info.thumbnail_url = "http:" + info.thumbnail_url;
			}
		}
		chrome.runtime.sendMessage({ msg: "msgAddToVideolist", info: info, url: location.href, play: play }, function (response) {
			if (typeof (response) == 'undefined' && chrome.runtime.lastError)
				return;
		});
	}

	function checkStatus(response) {
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} - ${response.statusText}`);
		}
		return response;
	}

	async function myFetch(url, filename, title) {

		var today = new Date();
		var date1 = parseInt(today.getDate());
		var date2 = parseInt(localStorage.getItem("RightsShown")); // Show rights warning once a day
		if (date1 != date2) {
			if (!confirm(UI_STRINGS.rights))
				return;
			localStorage.setItem("RightsShown", date1);
		}

		let old = document.getElementById("idLink64Ui");
		if (old)
			document.body.removeChild(old);
		let div = document.createElement("div");
		div.id = "idLink64Ui";
		div.style.position = "fixed";
		div.style.right = "10px";
		div.style.maxWidth = "360px";
		div.style.padding = "10px 15px";
		div.style.top = "10px";
		//div.style.height  = "70px";
		div.style.background = "#eee";
		div.style.border = "1px solid #333"
		div.style.borderRadius = "3px"
		div.style.zIndex = "99999999";

		document.body.appendChild(div);
		let commonstyle = "margin:0px;line-height:12px;box-sizing: content-box;-webkit-user-select: none;font-family: arial, verdana, helvetica;text-decoration:none;color:#333;font-size:12px;font-weight:normal;";
		let closeParent = co('div', 'clLink64All', div, { 'style': 'text-align:right' }, false);
		let close = co('a', 'clLink64All', closeParent, { 'style': commonstyle + 'cursor:pointer;display:inline-block;padding:5px 0px;' }, UI_STRINGS.close);
		close.addEventListener('click', function (ev) {
			ev.stopPropagation();
			ev.preventDefault();

			document.body.removeChild(div);
		});
		co('h2', 'clLink64All', div, { 'style': commonstyle + 'color:#333;font-size:14px;font-weight:bold;margin-bottom:20px;' }, "M3U8 Downloader");

		let pElement = co('p', 'clLink64All', div, { 'style': commonstyle + 'background:#ccc;display:block;padding:5px;font-size:10px;margin-bottom:20px;' }, false);
		co('span', 'clLink64All', pElement, { 'style': commonstyle + 'font-weight:bold' }, title);
		co('br', 'clLink64All', pElement, {}, false);
		co('br', 'clLink64All', pElement, {}, false);
		co('span', 'clLink64All', pElement, {}, filename);
		co('br', 'clLink64All', pElement, {}, false);
		co('h3', 'clLink64Start', div, { 'style': commonstyle + 'margin:10px;font-weight:bold' }, UI_STRINGS.downloadInstructionsTitle);
		let ul = co('ul', 'clLink64Start', div);
		co('li', 'clLink64Start', ul, { 'style': commonstyle + 'margin:10px;' }, UI_STRINGS.downloadInstructionsStep1);
		co('li', 'clLink64Start', ul, { 'style': commonstyle + 'margin:10px;' }, UI_STRINGS.downloadInstructionsStep2);
		co('br', 'clLink64All', div, {}, false);
		let center = co('center', 'clLink64Start', div, {}, false);
		let button = co('a', 'clLink64Start', center, { 'title': url, 'style': commonstyle + 'display:block;cursor:pointer;border-radius:5px; padding:10px;width:120px;background:#495;color:#fff;font-weight:bold;' }, UI_STRINGS.downloadLink);
		button.href = url;
		co('br', 'clLink64All', div, {}, false);
		return;
	}

	function getContentLength(url, idcontrol) {
		var ref = document.location.href;
		fetch(url, { referrer: ref }).then(response => {
			const reader = response.body.getReader();
			const contentLength = +response.headers.get('Content-Length');
			chrome.runtime.sendMessage({ msg: "msgReturnContentLength", len: contentLength, idcontrol: idcontrol }, function (response) {
				if (typeof (response) == 'undefined' && chrome.runtime.lastError)
					return;
			});
		});
	}

	function addOnce(dstArray, item) {
		for (var idx = 0; idx < dstArray.length; idx++) {
			if (dstArray[idx].url === item.url) {
				var existing = dstArray[idx];
				if (!existing.pageUrl && item.pageUrl)
					existing.pageUrl = item.pageUrl;
				if (typeof item.frameId === 'number' && item.frameId >= 0 && (typeof existing.frameId !== 'number' || existing.frameId < 0))
					existing.frameId = item.frameId;
				if (!existing.streamType && item.streamType)
					existing.streamType = item.streamType;
				if ((!existing.title || existing.title === document.title) && item.title)
					existing.title = item.title;
				if (existing.len < item.len)
					dstArray[idx] = item;
				logDebug('addOnce: merged duplicate entry', { existingIndex: idx, item: item });
				return false;
			}
		}
		dstArray.push(item);
		logDebug('addOnce: appended new entry', item);
		return true;
	}

	chrome.runtime.onMessage.addListener(

		function (request, sender, sendResponse) {
			if (sender.id != chrome.runtime.id)  // Accept only messages from our extension
				return;

			// In-page download manager integration (modeled after skool-downloader).
			// Background sends progress updates using `action: "showDownloadProgress"`.
			try {
				if (request && request.action === 'showDownloadProgress') {
					(async () => {
						const compat = await ensureDownloadManagerCompat();
						if (!compat || typeof compat.showDownloadProgress !== 'function') {
							sendResponse({ success: false, error: 'Download manager unavailable' });
							return;
						}

						const id = (typeof request.downloadId === 'undefined' || request.downloadId === null) ? '' : String(request.downloadId);
						const filename = request.filename ? String(request.filename) : 'video.mp4';
						const downloaded = typeof request.downloaded === 'number' ? request.downloaded : 0;
						const total = typeof request.total === 'number' ? request.total : 0;
						const progress = typeof request.progress === 'number' ? request.progress : 0;
						const status = request.status ? String(request.status) : 'Downloading...';

						try {
							await compat.showDownloadProgress(id, filename, downloaded, total, progress, status);
							sendResponse({ success: true });
						} catch (err) {
							sendResponse({ success: false, error: err?.message || String(err) });
						}
					})();
					return true;
				}
			} catch (_) { /* ignore */ }

			// WXT popup compatibility: provide basic video metadata for the active tab.
			// The WXT popup sends `{ action: "getVideoInfo" }` and expects `{ success, data }`.
			// Only respond from the top frame to avoid races with ads/embeds.
			try {
				if (request && request.action === 'getVideoInfo') {
					let isTop = false;
					try { isTop = (window.top === window); } catch (_) { isTop = false; }
					if (!isTop) {
						// No response: popup should retry/fallback; also avoids wrong-frame responses.
						return false;
					}

					const pageUrl = (typeof location !== 'undefined' && location.href) ? location.href : '';
					const title = (() => {
						try {
							const og = document.querySelector('meta[property="og:title"]');
							if (og && og.content) return String(og.content).trim();
						} catch (_) {}
						try { return String(document.title || '').trim(); } catch (_) { return ''; }
					})();
					const thumbnail = (() => {
						try {
							const og = document.querySelector('meta[property="og:image"], meta[property="og:image:secure_url"]');
							if (og && og.content) return String(og.content).trim();
						} catch (_) {}
						return '';
					})();
					const duration = (() => {
						try {
							const meta = document.querySelector('meta[property="video:duration"], meta[itemprop="duration"]');
							if (meta && meta.content) {
								const n = parseFloat(String(meta.content).replace(/[^\d.]/g, ''));
								if (Number.isFinite(n)) return n;
							}
						} catch (_) {}
						return 0;
					})();

					try {
						sendResponse({
							success: true,
							data: {
								source: 'm3u8',
								url: pageUrl,
								title: title || 'Video',
								thumbnail: thumbnail || null,
								duration: duration || 0,
							}
						});
					} catch (_) {}
					return false;
				}
			} catch (_) { /* ignore */ }

			if (request && request.type === 'VDP_HLS_PROBE_URL') {
				(async () => {
					try {
						const testUrl = request.url;
						if (!testUrl) {
							sendResponse({ success: false, error: 'No URL' });
							return;
						}
						const referer = request.referer || location.href;
						const res = await fetchWithCredentials(testUrl, { method: 'GET', cache: 'no-store' }, referer);
						sendResponse({ success: !!res?.ok, ok: !!res?.ok, status: res.status });
					} catch (err) {
						sendResponse({ success: false, ok: false, error: err?.message || String(err) });
					}
				})();
				return true;
			}

			if (request && request.type === 'VDP_HLS_PING') {
				sendResponse({ success: true });
				return false;
			}

		if (request && request.type === 'VDP_HLS_START_CONTENT_DOWNLOAD') {
			const payload = request.payload || request;
			logDebug('SERP_HLS_START_CONTENT_DOWNLOAD received', { url: payload?.url, clientId: payload?.clientId, frameId: payload?.frameId });
			(async () => {
				try {
					await startContentSideHlsDownload(payload);
				} catch (err) {
					const errorMessage = err?.message || String(err);
					const frameId = typeof payload?.frameId === 'number' ? payload.frameId : -1;
					logDebug('SERP_HLS_START_CONTENT_DOWNLOAD failed', { error: errorMessage, clientId: payload?.clientId });
					const errorCode = isHlsProtectedError(err) ? HLS_PROTECTED_TRIAL_ERROR_CODE : undefined;
					try { chrome.runtime.sendMessage({ type: 'HLS_CONTENT_ERROR', clientId: payload?.clientId, error: errorMessage, errorCode, frameId }); } catch (_) {}
				}
			})();
			sendResponse({ success: true });
			return false;
		}			if (request && request.type === 'VDP_HLS_PAGE_FETCH') {
			let bridgeRequestId = null;
			try {
				ensurePageBridgeInjected();
				bridgeRequestId = request.requestId || (`bridge-${Date.now()}-${Math.random().toString(16).slice(2)}`);
				const timeout = setTimeout(() => {
					const pending = pageFetchRequests.get(bridgeRequestId);
					if (!pending)
						return;
					pageFetchRequests.delete(bridgeRequestId);
					logDebug('bridge fetch timeout', { requestId: bridgeRequestId, url: request.url });
					try { pending.resolve({ success: false, ok: false, error: 'Page fetch timed out' }); } catch (_) {}
				}, 60000);
				pageFetchRequests.set(bridgeRequestId, { resolve: sendResponse, timeout });
				window.postMessage({ type: `${BRIDGE_MAGIC}:fetch`, requestId: bridgeRequestId, url: request.url, options: request.options || {} }, '*');
				return true;
			} catch (err) {
				if (bridgeRequestId && pageFetchRequests.has(bridgeRequestId)) {
					const pending = pageFetchRequests.get(bridgeRequestId);
					if (pending && pending.timeout) clearTimeout(pending.timeout);
					pageFetchRequests.delete(bridgeRequestId);
				}
				logDebug('bridge fetch dispatch failed', { error: err?.message || String(err), url: request ? request.url : undefined });
				sendResponse({ success: false, ok: false, error: err?.message || String(err) });
			}
			return false;
		}
		if (request.id == "msgAddToList") // Video gefunden von background.js
		{
			var item = request.item;
			if (!item.pageUrl)
				item.pageUrl = document.location.href;
			if (!item.title || item.title.length == 0)
				item.title = document.title;
			var appended = addOnce(loadedUrlsList, item);
			logDebug('onMessage: msgAddToList received', item);
			if (appended) {
				try {
					var sourceTabId = (typeof request.tabId === 'number') ? request.tabId : (sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null);
					if (typeof sourceTabId === 'number') {
						chrome.runtime.sendMessage({ type: 'VDP_MEDIA_UPDATED', tabId: sourceTabId, reason: 'network' });
					}
				} catch (_) { /* ignore */ }
			}
			try { sendResponse({ ok: true }); } catch (_) {}
			return;
		}
			else if (request.id == "msgGetAllVideos") {
				if (document.location.href.indexOf("vimeo.com") >= 0)
					findVimeoVideos(-1); //Das ist async
				else
					scanPage(-1);
				var dstArray = [];
				for (var idx = 0; idx < loadedUrlsList.length; idx++) {
					addOnce(dstArray, loadedUrlsList[idx]);
				}
				for (var idx = 0; idx < allUrlsList.length; idx++) {
					addOnce(dstArray, allUrlsList[idx]);
				}
				logDebug('onMessage: compiled video list', { total: dstArray.length });
				sendResponse({ "videoUrls": dstArray, "oembed": (embedInfo != false), "txt": "ergebnis" });
			}
			else if (request.id == "msgGetLength") {
				getContentLength(request.url, request.idcontrol);
				return;
			}
			else if (request.id == "msgDownload") {

				//console.log("Download " + request.url);
				myFetch(request.url, request.filename, request.title);
				return;
			}

			else if (request.id == "msgAddToVideolist") { // oembed

				var play = request.play;
				//console.log("msgAddToVideolist");
				embedInfo = getEmbedInfo();
				if (!embedInfo) {
					//console.log("error");
					sendResponse({ info: false, error: "no oembed url available on " + location.href });
					return;
				}

				chrome.runtime.sendMessage({ msg: "msgOembedInfos", info: embedInfo }, function (response) {

					if (typeof (response) == 'undefined' && chrome.runtime.lastError)
						return;
				});

			}
		});

	function getEmbedInfo() {
		var url = location.href;
		let info = { "originalUrl": url };
		//console.log("getEmbedInfo");

		let idx;
		let all = document.querySelectorAll('[property="og:image"]');
		for (idx = 0, max = all.length; idx < max; idx++) {
			let thumb = all[idx].content;
			if (typeof (thumb) != "undefined") {
				info.thumbnail_url = thumb;
				//console.log(thumb);
				break;
			}
		}
		all = document.querySelectorAll('[property="og:title"]');
		for (idx = 0, max = all.length; idx < max; idx++) {
			let title = all[idx].content;
			if (typeof (title) != "undefined") {
				info.title = title;
				//console.log(title);
				break;
			}
		}
		all = document.querySelectorAll('[property="og:video:url"]');
		for (idx = 0, max = all.length; idx < max; idx++) {
			let playurl = all[idx].content;
			if (typeof (playurl) != "undefined") {
				info.playurl = playurl;
				//console.log(playurl);
				break;
			}
		}

		if (!info.playurl) {
			var html = document.documentElement.outerHTML;
			let curobj = FindFirstUrl(html, "/embed/", 0);
			if (curobj && curobj.mp4) {
				info.playurl = curobj.mp4;

			}
		}

		if (!info.playurl) {
			var html = document.documentElement.outerHTML;
			let curobj = FindFirstUrl(html, "\\/embed\\/", 0);
			if (curobj && curobj.mp4) {
				info.playurl = curobj.mp4.replace(/\\\//g, '\/');
				//console.log(info.playurl);
			}
		}

		if (!info.thumbnail_url) {
			all = document.querySelectorAll('[rel="icon"]');
			if (all.length > 0) {
				info.thumbnail_url = all[0].href;
			}
		}
		if (!info.title)
			info.title = document.title;

		if (!info.playurl) {
			info.playurl = info.originalUrl;
		}
		//console.log("OEMBED " + info.playurl);
		if (info.playurl) {
			return info;
		}
		//console.log("NO OEMBED");
		return false;
	}

	function FindFirstUrl(html, ext, start) {

		for (; ;) {
			var idx = html.indexOf(ext, start)
			if (idx < 0)
				return false;
			start = idx + ext.length;
			var idx1 = html.indexOf('\"', idx);
			var idx2 = html.indexOf('\'', idx);
			var curChar = false;
			if (idx1 > idx && idx2 > idx) {

				curChar = idx1 > idx2 ? "\'" : "\"";
				if (idx1 > idx2)
					idx1 = idx2;
			}
			else if (idx1 > idx) {
				curChar = "\"";

			}
			else if (idx2 > idx) {
				curChar = "\'";
				idx1 = idx2;
			}
			else
				continue;

			var idx0 = idx1 > 600 ? idx1 - 600 : 0;
			var sTxt = html.substr(idx0, idx1 - idx0);
			idx2 = sTxt.lastIndexOf(curChar);
			if (idx2 < 0)
				continue;
			sTxt = sTxt.substr(idx2 + 1);
			if (sTxt.indexOf("http://") == 0 || sTxt.indexOf("https://") == 0)
				return { mp4: sTxt, start: idx1 };
			if (sTxt.indexOf("http:\\/\\/") == 0 || sTxt.indexOf("https:\\/\\/") == 0) {
				sTxt = sTxt.replace(/\\\//g, '\/');
				return { mp4: sTxt, start: idx1 };
			}

			var server = document.location.protocol + "//" + document.location.hostname;

			if (sTxt.indexOf("/") == 0)
				return { mp4: server + sTxt, start: idx1 };
			if (sTxt.indexOf("\\/") == 0) {
				sTxt = sTxt.replace(/\\\//g, '\/');
				return { mp4: server + sTxt, start: idx1 };
			}

			if (ext == ".m3u8" && (sTxt.indexOf("\\/") == 0 || sTxt.indexOf("/") == 0)) {
				sTxt = sTxt.replace(/\\\//g, '\/');
				return { mp4: sTxt, start: idx1 };
			}
			continue;
		}
	}
	//for Vimeo:

	function FindFirstUrl_Vimeo(html, ext, idx2) {
		while (1) {
			var idx1 = html.indexOf(ext, idx2);
			if (idx1 < 0)
				return false;
			var idx2 = idx1;
			idx2 += ext.length;
			var htmlLength = html.length;
			while (idx1 > 0 && html.charAt(idx1) != '"' && html.charAt(idx1) != '\'' && html.charAt(idx1) != '>') {
				idx1--;
			}
			if (html.charAt(idx1) == '>') {
				while (idx2 < htmlLength && html.charAt(idx2) != '<') {
					idx2++;
				}
			}
			else {
				while (idx2 < htmlLength && html.charAt(idx2) != '"' && html.charAt(idx2) != '\'') {
					idx2++;
				}
			}
			idx1++;
			if (html.substr(idx1, 7) == "http://" || html.substr(idx1, 8) == "https://" || html.substr(idx1, 4) == "www." || html.substr(idx1, 5) == "/www.") {
				return [idx2, html.substr(idx1, idx2 - idx1)]
			}
			else if (html.substr(idx1, 9) == "http:\\/\\/" || html.substr(idx1, 10) == "https:\\/\\/") {
				var sTxt = html.substr(idx1, idx2 - idx1);
				sTxt = sTxt.replace(/\\\//g, "/");
				return [idx2, sTxt];
			}
			if (idx2 <= idx1)
				break;
		}
		return false;
	}

	function findVimeoVideos(tabId) {

		if (document.location.href.indexOf("vimeo.com") < 0)
			return;

		
		var xmlHttpReq = new XMLHttpRequest();
		xmlHttpReq.open("GET", document.location.href, true);
		xmlHttpReq.onreadystatechange = function (data) {
			if (this.readyState != 4)
				return;
			findVimeoVideos2(tabId, this.responseText)
		}
		xmlHttpReq.send(null);
	}
	function GetVimeoId(url) {
		//if ( GetUrlParameter( url, L"clip_id", csId))
		//	return TRUE;
		var csId = url;
		var idx = csId.indexOf('?');
		if (idx >= 0)
			csId = csId.substr(0, idx);
		idx = csId.indexOf('#');
		if (idx >= 0)
			csId = csId.substr(0, idx);

		idx = csId.lastIndexOf('/');
		if (idx < 0)
			return false;
		csId = csId.substr(idx + 1);
		if (csId.length < 8)
			return false;
		for (idx = 0; idx < csId.length; idx++) {
			if (csId.charAt(idx) < '0' || csId.charAt(idx) > '9')
				return false;
		}
		return csId;
	}
	function findVimeoVideos2(tabId, html) {
		var searchTxt = 'data-config-url="'
		var idx = html.indexOf(searchTxt);
		var url = false;
		if (idx >= 0) {
			idx += searchTxt.length;
			var idx2 = html.indexOf('"', idx);
			if (idx2 > idx)
				url = html.substr(idx, idx2 - idx);
		}
		if (!url) {
			var curobj = FindFirstUrl_Vimeo(html, "/config?", 0)
			if (curobj)
				url = curobj[1];
		}
		if (!url) {
			var id = GetVimeoId(document.location.href);
			if (!id)
				return;
			url = "https://player.vimeo.com/video/" + id;
		}
		
		url = url.replace(/&amp;/g, "&");
		var xmlHttpReq = new XMLHttpRequest();
		xmlHttpReq.open("GET", url, true);
		xmlHttpReq.onreadystatechange = function (data) {
			if (this.readyState != 4)
				return;
			var sTxt = this.responseText;
			var searchTxt = '"title":"';
			var idx = sTxt.indexOf(searchTxt);
			title = document.title;
			if (idx >= 0) {
				idx += searchTxt.length;
				for (var curchar = idx; curchar + 1 < sTxt.length; curchar++) {
					if (sTxt.charAt(curchar) == '\\') // Backslash before quote does not count
						curchar++;
					else if (sTxt.charAt(curchar) == '\"')
						break;
				}
				if (curchar + 1 < sTxt.length)
					title = sTxt.substr(idx, curchar - idx);
			}
			var start = 0;
			allUrlsList = [];
			while (1) {
				var curobj = FindFirstUrl_Vimeo(sTxt, ".mp4", start);
				if (!curobj)
					break;
				start = curobj[0];
				var idx = sTxt.indexOf('"height":', start);
				var height = 0;
				if (idx > 0)
					height = parseInt(sTxt.substr(idx + 9));

				var url = curobj[1];
				addOnce(allUrlsList, { 'url': url, 'title': title + " (" + height + "p)", 'type': 'video' });
				//allUrlsList.push({'url': url,'title': title+" ("+height+"p)", 'type': 'video'});
			}
			if (tabId != -1) {
				var fGreenArrow = false;
				if (allUrlsList.length > 0)
					fGreenArrow = true;

				if (!embedInfo)
					embedInfo = getEmbedInfo();
				//if (embedInfo != false)
				//	fGreenArrow = true;

				if (fGreenArrow) {
					chrome.runtime.sendMessage({ "msg": "msgSetIcon", "tabId": tabId, "fVideo": true }, function (response) {
						if (typeof (response) == 'undefined' && chrome.runtime.lastError)
							return;
					});
				}
			}
		}
		xmlHttpReq.send(null);
	}

	function myInit() {
		setTimeout(function () { sendAllLinks() }, 300);
		setInterval(function () { sendAllLinks() }, 500);
	}
	return {
		init: myInit
	};

})();

CLink64GmbH.init();
