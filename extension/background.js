try { importScripts('site-config.js', 'logger.js', 'auth.js'); } catch (_) { /* ignore */ }
try { importScripts('trial-reservation.classic.js'); } catch (_) { /* ignore */ }
// Settles serp-auth trial reservations on Chrome's own download outcome (trial-reservation.classic.js).
const trialReservationTracker = globalThis.SerpTrialReservation ? globalThis.SerpTrialReservation.createTrialReservationTracker() : null;

function stableTrialIntentValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  return '';
}

function hashTrialIntentKey(input) {
  const text = String(input || 'download');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function collectTrialIntentParts(value, parts = []) {
  if (!value || parts.length >= 8) return parts;
  if (typeof value === 'string') {
    parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 4)) collectTrialIntentParts(item, parts);
    return parts;
  }
  if (typeof value !== 'object') return parts;
  const keys = [
    'assetKey', 'downloadIntentId', 'videoId', 'id', 'postId', 'mediaId', 'itemId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'title', 'filename', 'fileName',
  ];
  for (const key of keys) {
    const part = stableTrialIntentValue(value[key]);
    if (part) parts.push(part);
    if (parts.length >= 8) return parts;
  }
  for (const key of ['asset', 'videoInfo', 'embedInfo', 'selectedFormat', 'format', 'playlistVideo']) {
    if (value[key]) collectTrialIntentParts(value[key], parts);
    if (parts.length >= 8) return parts;
  }
  return parts;
}

// Authorization is never cached or shared between executions: every execution builds a fresh
// context (with its own downloadIntentId) and calls the auth boundary. assetKey only describes
// the asset; it must never be used as a client-side authorization grant.
function buildTrialDownloadAccessContext(...sources) {
  const parts = [];
  for (const source of sources) collectTrialIntentParts(source, parts);
  const rawKey = parts.filter(Boolean).join('|').slice(0, 1000) || ('download|' + Date.now());
  const assetKey = 'asset:' + hashTrialIntentKey(rawKey);
  return {
    downloadIntentId: 'intent:' + assetKey + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8),
    assetKey,
    operationType: 'download',
    metadata: { source: 'extension-background' },
    // The detector's provider name (videoInfo / embedInfo .platform) for the download funnel's source
    // field; Auth maps it to a slug and the site's own player to "native". Never sent to /trial/*.
    downloadSource:
      sources
        .map((s) => (s && typeof s === 'object' ? s.platform || s.videoInfo?.platform || s.video?.platform || s.embedInfo?.platform : null))
        .find((value) => typeof value === 'string' && value.trim()) || null,
  };
}

async function ensureTrialDownloadAccess(...sources) {
  const context = buildTrialDownloadAccessContext(...sources);
  if (globalThis.Auth?.ensureDownloadAccess) {
    if (trialReservationTracker) {
      return trialReservationTracker.holdAccess(await globalThis.Auth.ensureDownloadAccess(globalThis.SerpTrialReservation.withTrialReservation(context)));
    }
    return await globalThis.Auth.ensureDownloadAccess(context);
  }
  if (globalThis.Auth?.checkActivationStatus) {
    const status = await globalThis.Auth.checkActivationStatus();
    if (!status?.isActivated) throw new Error('Please sign in to continue.');
    return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null, ...context };
  }
  throw new Error('Auth is not available.');
}
try { globalThis.Auth?.registerAuthMessageListener?.(); } catch (_) { /* ignore */ }

const LOG_PREFIX = '[M3U8 Downloader][background]';
const bgLogger = (typeof globalThis !== 'undefined' && globalThis.VDPLogger) ? globalThis.VDPLogger : null;

const DEFAULT_ICON_PATHS = {
	16: 'icons/icon16.png',
	32: 'icons/icon32.png',
	48: 'icons/icon48.png'
};

const HIGHLIGHT_ICON_PATHS = {
	16: 'icons/icon-highlight16.png',
	32: 'icons/icon-highlight32.png',
	48: 'icons/icon-highlight48.png'
};

const ENABLE_SIDE_PANEL = false;
const ENABLE_STARTPAGE = false;

const injectedContentTargets = new Set();
const allowedTabs = new Set();
// Track clientIds that have already reached DONE to suppress late/transient errors or fallbacks
const completedClientIds = new Set();
// Track HLS jobs started from the WXT popup (string downloadId). The popup polls via `action:getDownloadProgress`.
const hlsJobs = new Map(); // clientId -> { status, progress, segmentIndex, totalSegments, phase, error, downloadId, startedAt, updatedAt }
// Track direct Chrome downloads triggered from the popup so we can update the in-page download manager.
const chromeDownloadJobs = new Map(); // downloadId (number) -> { tabId, filename, startedAt }

// Background-owned offscreen saves. Each authorized execution (clientId) may submit exactly one native save, only
// when asked by the installed offscreen document; its blob is released only after Chrome's native terminal state.
const MAX_OFFSCREEN_SAVE_ADMISSIONS = 64;
const offscreenSaveAdmissions = new Map(); // clientId -> { phase: 'admitted'|'cancelled'|'submitting'|'submitted'|'uncertain', nativeId, blobUrl, cancelled }
const offscreenNativeSaves = new Map(); // native downloadId -> clientId

function admitOffscreenSave(clientId) {
	if (typeof clientId !== 'string' || !clientId) return;
	if (offscreenSaveAdmissions.has(clientId)) return;
	if (offscreenSaveAdmissions.size >= MAX_OFFSCREEN_SAVE_ADMISSIONS) {
		for (const [id, rec] of offscreenSaveAdmissions) {
			if (rec.phase === 'admitted' || rec.phase === 'cancelled') { offscreenSaveAdmissions.delete(id); break; }
		}
		if (offscreenSaveAdmissions.size >= MAX_OFFSCREEN_SAVE_ADMISSIONS) return;
	}
	offscreenSaveAdmissions.set(clientId, { phase: 'admitted', nativeId: null, blobUrl: null, cancelled: false });
}

// Cancellation latches the execution's save slot. An unused slot becomes 'cancelled' (a later save is refused);
// a slot already submitting/submitted is marked cancelled and its native id is returned for cancellation once known.
function cancelOffscreenSave(clientId) {
	const rec = offscreenSaveAdmissions.get(clientId);
	if (!rec) return null;
	if (rec.phase === 'admitted') { rec.phase = 'cancelled'; return null; }
	if (rec.cancelled) return null;
	rec.cancelled = true;
	return (rec.phase === 'submitted' && typeof rec.nativeId === 'number') ? rec.nativeId : null;
}

function finishOffscreenSave(nativeId) {
	const clientId = offscreenNativeSaves.get(nativeId);
	if (!clientId) return;
	offscreenNativeSaves.delete(nativeId);
	const rec = offscreenSaveAdmissions.get(clientId);
	if (rec && rec.nativeId === nativeId) offscreenSaveAdmissions.delete(clientId);
	try {
		const sent = chrome.runtime.sendMessage({ type: 'OFFSCREEN_HLS_RELEASE_BLOB', clientId, blobUrl: rec?.blobUrl || '' });
		if (sent && typeof sent.catch === 'function') sent.catch(() => {});
	} catch (_) { /* ignore */ }
}

function upsertHlsJob(clientId, patch) {
	if (!clientId) return;
	const prev = hlsJobs.get(clientId) || { startedAt: Date.now() };
	const next = {
		...prev,
		...patch,
		updatedAt: Date.now(),
	};
	hlsJobs.set(clientId, next);
	// Best-effort GC (SW restarts will also clear this map)
	try {
		setTimeout(() => { try { hlsJobs.delete(clientId); } catch (_) {} }, 30 * 60 * 1000);
	} catch (_) { /* ignore */ }
}

// A job that has failed, been cancelled, or reached saving/complete is never moved back to in_progress by a late
// offscreen progress message (e.g. segment fetches still finishing after a cancel).
function isSettledHlsJob(clientId) {
	const status = hlsJobs.get(clientId)?.status;
	return status === 'error' || status === 'saving' || status === 'complete';
}

// A DRM-protected HLS stream (SAMPLE-AES, FairPlay/Widevine/PlayReady keys) is refused by the offscreen and content
// pipelines with telemetry code drm_protected: the trial hold is released with that code and, when a free download
// was held for the job, the user is told it wasn't used. Plain AES-128 streams are decrypted, not refused.
function hlsTrialErrorCode(code) {
	return code === 'drm_protected' ? code : undefined;
}

function hlsFailureText(clientId, error, code) {
	const text = String(error || 'Stream processing failed');
	if (hlsTrialErrorCode(code) && hlsJobs.get(clientId)?.trialHeld) return `${text} Your free download wasn't used.`;
	return text;
}

// The offscreen document answers OFFSCREEN_PROCESS_HLS only when the job ends. If it closes or crashes first (for
// example out of memory), Chrome closes the channel with lastError: fail the job so the popup stops polling, and drop
// an unused save slot exactly as an offscreen HLS_ERROR does. A settled job (saving/complete/error) is left alone.
function settleHlsJobOnOffscreenReply(clientId, response, lastError) {
	if (response && response.success === true) return;
	if (!clientId || isSettledHlsJob(clientId)) return;
	/* trial:reply */ if (trialReservationTracker) void trialReservationTracker.settleApp(clientId, 'failed', undefined, hlsTrialErrorCode(response?.errorCode));
	const saveRec = offscreenSaveAdmissions.get(clientId);
	if (saveRec && (saveRec.phase === 'admitted' || saveRec.phase === 'cancelled')) offscreenSaveAdmissions.delete(clientId);
	const error = lastError ? 'Stream processing stopped before the file was saved' : hlsFailureText(clientId, response?.error, response?.errorCode);
	upsertHlsJob(clientId, { status: 'error', error, phase: 'failed' });
	try {
		const entry = hlsJobs.get(clientId);
		sendDownloadManagerProgress(entry?.tabId, clientId, entry?.filename || 'video.mp4', 0, 0, 0, `Download failed: ${error}`);
	} catch (_) { /* ignore */ }
}

function sendDownloadManagerProgress(tabId, downloadId, filename, downloaded, total, progress, status) {
	if (typeof tabId !== 'number' || tabId < 0) return;
	try {
		chrome.tabs.sendMessage(
			tabId,
			{
				action: 'showDownloadProgress',
				downloadId,
				filename,
				downloaded,
				total,
				progress,
				status
			},
			{ frameId: 0 },
			() => { /* ignore */ }
		);
	} catch (_) { /* ignore */ }
}

function extractHostname(urlString) {
	if (!urlString)
		return '';
	try {
		return new URL(urlString).hostname.toLowerCase();
	}
	catch (_) {
		return '';
	}
}

function isForbiddenHostname(hostname) {
	if (!hostname) return false;
	const normalized = hostname.toLowerCase();
	const forbidden = [
		'youtube.com',
		'tiktok.com',
		'instagram.com',
		'vk.com',
		'dailymotion.com'
	];
	return forbidden.some(blocked => normalized.endsWith(blocked));
}

function isAllowedHostname(hostname) {
	// General downloader: allow all sites (MV3 patterns prevent chrome:// etc).
	const normalized = (hostname || '').toLowerCase();
	if (!normalized) return false;
	return true;
}

function isAllowedUrl(urlString) {
	const host = extractHostname(urlString);
	return isAllowedHostname(host);
}

function updateAllowedTab(tabId, urlString) {
	if (tabId < 0)
		return;
	if (isAllowedUrl(urlString)) {
		allowedTabs.add(tabId);
	}
	else {
		allowedTabs.delete(tabId);
	}
}

function ensureAllowedContext(tabId, details) {
	if (tabId >= 0 && allowedTabs.has(tabId))
		return true;
	const candidates = [
		details?.initiator,
		details?.documentUrl,
		details?.originUrl,
		details?.url
	];
	for (const candidate of candidates) {
		if (isAllowedUrl(candidate)) {
			if (tabId >= 0)
				allowedTabs.add(tabId);
			return true;
		}
	}
	return false;
}

function logDebug(message, payload) {
	try {
		if (bgLogger) {
			if (payload !== undefined) {
				bgLogger.debug(`${LOG_PREFIX} ${message}`, payload);
			}
			else {
				bgLogger.debug(`${LOG_PREFIX} ${message}`);
			}
			return;
		}
		if (payload !== undefined) {
			console.log(LOG_PREFIX, message, payload);
		}
		else {
			console.log(LOG_PREFIX, message);
		}
	}
	catch (err) {
		// Never allow logging to interfere with core logic.
	}
}

function safeSendRuntimeMessage(message) {
	try {
		chrome.runtime.sendMessage(message, () => {
			// Touch lastError so MV3 considers it handled
			if (chrome.runtime.lastError) {
				/* handled */
			}
		});
	} catch (_) { /* ignore */ }
}

async function ensureContentScript(tabId, frameId = -1) {
	if (tabId < 0)
		return false;
	const allFramesKey = `${tabId}:all`;
	const frameKey = frameId >= 0 ? `${tabId}:${frameId}` : allFramesKey;
	if (frameId >= 0 && injectedContentTargets.has(frameKey))
		return false;
	if (frameId < 0 && injectedContentTargets.has(allFramesKey))
		return false;
	if (!allowedTabs.has(tabId)) {
		logDebug('ensureContentScript: skip injection for unsupported host', { tabId, frameId });
		return false;
	}
	try {
		const target = frameId >= 0 ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true };
		await chrome.scripting.executeScript({
			target,
			files: ['content.js']
		});
		injectedContentTargets.add(frameKey);
		logDebug('ensureContentScript: injected content.js', { tabId, frameId });
		return true;
	}
	catch (error) {
		logDebug('ensureContentScript: failed to inject', { tabId, frameId, error: error?.message || String(error) });
		return false;
	}
}

function ensureActivated(sendResponse, onActivated, ...sources) {
	// Trial-aware gating: consume trial on download start (once per user action).
	try {
		if (globalThis.Auth && typeof globalThis.Auth.ensureDownloadAccess === 'function') {
			ensureTrialDownloadAccess(...sources)
				.then((access) => onActivated && onActivated(access)) /* trial:access */
				.catch((err) => {
					const message = (err && err.message) ? err.message : String(err || 'Access required');
					if (typeof sendResponse === 'function') sendResponse({ success: false, error: message });
				});
			return;
		}
	} catch (_) { /* ignore */ }

	chrome.storage.local.get('isActivated', function (data) {
		if (data && data.isActivated) {
			onActivated();
			return;
		}
		if (typeof sendResponse === 'function') {
			sendResponse({ success: false, error: 'Please sign in and start your free trial, or purchase access to continue.' });
		}
	});
}

String.prototype.hashCode = function () {
	var hash = 0;
	if (this.length == 0) return hash;
	for (i = 0; i < this.length; i++) {
		char = this.charCodeAt(i);
		hash = ((hash << 5) - hash) + char;
		hash = hash & hash;
	}
	return hash;
}

var L64B =
{
	vars: {},
	startpage:
	{
		onMessage: function (details, sender, callback) {
			if (sender.id != chrome.runtime.id)  // Accept only messages from our extension
				return;
			if (details.msg == "msgSetIcon") {
				SetVideoIcon(details.tabId, details.fVideo);
				return;
			}
			else if (details.msg == "msgSetUrl") {
				callback({ tabId: sender.tab.id });
			}
		}
	},
	request:
	{
		 
	}
}

function SetVideoIcon(tabid, fVideo) {
	if (tabid >= 0)
		chrome.action.setIcon({ tabId: tabid, path: fVideo ? HIGHLIGHT_ICON_PATHS : DEFAULT_ICON_PATHS }, () => { /* ... */ });
}

L64B.video =
{
	onUpdateTabCalled: false,
	onUpdateTab: function (tabId, changeInfo, tab) {
	 
	},

	playVideo: function (tabid, video_id) {
		if (!ENABLE_STARTPAGE)
			return;
		var url = window.location.href;
		url = url.replace("extension/background.html", "startpage/index.html?page=video&id=" + video_id);
		chrome.tabs.update(tabid, { "url": url, "selected": false }, function (tab) { });
	},
	 
}


var vdl =
{

	lasturl: new Object(),


	reset: function (tabid, lasturl) {
		//console.log("-->Reset "+tabid);
		vdl.lasturl[tabid] = lasturl;

	},

	launch: function (details) {
		logDebug('launch invoked', details);
		return;


	},

	checkObject: function (details) {
		if (typeof (details) == 'undefined' && chrome.runtime.lastError)
			return;
		if (!details)
			return;
		if (!ensureAllowedContext(details.tabId, details))
			return;

		var url = details.url;
		//if (url.indexOf(".m4s") >= 0 && (url.indexOf("segment-") >= 0 || url.indexOf("fragment") >= 0))
		//	return;

		//console.log("checkObject "+url);
		var mime = "";
		var len = 0;
		var tabid = details.tabId;
    if (tabid < 0) {
        // ignore requests without a tab context (avoid log spam)
        return;
    }
		for (var i = 0; i < details.responseHeaders.length; ++i) {
			if (details.responseHeaders[i].name === 'Content-Type') {
				mime = details.responseHeaders[i].value;
			}
			else if (details.responseHeaders[i].name === 'Content-Length')
				len = parseInt(details.responseHeaders[i].value);
			else if (!len && details.responseHeaders[i].name === 'Content-Range')
				len = parseInt(details.responseHeaders[i].value);
		}
		// Avoid spamming logs; uncomment next line for deep network tracing
		// logDebug('checkObject: response headers', { tabid, url, mime, len });

		if (mime.indexOf("mp4") >= 0) {
			let ra = url.indexOf("&range=") // Vimeo
			if (ra >= 0) {
				let ra2 = url.indexOf("&", ra + 5)
				if (ra2 >= ra)
					url = url.substr(0, ra) + url.substr(ra2);
				else
					url = url.substr(0, ra);
				//console.log("checkObject "+mime+" - "+url);	
			}
		}
		//if ( len<1024)
		//	return;
		var ext = ["m3u8", "mp4", "mov", "m4v", "webm", "mpg", "mp3", "aac", "m4s", "ts", "flv"];
		var isVideo = false;
		for (i = 0; i < ext.length; i++) {
			if (mime.indexOf(ext[i]) >= 0) {
				isVideo = ext[i];
				break;
			}
			else if (url.indexOf("." + ext[i]) >= 0) {
				isVideo = ext[i];
				break;
			}
		}
	if (isVideo != false) {
		const sourcePage = details.initiator || details.documentUrl || details.originUrl || null;
		var item = { url: url, mime: mime, len: len, title: false, ext: isVideo };
		item.frameId = typeof details.frameId === 'number' ? details.frameId : -1;
		if (sourcePage)
			item.pageUrl = sourcePage;
		else if (typeof details.tabId === 'number' && details.tabId >= 0) {
			try {
				const remembered = vdl.lasturl ? vdl.lasturl[details.tabId] : null;
				if (remembered)
					item.pageUrl = remembered;
			} catch (_) { /* ignore */ }
		}
		if (item.pageUrl) {
			registerHlsContext(url, item.pageUrl, tabid, item.pageUrl, item.frameId);
		}
		if (isVideo === "m3u8" || isVideo === "m4s") {
				item.streamType = isVideo;
			}
			else if (len < 1024 * 10) {
				logDebug('checkObject: skip tiny payload', { tabid, url, len, ext: isVideo });
				return;
			}
			logDebug('checkObject: detected media', { tabid, url, mime, len, ext: isVideo, streamType: item.streamType });
			SetVideoIcon(tabid, true);
			chrome.tabs.sendMessage(tabid, { id: 'msgAddToList', item: item, tabId: tabid }, async function (response) {
				if (typeof (response) === 'undefined' && chrome.runtime.lastError) {
					const errorMsg = chrome.runtime.lastError.message;
					logDebug('checkObject: sendMessage failed', { tabid, error: errorMsg, url });
					const injected = await ensureContentScript(tabid, (typeof item.frameId === 'number' && item.frameId >= 0) ? item.frameId : -1);
					if (injected) {
						chrome.tabs.sendMessage(tabid, { id: 'msgAddToList', item: item, tabId: tabid }, function () {
							if (chrome.runtime.lastError) {
								logDebug('checkObject: resend failed after injection', { tabid, error: chrome.runtime.lastError.message, url });
							}
							else {
								logDebug('checkObject: dispatched item after injection', { tabid, url });
							}
						});
					}
					return;
				}
				logDebug('checkObject: dispatched item to tab', { tabid, url });
			});

		}
		else {
			// Noise: many non-media requests flow through; keep silent by default
			// logDebug('checkObject: ignored - no matching media extension', { tabid, url, mime });
		}
	},

}


const activeStreamDownloads = new Map();
const pendingDownloadBuffers = new Map();
const HLS_MANIFEST_REGEX = /\.m3u8(?:$|\?)/i;
const HLS_CONTEXT_BY_ORIGIN = new Map();
const pageBridgeInjectedTabs = new Set();
const pageBridgeInjectedFrames = new Set();
const dnrOriginRules = new Map();
const DNR_RULE_OFFSET = 50000;
const contentDrivenDownloads = new Map();

// Keep-alive ports: content/offscreen open a port to prevent SW restarts mid-transfer
try {
    chrome.runtime.onConnect.addListener((port) => {
		try {
			if (!port || !port.name) return;
			const name = String(port.name);
			if (name === 'VDP_HLS_KEEPALIVE' || name === 'VDP_HLS_OFFSCREEN_KEEPALIVE') {
				logDebug('onConnect: keepalive port opened', { name, tabId: port?.sender?.tab?.id, url: port?.sender?.url || null });
				port.onDisconnect.addListener(() => {
					logDebug('onConnect: keepalive port closed', { name });
				});
			}
		} catch (_) { /* ignore */ }
	});
} catch (_) { /* ignore */ }

function describeValueShape(v) {
    try {
        if (v == null) return { kind: 'nullish' };
        const ctor = v?.constructor?.name || typeof v;
        const keys = (v && typeof v === 'object') ? Object.keys(v) : [];
        const byteLength = (typeof v?.byteLength === 'number') ? v.byteLength : null;
        return { kind: ctor, keys, byteLength };
    } catch (_) { return { kind: 'unknown' }; }
}

function coerceSegmentEntryBuffer(segment, context = {}) {
    // Accept multiple shapes: {buffer}, {data}, typed view itself, or numeric-key object
    let candidates = [];
    try {
        if (segment && typeof segment === 'object') {
            if ('buffer' in segment) candidates.push(segment.buffer);
            if ('data' in segment) candidates.push(segment.data);
        }
        candidates.push(segment);
    } catch (_) { /* ignore */ }
    for (const c of candidates) {
        const buf = coerceSegmentBuffer(c, context);
        if (buf instanceof ArrayBuffer) return buf;
    }
    return null;
}

function coerceSegmentBuffer(raw, context = {}) {
	if (!raw)
		return null;
	try {
		if (raw instanceof ArrayBuffer)
			return raw;
		if (ArrayBuffer.isView(raw)) {
			const view = raw;
			if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength)
				return view.buffer;
			return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
		}
		if (typeof raw === 'object' && typeof raw.byteLength === 'number' && typeof raw.slice === 'function') {
			const sliced = raw.slice(0, raw.byteLength);
			if (sliced instanceof ArrayBuffer)
				return sliced;
		}
		if (Array.isArray(raw))
			return Uint8Array.from(raw).buffer;
		if (raw && typeof raw === 'object') {
			if (raw.type === 'Buffer' && Array.isArray(raw.data))
				return Uint8Array.from(raw.data).buffer;
			if (typeof raw.length === 'number' && raw.length >= 0 && raw.length <= 10_000_000) {
				const arr = new Uint8Array(raw.length);
				let populated = 0;
				for (let i = 0; i < raw.length; i++) {
					const value = raw[i];
					if (typeof value !== 'number')
						break;
					arr[i] = value;
					populated++;
				}
				if (populated === raw.length)
					return arr.buffer;
			}
			if (typeof raw.byteLength === 'number' && typeof raw.getUint8 === 'function') {
				const view = new Uint8Array(raw.byteLength);
				for (let i = 0; i < raw.byteLength; i++) {
					view[i] = raw.getUint8(i);
				}
				return view.buffer;
			}
			const values = Object.values(raw);
			if (values.length && values.every((value) => typeof value === 'number'))
				return Uint8Array.from(values).buffer;
		}
	} catch (err) {
		logDebug('coerceSegmentBuffer: failed', { ...context, error: err?.message || String(err), rawType: raw?.constructor?.name || typeof raw });
	}
	return null;
}

function cleanupContentDownload(clientId) {
	if (!clientId)
		return null;
	const meta = contentDrivenDownloads.get(clientId);
	if (meta && meta.downloadKey)
		activeStreamDownloads.delete(meta.downloadKey);
	if (meta)
		contentDrivenDownloads.delete(clientId);
	return meta || null;
}

(async () => {
	try {
		if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.getDynamicRules)
			return;
		const existing = await chrome.declarativeNetRequest.getDynamicRules();
		const ownedIds = (existing || []).filter((rule) => rule && typeof rule.id === 'number' && rule.id >= DNR_RULE_OFFSET).map((rule) => rule.id);
		if (ownedIds.length) {
			await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [], removeRuleIds: ownedIds });
			logDebug('startup: cleared existing CORS rules', { removed: ownedIds.length });
		}
	} catch (err) {
		logDebug('startup: failed to reset CORS rules', { error: err?.message || String(err) });
	}
})();

function upsertContextEntry(key, update = {}) {
	if (!key)
		return;
	const existing = HLS_CONTEXT_BY_ORIGIN.get(key) || {};
	const next = { ...existing };
	if (update.pageUrl) {
		const incoming = update.pageUrl;
		const existingUrl = existing.pageUrl || '';
		if (!existingUrl || existingUrl.startsWith('chrome-extension://') || existingUrl === incoming)
			next.pageUrl = incoming;
	}
	if (typeof update.tabId === 'number' && update.tabId >= 0)
		next.tabId = update.tabId;
	if (update.lastReferer)
		next.lastReferer = update.lastReferer;
	if (typeof update.frameId === 'number')
		next.frameId = update.frameId;
	next.ts = Date.now();
	HLS_CONTEXT_BY_ORIGIN.set(key, next);
}

function registerHlsOrigin(originLike, pageUrl, tabId, referer, frameId) {
	if (!originLike)
		return;
	try {
		const origin = new URL(originLike).origin;
		if (origin) {
			upsertContextEntry(origin, { pageUrl, tabId, lastReferer: referer, frameId });
			return;
		}
	} catch (_) { /* fall through */ }
	upsertContextEntry(originLike, { pageUrl, tabId, lastReferer: referer, frameId });
}

function registerHlsContext(url, pageUrl, tabId, referer, frameId) {
	if (!url)
		return;
	try {
		registerHlsOrigin(new URL(url).origin, pageUrl, tabId, referer, frameId);
	} catch (_) { /* ignore malformed urls */ }
}

async function ensureCorsRulesForOrigin(streamUrl, pageUrl, refererOverride) {
    if (!streamUrl)
        return;
    if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules)
        return;
    let originObj;
    try {
        originObj = new URL(streamUrl);
	} catch (_) {
		return;
	}
	const targetOrigin = `${originObj.protocol}//${originObj.hostname}`;
	const refSource = refererOverride || pageUrl || (findHlsContext(streamUrl)?.lastReferer) || null;
	if (!refSource)
		return;
	let refererOrigin;
	try {
		refererOrigin = new URL(refSource).origin;
	} catch (_) {
		refererOrigin = refSource;
	}
	const existingRule = dnrOriginRules.get(targetOrigin);
	if (existingRule && existingRule.referer === refererOrigin)
		return;
	const ruleId = DNR_RULE_OFFSET + dnrOriginRules.size + 1;
	const escapedHost = originObj.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const urlFilter = `||${escapedHost}/`;
	const rule = {
		id: ruleId,
		priority: 1,
		action: {
			type: 'modifyHeaders',
			requestHeaders: [
				{ header: 'Referer', operation: 'set', value: refSource },
				{ header: 'Origin', operation: 'set', value: refererOrigin }
			],
			responseHeaders: [
				{ header: 'Access-Control-Allow-Origin', operation: 'set', value: refererOrigin },
				{ header: 'Access-Control-Allow-Credentials', operation: 'set', value: 'true' }
			]
		},
		condition: {
			urlFilter,
			resourceTypes: ['xmlhttprequest', 'media']
		}
	};
    try {
        const removeRuleIds = existingRule ? [existingRule.ruleId] : [];
        if (removeRuleIds.length) {
            await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [], removeRuleIds });
            logDebug('ensureCorsRulesForOrigin: removed outdated rule', { targetOrigin, removeRuleIds });
        }
        await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [rule], removeRuleIds: [] });
        dnrOriginRules.set(targetOrigin, { ruleId, referer: refererOrigin });
        logDebug('ensureCorsRulesForOrigin: DNR rule added', { targetOrigin, ruleId });
    } catch (err) {
        logDebug('ensureCorsRulesForOrigin: failed to add rule', { targetOrigin, error: err?.message || String(err) });
    }
}

function findHlsContext(url) {
	if (!url)
		return null;
	try {
		const origin = new URL(url).origin;
		return HLS_CONTEXT_BY_ORIGIN.get(origin) || null;
	} catch (_) {
		return null;
	}
}

async function resolveBestFrameForUrl(tabId, testUrl, hintPageUrl = null) {
    // Try a quick heuristic using webNavigation to find a frame whose URL origin is not the tab's top and might be an embed
    try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
        if (Array.isArray(frames) && frames.length) {
            // Prefer frames whose URL is not the same origin as the top-level and that look like embeds
            let topOrigin = null;
            try {
                const tab = await chrome.tabs.get(tabId).catch(() => null);
                if (tab && tab.url) topOrigin = new URL(tab.url).origin;
            } catch (_) { /* ignore */ }
            const candidates = frames
                .filter(f => typeof f.frameId === 'number')
                .map(f => ({ id: f.frameId, url: f.url || '' }));
            // If we have a hint (pageUrl), prefer that frame
            if (hintPageUrl) {
                try {
                    const hintOrigin = new URL(hintPageUrl).origin;
                    const byHint = candidates.find(c => {
                        try { return new URL(c.url).origin === hintOrigin; } catch (_) { return false; }
                    });
                    if (byHint) return byHint.id;
                } catch (_) { /* ignore */ }
            }
            // Next, try probe messaging each frame to see which can fetch testUrl successfully
            for (const { id } of candidates) {
                const ok = await new Promise((resolve) => {
                    try {
                        chrome.tabs.sendMessage(tabId, { type: 'VDP_HLS_PROBE_URL', url: testUrl }, { frameId: id }, (resp) => {
                            if (chrome.runtime.lastError) { resolve(false); return; }
                            resolve(!!(resp && resp.success));
                        });
                    } catch (_) { resolve(false); }
                });
                if (ok) return id;
            }
        }
    } catch (_) { /* ignore */ }
    return -1;
}

function broadcastMediaCatalogUpdate(tabId, reason) {
	if (typeof tabId !== 'number')
		return;
	try {
		safeSendRuntimeMessage({ type: 'VDP_MEDIA_UPDATED_BROADCAST', tabId, reason });
	} catch (_) { /* ignore */ }
}

async function getActiveTab() {
	try {
		const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
		return activeTab || null;
	} catch (err) {
		logDebug('getActiveTab failed', { error: err?.message || String(err) });
		return null;
	}
}

async function refreshSidePanelBehavior(tab) {
	if (!ENABLE_SIDE_PANEL || !chrome.sidePanel) return;
	let targetTab = tab;
	if (!targetTab || typeof targetTab.url === 'undefined') {
		targetTab = await getActiveTab();
	}
	let isActivated = false;
	try {
		const data = await chrome.storage.local.get('isActivated');
		isActivated = !!(data && data.isActivated);
	} catch (err) {
		logDebug('refreshSidePanelBehavior: storage read failed', { error: err?.message || String(err) });
	}
	const shouldOpenPanel = isActivated && isAllowedUrl(targetTab?.url || '');
	try {
		await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: shouldOpenPanel });
	} catch (error) {
		logDebug('sidePanel.setPanelBehavior failed', { error: error?.message || String(error) });
	}
}

async function ensureOffscreen() {
    const has = await (chrome.offscreen?.hasDocument?.() || Promise.resolve(false)).catch(() => false);
    if (has) return true;
    try {
        await chrome.offscreen.createDocument({
            url: 'offscreen-hls.html',
            reasons: [ chrome.offscreen?.Reason?.BLOBS || 'BLOBS' ],
            justification: 'Create object URLs for large blob downloads'
        });
        return true;
    } catch (e) {
        logDebug('ensureOffscreen failed', { error: e?.message || String(e) });
        return false;
    }
}

// Extension messages are JSON-serialised: an ArrayBuffer sent to the offscreen document arrives as {} and was saved
// as a 15-byte '[object Object]' file. The bytes travel as base64 with their length instead; the offscreen document
// refuses any payload whose decoded size differs. Base64 must stay under Chrome's 64 MiB message limit.
const OFFSCREEN_BLOB_RELAY_MAX_BYTES = 45 * 1024 * 1024;

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

async function triggerBlobDownload(blob, filename, clientId) {
    const byteLength = Number(blob?.size) || 0;
    if (byteLength <= 0)
        throw new Error('Downloaded stream was empty');
    try {
        if (URL && typeof URL.createObjectURL === 'function') {
            const objectUrl = URL.createObjectURL(blob);
            try {
                const downloadId = await chrome.downloads.download({ url: objectUrl, filename, saveAs: true });
                logDebug('downloadStreamAsMp4: download triggered', { downloadId, filename });
                return downloadId;
            } finally {
                setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }, 120000);
            }
        }
    } catch (_) { /* fall back below */ }

    if (byteLength > OFFSCREEN_BLOB_RELAY_MAX_BYTES)
        throw new Error(`File is too large to hand to the save page (${Math.round(byteLength / 1048576)} MB)`);
    await ensureOffscreen();
    const dataBase64 = arrayBufferToBase64(await blob.arrayBuffer());
    const response = await new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ type: 'OFFSCREEN_DOWNLOAD_BLOB', dataBase64, byteLength, mimeType: blob.type, filename, clientId }, (r) => {
                if (chrome.runtime.lastError) {
                    resolve({ success: false, error: chrome.runtime.lastError.message });
                    return;
                }
                resolve(r);
            });
        } catch (e) {
            resolve({ success: false, error: e?.message || String(e) });
        }
    });
    // Only a native download id is evidence of a save; anything else is a failure, never 'saved'.
    if (!response || response.success !== true || typeof response.downloadId !== 'number') {
        throw new Error(response?.error || 'Offscreen download failed');
    }
    return response.downloadId;
}

async function processStreamInOffscreen({ url, filename, title, pageUrl, clientId, tabId, referer, frameId }) {
	await ensureOffscreen();
	return await new Promise((resolve) => {
		try {
			chrome.runtime.sendMessage({ type: 'OFFSCREEN_PROCESS_HLS', url, filename, title, pageUrl, clientId, tabId, referer, frameId }, (response) => {
				if (chrome.runtime.lastError) {
					resolve({ success: false, error: chrome.runtime.lastError.message });
					return;
				}
				resolve(response);
			});
		} catch (e) {
			resolve({ success: false, error: e?.message || String(e) });
		}
	});
}

function ensureMp4Extension(filename) {
	if (!filename)
		return 'video.mp4';
	const dot = filename.lastIndexOf('.');
	if (dot === -1)
		return `${filename}.mp4`;
	const base = filename.slice(0, dot);
	return `${base}.mp4`;
}

async function downloadStreamAsMp4({ url, filename, title, pageUrl, clientId, tabId, frameId }) {
	logDebug('downloadStreamAsMp4: start', { url, filename, title });
	let normalizedPath;
	try {
		normalizedPath = new URL(url).pathname || '';
	} catch (_) {
		normalizedPath = url || '';
	}
    const ctx = findHlsContext(url);
    const effectivePageUrl = ctx?.pageUrl || pageUrl;
    const effectiveTabId = (typeof tabId === 'number' && tabId >= 0) ? tabId : (ctx && typeof ctx.tabId === 'number' ? ctx.tabId : -1);
    const ctxFrameId = (ctx && typeof ctx.frameId === 'number') ? ctx.frameId : -1;
    const providedFrameId = (typeof frameId === 'number' && frameId >= 0) ? frameId : -1;
    const effectiveFrameId = providedFrameId >= 0 ? providedFrameId : ctxFrameId;
    const effectiveReferer = ctx?.lastReferer || effectivePageUrl || pageUrl;
	if (/\.m3u8(\?|$)/i.test(normalizedPath)) {
        if (effectivePageUrl)
            registerHlsContext(url, effectivePageUrl, effectiveTabId, effectiveReferer, effectiveFrameId);
		await ensureCorsRulesForOrigin(url, effectivePageUrl, effectiveReferer);
		const response = await processStreamInOffscreen({ url, filename, title, pageUrl: effectivePageUrl, clientId, tabId: effectiveTabId, referer: effectiveReferer, frameId: effectiveFrameId });
		if (!response || response.success === false) {
			throw new Error(response?.error || 'Offscreen HLS processing failed');
		}
		return response.downloadId || true;
	}
	logDebug('downloadStreamAsMp4: non-manifest stream detected, downloading directly', { url, filename });
	const response = await fetch(url, { referrer: effectiveReferer || pageUrl || undefined, referrerPolicy: 'no-referrer-when-downgrade', credentials: 'include', mode: 'cors' });
	if (!response.ok)
		throw new Error(`Failed to fetch stream (${response.status})`);
	const blob = await response.blob();
	return await triggerBlobDownload(blob, filename, clientId);
}

async function sendStartContentDownloadMessage(payload) {
	if (!payload || typeof payload.tabId !== 'number' || payload.tabId < 0)
		return { success: false, error: 'Invalid tab context' };
	return await new Promise((resolve) => {
		try {
			const sendOptions = {};
			if (typeof payload.frameId === 'number' && payload.frameId >= 0)
				sendOptions.frameId = payload.frameId;
			chrome.tabs.sendMessage(payload.tabId, { type: 'VDP_HLS_START_CONTENT_DOWNLOAD', payload }, sendOptions, (response) => {
				if (chrome.runtime.lastError) {
					resolve({ success: false, error: chrome.runtime.lastError.message });
					return;
				}
				resolve(response || { success: true });
			});
		} catch (err) {
			resolve({ success: false, error: err?.message || String(err) });
		}
	});
}

async function handleStartHlsDownload(message) {
    const { url, filename, title, pageUrl, clientId, tabId } = message || {};
	if (!url)
		throw new Error('Missing stream URL');
	const safeFilename = ensureMp4Extension(filename || (title ? `${title}.mp4` : 'video.mp4'));
	const downloadKey = `${safeFilename}:${url}`;
	if (activeStreamDownloads.has(downloadKey)) {
		logDebug('downloadStreamAsMp4: duplicate request ignored', { url, filename: safeFilename });
		return { duplicate: true };
	}
	activeStreamDownloads.set(downloadKey, true);
	const ctx = findHlsContext(url);
	const effectivePageUrl = ctx?.pageUrl || pageUrl;
	const effectiveTabId = (typeof tabId === 'number' && tabId >= 0) ? tabId : (ctx && typeof ctx.tabId === 'number' ? ctx.tabId : -1);
	const effectiveReferer = ctx?.lastReferer || effectivePageUrl || pageUrl;
	let effectiveFrameId = (typeof message.frameId === 'number' && message.frameId >= 0) ? message.frameId : (ctx && typeof ctx.frameId === 'number' ? ctx.frameId : -1);
	const targetTabId = (typeof tabId === 'number' && tabId >= 0) ? tabId : -1;
	let delegatedToContent = false;
	try {
		if (targetTabId >= 0) {
			allowedTabs.add(targetTabId);
			try {
				await ensureContentScript(targetTabId);
				await ensurePageBridge(targetTabId, effectiveFrameId);
				// If we don't know the frame yet, try to discover which frame can fetch the URL
				if (effectiveFrameId < 0) {
					try {
						const discovered = await resolveBestFrameForUrl(targetTabId, url, effectivePageUrl || pageUrl || null);
						if (typeof discovered === 'number' && discovered >= 0) {
							effectiveFrameId = discovered;
						}
					} catch (_) { /* ignore */ }
				}
				if (effectiveFrameId >= 0) {
					await ensureContentScript(targetTabId, effectiveFrameId);
					await ensureContentScriptReady(targetTabId, effectiveFrameId);
				} else {
					await ensureContentScriptReady(targetTabId, -1);
				}
			} catch (err) {
				logDebug('handleStartHlsDownload: ensureContentScript/PageBridge failed', { tabId: targetTabId, error: err?.message || String(err) });
			}
            if (effectivePageUrl) {
                const contextReferer = (typeof effectiveFrameId === 'number' && effectiveFrameId >= 0)
                    ? (effectivePageUrl || effectiveReferer || pageUrl || null)
                    : (effectiveReferer || effectivePageUrl || pageUrl || null);
                registerHlsContext(url, effectivePageUrl, targetTabId, contextReferer, effectiveFrameId);
                // Also add a DNR rule to align Referer/Origin and relax CORS for this origin
                try { await ensureCorsRulesForOrigin(url, effectivePageUrl, contextReferer); } catch (_) {}
            }
            // Always provide a concrete Referer hint to the content script.
            // Even when we target an inner frame, some hosts require a predictable Referer value.
            // The content side still uses its frame location if needed, but this provides a stable fallback.
            const refererForContent = (effectiveReferer || effectivePageUrl || pageUrl || null);
			const contentPayload = {
				url,
				filename: safeFilename,
				title,
				pageUrl: effectivePageUrl || pageUrl || null,
				referer: refererForContent,
				clientId,
				tabId: targetTabId,
				frameId: effectiveFrameId
			};
			const contentStart = await sendStartContentDownloadMessage(contentPayload);
			if (contentStart && contentStart.success) {
				contentDrivenDownloads.set(clientId, {
					url,
					filename: safeFilename,
					title,
					pageUrl: effectivePageUrl || pageUrl || null,
					tabId: targetTabId,
					frameId: effectiveFrameId,
					downloadKey,
					startedAt: Date.now()
				});
				delegatedToContent = true;
				return { success: true, delegated: true };
			}
			if (contentStart && contentStart.error)
				logDebug('handleStartHlsDownload: content script start failed', { error: contentStart.error, tabId: targetTabId });
		}
		await downloadStreamAsMp4({ url, filename: safeFilename, title, pageUrl, clientId, tabId, frameId: effectiveFrameId });
		return { success: true };
	}
	finally {
		if (!delegatedToContent)
			activeStreamDownloads.delete(downloadKey);
	}
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
	const candidateUrl = tab?.url || info?.url;
	if (candidateUrl)
		updateAllowedTab(tabId, candidateUrl);
	if (!ENABLE_SIDE_PANEL || !chrome.sidePanel)
		return;
	if (!tab?.url)
		return;
	try {
		if (info.status === 'loading' || info.status === 'unloaded') {
			SetVideoIcon(tabId, false);
			for (const key of Array.from(injectedContentTargets)) {
				if (key.startsWith(`${tabId}:`))
					injectedContentTargets.delete(key);
			}
			pageBridgeInjectedTabs.delete(tabId);
			for (const key of Array.from(pageBridgeInjectedFrames)) {
				if (key.startsWith(`${tabId}:`)) pageBridgeInjectedFrames.delete(key);
			}
		}
		await refreshSidePanelBehavior(tab?.active ? tab : null);
		const panelPath = `sidepanel.html?tab=${tab.id}&url=${encodeURIComponent(tab.url || '')}`;
		await chrome.sidePanel.setOptions({
			tabId,
			path: panelPath,
			enabled: true
		}).catch((error) => logDebug('sidePanel.setOptions failed', error));
	} catch (err) {
		logDebug('tabs.onUpdated sidePanel error', { tabId, error: err?.message || String(err) });
	}
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
	try {
		const tab = await chrome.tabs.get(activeInfo.tabId).catch(() => null);
		if (tab?.url)
			updateAllowedTab(activeInfo.tabId, tab.url);
		await refreshSidePanelBehavior(tab);
	} catch (err) {
		logDebug('tabs.onActivated refresh failed', { tabId: activeInfo.tabId, error: err?.message || String(err) });
	}
});

chrome.tabs.onRemoved.addListener((tabId) => {
	for (const key of Array.from(injectedContentTargets)) {
		if (key.startsWith(`${tabId}:`))
			injectedContentTargets.delete(key);
	}
	allowedTabs.delete(tabId);
	SetVideoIcon(tabId, false);
	pageBridgeInjectedTabs.delete(tabId);
	for (const key of Array.from(pageBridgeInjectedFrames)) {
		if (key.startsWith(`${tabId}:`)) pageBridgeInjectedFrames.delete(key);
	}
});

if (chrome.sidePanel) {
	refreshSidePanelBehavior().catch(() => { /* ignore */ });
	try {
		chrome.storage.onChanged.addListener((changes, area) => {
			if (area === 'local' && changes && Object.prototype.hasOwnProperty.call(changes, 'isActivated')) {
				refreshSidePanelBehavior();
			}
		});
	} catch (_) { /* ignore */ }
}
// Listen for any changes to the URL of any tab.
//chrome.tabs.onUpdated.addListener(L64B.video.onUpdateTab);
//chrome.tabs.onReplaced.addListener(L64B.video.onUpdateTab);  
//chrome.tabs.onCreated.addListener(vdl.launchc);

chrome.action.setIcon({ path: DEFAULT_ICON_PATHS }, () => { /* ... */ });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!message)
		return;

	// WXT popup compatibility: the WXT popup bundle talks to background using `action`.
	// Provide a small adapter that maps these to the legacy detector/downloader.
	try {
		const action = message && message.action ? String(message.action) : '';

		if (action === 'getVideoFormats') {
			const tabId = (typeof message.tabId === 'number') ? message.tabId : (sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : -1);
			if (tabId < 0) {
				sendResponse({ success: false, error: 'Missing tab context' });
				return false;
			}

			// Ask the legacy content script for the current media catalog, then convert to WXT-style formats.
			chrome.tabs.sendMessage(tabId, { id: 'msgGetAllVideos' }, (res) => {
				if (chrome.runtime.lastError) {
					sendResponse({ success: false, error: chrome.runtime.lastError.message });
					return;
				}
				const urls = res && Array.isArray(res.videoUrls) ? res.videoUrls : [];
				const seen = new Set();
				const formats = [];
				for (const item of urls) {
					if (!item || !item.url) continue;
					const url = String(item.url);
					if (seen.has(url)) continue;
					seen.add(url);

					const ext = String(item.streamType || item.ext || '').toLowerCase() || (url.includes('.m3u8') ? 'm3u8' : '');
					const isHls = ext === 'm3u8' || ext === 'hls' || /\.m3u8(\?|$)/i.test(url);

					// Heuristic height parsing; helps default selection in the popup.
					let height = null;
					try {
						const title = String(item.title || '');
						const m = title.match(/(\d{3,4})\s*p/i) || url.match(/(\d{3,4})\s*p/i);
						if (m && m[1]) height = Number(m[1]);
					} catch (_) {}
					// No invented height: an HLS entry without a declared height stays unknown (popup shows 'Unknown - HLS').

					formats.push({
						format_id: isHls ? 'hls' : (height ? `${height}p` : (ext || 'direct')),
						format_type: isHls ? 'hls' : (ext || 'direct'),
						ext: isHls ? 'm3u8' : (ext || null),
						url,
						height: height || undefined,
						title: item.title || undefined,
					});
				}

				// Prefer HLS/highest resolutions first.
				formats.sort((a, b) => {
					const ah = typeof a.height === 'number' ? a.height : (a.format_type === 'hls' ? 1 : 0);
					const bh = typeof b.height === 'number' ? b.height : (b.format_type === 'hls' ? 1 : 0);
					return bh - ah;
				});

				sendResponse({ success: true, formats });
			});
			return true;
		}

		if (action === 'downloadVideo') {
			const tabId = (typeof message.tabId === 'number') ? message.tabId : (sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : -1);
			const videoInfo = message.videoInfo || {};
			const selected = videoInfo.selectedFormat || videoInfo.format || {};
			const url = selected.url || videoInfo.url || null;
			if (!url) {
				sendResponse({ success: false, error: 'Missing download URL' });
				return false;
			}

			const isHls = selected.ext === 'm3u8' || selected.format_type === 'hls' || /\.m3u8(\?|$)/i.test(String(url));

			const rawTitle = String(videoInfo.title || selected.title || 'video').trim() || 'video';
			const safeBase = rawTitle.replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) || 'video';
			const filename = ensureMp4Extension(`${safeBase}.mp4`);

			ensureActivated(sendResponse, (trialAccess) => {
				(async () => {
					try {
						if (isHls) {
							// Popup messages have a hard 5s timeout. Start the HLS job and respond immediately
							// with a string downloadId (clientId). The popup will poll getDownloadProgress.
							const clientId = `popup-${Date.now()}-${Math.random().toString(16).slice(2)}`;
							admitOffscreenSave(clientId);
							/* trial:link */ if (trialReservationTracker) trialReservationTracker.linkAccess(trialAccess, clientId);
							upsertHlsJob(clientId, { status: 'in_progress', progress: 0, phase: 'starting', segmentIndex: 0, totalSegments: null, trialHeld: Boolean(trialAccess && trialAccess.reservationId) });

							const ok = await ensureOffscreen();
							if (!ok) {
								upsertHlsJob(clientId, { status: 'error', error: 'Offscreen document unavailable' });
								sendResponse({ success: false, error: 'Offscreen document unavailable' });
								return;
							}

							// Give offscreen enough context so it can use bridgeFetch when possible.
							const ctx = findHlsContext(String(url));
							const effectivePageUrl = (ctx && ctx.pageUrl) ? ctx.pageUrl : String(videoInfo.url || '');
							const effectiveTabId = (typeof tabId === 'number' && tabId >= 0) ? tabId : (ctx && typeof ctx.tabId === 'number' ? ctx.tabId : -1);
							const effectiveFrameId = (ctx && typeof ctx.frameId === 'number') ? ctx.frameId : -1;
							const effectiveReferer = (ctx && ctx.lastReferer) ? ctx.lastReferer : (effectivePageUrl || String(videoInfo.url || ''));
							upsertHlsJob(clientId, { tabId: effectiveTabId, filename, title: rawTitle });
							sendDownloadManagerProgress(effectiveTabId, clientId, filename, 0, 0, 0, 'Preparing download...');
							try {
								if (effectivePageUrl) registerHlsContext(String(url), effectivePageUrl, effectiveTabId, effectiveReferer, effectiveFrameId);
							} catch (_) { /* ignore */ }
							try {
								if (effectivePageUrl) await ensureCorsRulesForOrigin(String(url), effectivePageUrl, effectiveReferer);
							} catch (_) { /* ignore */ }

							try {
								chrome.runtime.sendMessage({
									type: 'OFFSCREEN_PROCESS_HLS',
									url: String(url),
									filename,
									title: rawTitle,
									pageUrl: effectivePageUrl || String(videoInfo.url || ''),
									clientId,
									tabId: effectiveTabId,
									referer: effectiveReferer,
									frameId: effectiveFrameId
								}, (reply) => {
									settleHlsJobOnOffscreenReply(clientId, reply, chrome.runtime.lastError);
								});
							} catch (err) {
								const msg = err?.message || String(err);
								upsertHlsJob(clientId, { status: 'error', error: msg });
								sendResponse({ success: false, error: msg });
								return;
							}

							sendResponse({
								success: true,
								downloadId: clientId,
								isHLS: true,
								result: { downloadId: clientId, isHLS: true }
							});
							return;
						}

						const downloadId = await chrome.downloads.download({ url: String(url), filename, saveAs: true });
						try {
							if (typeof downloadId === 'number' && downloadId >= 0) {
								chromeDownloadJobs.set(downloadId, { tabId, filename, startedAt: Date.now() });
								sendDownloadManagerProgress(tabId, String(downloadId), filename, 0, 0, 0, 'Download started...');
							}
						} catch (_) { /* ignore */ }
						sendResponse({
							success: true,
							downloadId,
							isHLS: !!isHls,
							result: { downloadId, isHLS: !!isHls }
						});
					} catch (e) {
						sendResponse({ success: false, error: e?.message || String(e) });
					}
				})();
			}, message, videoInfo, selected);
			return true;
		}

		if (action === 'cancelDownload') {
			const rawId = message.downloadId;
			const tabId = (sender && sender.tab && typeof sender.tab.id === 'number') ? sender.tab.id : -1;

			const cancelStatus = async (downloadIdStr, filename) => {
				try {
					sendDownloadManagerProgress(tabId, downloadIdStr, filename || 'video.mp4', 0, 0, 0, 'Download cancelled');
				} catch (_) { /* ignore */ }
			};

			(async () => {
				try {
					// Numeric Chrome download id
					const numericId = (typeof rawId === 'number') ? rawId : (/^\d+$/.test(String(rawId || '')) ? Number(String(rawId)) : null);
					if (typeof numericId === 'number' && Number.isFinite(numericId)) {
						const meta = chromeDownloadJobs.get(numericId);
						const saveClientId = offscreenNativeSaves.get(numericId);
						const saveRec = saveClientId ? offscreenSaveAdmissions.get(saveClientId) : null;
						if (saveRec) saveRec.cancelled = true;
						try { await chrome.downloads.cancel(numericId); } catch (_) { /* ignore */ }
						if (meta) chromeDownloadJobs.delete(numericId);
						await cancelStatus(String(numericId), meta?.filename);
						sendResponse({ success: true });
						return;
					}

					// HLS clientId string
					const clientId = rawId ? String(rawId) : '';
					/* trial:cancel */ if (trialReservationTracker && clientId) void trialReservationTracker.settleApp(clientId, 'cancelled');
					const entry = clientId ? hlsJobs.get(clientId) : null;
					const hasSaveSlot = !!clientId && offscreenSaveAdmissions.has(clientId);
					const saveNativeId = hasSaveSlot ? cancelOffscreenSave(clientId) : null;
					const nativeToCancel = hasSaveSlot ? saveNativeId : ((entry && typeof entry.downloadId === 'number') ? entry.downloadId : null);
					if (typeof nativeToCancel === 'number') {
						try { await chrome.downloads.cancel(nativeToCancel); } catch (_) { /* ignore */ }
					}
					if (clientId) upsertHlsJob(clientId, { status: 'error', error: 'cancelled', progress: 0, phase: 'cancelled' });
					await cancelStatus(clientId || 'unknown', entry?.filename);
					sendResponse({ success: true });
				} catch (e) {
					sendResponse({ success: false, error: e?.message || String(e) });
				}
			})();
			return true;
		}

		if (action === 'getDownloadProgress') {
			const downloadId = message.downloadId;
			if (typeof downloadId === 'number') {
				try {
					chrome.downloads.search({ id: downloadId }, (items) => {
						const item = items && items[0] ? items[0] : null;
						sendResponse({
							success: true,
							progress: {
								status: item?.state || 'unknown',
								bytesReceived: item?.bytesReceived,
								totalBytes: item?.totalBytes
							}
						});
					});
					return true;
				} catch (e) {
					sendResponse({ success: false, error: e?.message || String(e) });
					return false;
				}
			}
			// HLS jobs use a string downloadId (clientId). Return stored progress so the popup can render.
			if (typeof downloadId === 'string' && downloadId) {
				const entry = hlsJobs.get(downloadId);
				if (entry) {
					sendResponse({
						success: true,
						progress: {
							status: entry.status || 'in_progress',
							progress: typeof entry.progress === 'number' ? entry.progress : undefined,
							segmentIndex: typeof entry.segmentIndex === 'number' ? entry.segmentIndex : undefined,
							totalSegments: typeof entry.totalSegments === 'number' ? entry.totalSegments : undefined,
							error: entry.error || undefined,
							phase: entry.phase || undefined
						}
					});
					return false;
				}
			}
			// Unknown/non-numeric ids still need a truthy progress object so the popup keeps polling.
			sendResponse({ success: true, progress: { status: 'in_progress' } });
			return false;
		}
	} catch (err) {
		try { sendResponse({ success: false, error: err?.message || String(err) }); } catch (_) {}
		return false;
	}

	if (message.type === 'VDP_MEDIA_UPDATED') {
		if (typeof message.tabId === 'number') {
			broadcastMediaCatalogUpdate(message.tabId, message.reason || 'network');
		}
		if (typeof sendResponse === 'function') sendResponse({ ok: true });
		return false;
	}

    if (message.type === 'LOG_MIRROR') {
        try {
            const level = String(message.level || 'debug').toLowerCase();
            const prefix = message.prefix || LOG_PREFIX;
            const args = Array.isArray(message.args) ? message.args : [];
            const pageUrl = message.pageUrl || '';
            const ts = message.ts;
            const preview = (() => {
                try {
                    const parts = args.map((a) => {
                        if (a == null) return 'null';
                        if (typeof a === 'string') return a;
                        if (typeof a === 'number' || typeof a === 'boolean') return String(a);
                        try { return JSON.stringify(a); } catch (_) { return '[unserializable]'; }
                    });
                    return parts.join(' | ');
                } catch (_) { return '[mirror-args]'; }
            })();
            const line = `${prefix} [mirror] ${preview} (page=${pageUrl})`;
            if (bgLogger && typeof bgLogger[level] === 'function') bgLogger[level](line);
            else logDebug(`mirror(${level}) ${line}`);
        }
        catch (err) {
            logDebug('LOG_MIRROR handling failed', { error: err?.message || String(err) });
        }
        if (typeof sendResponse === 'function') sendResponse({ ok: true });
        return false;
    }

	// Track the downloadId for HLS jobs so we can emit a
	// completion event once Chrome finishes saving the file.
	if (message.type === 'HLS_DONE') {
		/* trial:HLS_DONE */ if (trialReservationTracker && message.clientId) void trialReservationTracker.settleApp(message.clientId, 'saved', message.downloadId);
		try {
			// Update popup-polled job state (we mark as "saving" until Chrome reports complete).
			if (message.clientId) {
				upsertHlsJob(message.clientId, {
					status: 'saving',
					progress: 100,
					phase: 'saving',
					downloadId: (typeof message.downloadId === 'number') ? message.downloadId : undefined
				});
				try {
					const entry = hlsJobs.get(message.clientId);
					sendDownloadManagerProgress(entry?.tabId, message.clientId, entry?.filename || message.filename || 'video.mp4', 0, 0, 100, 'Saving file...');
				} catch (_) { /* ignore */ }
			}
			if (typeof message.downloadId === 'number') {
				// Lazily create the map on first use to avoid polluting global scope.
				if (typeof globalThis.__vdpDownloadMap === 'undefined') {
					globalThis.__vdpDownloadMap = new Map();
				}
				globalThis.__vdpDownloadMap.set(message.downloadId, { clientId: message.clientId, filename: message.filename });
			}
			// Remember this clientId as completed to suppress late HLS_ERROR or fallback
			if (message.clientId) {
				completedClientIds.add(message.clientId);
				// Auto-expire marker after a minute to avoid unbounded growth
				setTimeout(() => { try { completedClientIds.delete(message.clientId); } catch (_) {} }, 60000);
			}
		} catch (_) { /* ignore */ }
		// Also allow other listeners (like popup) to handle this message.
		if (typeof sendResponse === 'function') sendResponse({ ok: true });
		return false;
	}
	if (message.type === 'HLS_PROGRESS') {
		try {
			const clientId = message.clientId;
			if (clientId && !isSettledHlsJob(clientId)) {
				let progress = null;
				let segmentIndex = null;
				let totalSegments = null;
				const phase = message.phase || 'fetch';
				if (typeof message.fetched === 'number') segmentIndex = message.fetched;
				if (typeof message.total === 'number') totalSegments = message.total;
				if (typeof segmentIndex === 'number' && typeof totalSegments === 'number' && totalSegments > 0) {
					progress = Math.round(Math.max(0, Math.min(100, (segmentIndex / totalSegments) * 100)));
				} else if (typeof message.progress === 'number') {
					// Some phases report fractional progress
					progress = Math.round(Math.max(0, Math.min(100, message.progress * 100)));
				}
				upsertHlsJob(clientId, {
					status: 'in_progress',
					phase,
					progress: typeof progress === 'number' ? progress : undefined,
					segmentIndex: typeof segmentIndex === 'number' ? segmentIndex : undefined,
					totalSegments: typeof totalSegments === 'number' ? totalSegments : undefined
				});
				try {
					const entry = hlsJobs.get(clientId);
					const tabId = entry?.tabId;
					const filename = entry?.filename || 'video.mp4';
					const baseStatus = phase === 'transmux'
						? 'Processing video...'
						: (phase === 'hydrate' ? 'Preparing segments...'
							: (phase === 'fetch' ? 'Downloading segments...' : 'Downloading...'));
					const segText = (typeof segmentIndex === 'number' && typeof totalSegments === 'number' && totalSegments > 0)
						? ` (${segmentIndex}/${totalSegments} segments)`
						: '';
					// Keep downloaded/total at 0 so the UI doesn't format segment counts as bytes.
					sendDownloadManagerProgress(tabId, clientId, filename, 0, 0, typeof progress === 'number' ? progress : 0, `${baseStatus}${segText}`);
				} catch (_) { /* ignore */ }
			}
		} catch (_) { /* ignore */ }
		return false;
	}
	if (message.type === 'HLS_ERROR') {
		/* trial:HLS_ERROR */ if (trialReservationTracker && message.clientId) void trialReservationTracker.settleApp(message.clientId, 'failed', undefined, hlsTrialErrorCode(message.errorCode));
		try {
			const clientId = message.clientId;
			// A failed offscreen job clears its unused save slot (in-flight or submitted saves are left to native state).
			const fromOffscreen = !!sender && sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL('offscreen-hls.html');
			const saveRec = (fromOffscreen && typeof clientId === 'string') ? offscreenSaveAdmissions.get(clientId) : null;
			if (saveRec && (saveRec.phase === 'admitted' || saveRec.phase === 'cancelled')) offscreenSaveAdmissions.delete(clientId);
			if (clientId) {
				const errorText = hlsFailureText(clientId, message.error || 'Download failed', message.errorCode);
				upsertHlsJob(clientId, { status: 'error', error: errorText });
				try {
					const entry = hlsJobs.get(clientId);
					sendDownloadManagerProgress(entry?.tabId, clientId, entry?.filename || 'video.mp4', 0, 0, 0, `Download failed: ${errorText}`.trim());
				} catch (_) { /* ignore */ }
			}
		} catch (_) { /* ignore */ }
		return false;
	}
	if (message.type === 'HLS_SAVED') {
		try {
			const clientId = message.clientId;
			if (clientId) {
				upsertHlsJob(clientId, { status: 'complete', progress: 100, phase: 'complete' });
				try {
					const entry = hlsJobs.get(clientId);
					sendDownloadManagerProgress(entry?.tabId, clientId, entry?.filename || message.filename || 'video.mp4', 0, 0, 100, 'Download complete!');
				} catch (_) { /* ignore */ }
			}
		} catch (_) { /* ignore */ }
		return false;
	}
	if (message.type === 'OFFSCREEN_LOG') {
		try {
			const payload = message.payload;
            let extra = '';
            if (payload && typeof payload === 'object') {
                if (payload.error) extra += ` err=${String(payload.error)}`;
                try { extra += ` data=${JSON.stringify(payload).slice(0,400)}`; } catch (_) {}
            } else if (payload) {
                extra += ` ${String(payload)}`;
            }
            logDebug(`offscreen: ${message.message}${extra}`);
        } catch (_) {
            logDebug(`offscreen: ${message.message}`);
        }
        if (typeof sendResponse === 'function') sendResponse({ ok: true });
        return false;
    }
	if (message.type === 'DOWNLOAD_HELPER_REQUEST') {
		const entry = pendingDownloadBuffers.get(message.token);
		if (!entry) {
			sendResponse({ success: false, error: 'download token not found' });
			return false;
		}
		pendingDownloadBuffers.delete(message.token);
		logDebug('background: helper request served', { token: message.token, byteLength: entry.arrayBuffer ? entry.arrayBuffer.byteLength : 0 });
		sendResponse({ success: true, arrayBuffer: entry.arrayBuffer, mimeType: entry.mimeType, filename: entry.filename });
		return true;
	}
	if (message.type === 'HLS_PAGE_FETCH') {
		const tabId = (typeof message.tabId === 'number') ? message.tabId : -1;
		const requestId = message.requestId;
		if (tabId < 0 || !message.url || !requestId) {
			sendResponse({ success: false, error: 'Invalid page fetch payload' });
			return false;
		}
		(async () => {
			try {
				const hintedPageUrl = message.options && message.options.referrer ? message.options.referrer : (message.options && message.options.pageUrl ? message.options.pageUrl : message.pageUrl);
				const frameId = (typeof message.frameId === 'number') ? message.frameId : -1;
				if (hintedPageUrl)
					registerHlsContext(message.url, hintedPageUrl, tabId, hintedPageUrl, frameId);
				await ensurePageBridge(tabId, frameId);
				await ensureContentScriptReady(tabId, frameId);
				const sendOptions = {};
				if (frameId >= 0) sendOptions.frameId = frameId;
				chrome.tabs.sendMessage(tabId, { type: 'VDP_HLS_PAGE_FETCH', requestId, url: message.url, options: message.options || {} }, sendOptions, (response) => {
					if (chrome.runtime.lastError) {
						sendResponse({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					if (!response) {
						sendResponse({ success: false, error: 'No response from page bridge' });
						return;
					}
					sendResponse(response);
				});
			} catch (err) {
				sendResponse({ success: false, error: err?.message || String(err) });
			}
		})();
		return true;
	}
	if (message.type === 'HLS_FRAME_READY') {
		try {
			const contextTabId = (typeof message.tabId === 'number') ? message.tabId : ((sender && sender.tab && typeof sender.tab.id === 'number') ? sender.tab.id : -1);
			const frameId = (typeof sender?.frameId === 'number') ? sender.frameId : (typeof message.frameId === 'number' ? message.frameId : -1);
			const pageUrl = (typeof message.pageUrl === 'string' && message.pageUrl) ? message.pageUrl : (sender && typeof sender.url === 'string' ? sender.url : null);
			if (contextTabId >= 0 && pageUrl) {
				const injectionKey = `${contextTabId}:${frameId >= 0 ? frameId : 'all'}`;
				injectedContentTargets.add(injectionKey);
				registerHlsContext(pageUrl, pageUrl, contextTabId, pageUrl, frameId);
				const origins = Array.isArray(message.origins) && message.origins.length ? message.origins : [pageUrl];
				for (const origin of origins) {
					registerHlsOrigin(origin, pageUrl, contextTabId, pageUrl, frameId);
				}
			}
		} catch (err) {
			logDebug('HLS_FRAME_READY failed', { error: err?.message || String(err) });
		}
		if (typeof sendResponse === 'function') sendResponse({ ok: true });
		return false;
	}
	if (message.type === 'HLS_REGISTER_CONTEXT') {
		try {
			const pageUrl = message.pageUrl || null;
			const contextTabId = (typeof message.tabId === 'number') ? message.tabId : -1;
			const frameId = (typeof message.frameId === 'number') ? message.frameId : -1;
			if (!pageUrl)
				return;
			if (Array.isArray(message.urls)) {
				for (const item of message.urls) {
					registerHlsContext(item, pageUrl, contextTabId, pageUrl, frameId);
					ensureCorsRulesForOrigin(item, pageUrl, pageUrl).catch((err) => logDebug('ensureCorsRulesForOrigin url failed', { error: err?.message || String(err), item }));
				}
			}
			if (Array.isArray(message.origins)) {
				for (const origin of message.origins) {
					registerHlsOrigin(origin, pageUrl, contextTabId, pageUrl, frameId);
					ensureCorsRulesForOrigin(origin, pageUrl, pageUrl).catch((err) => logDebug('ensureCorsRulesForOrigin origin failed', { error: err?.message || String(err), origin }));
				}
			}
		} catch (err) {
			logDebug('HLS_REGISTER_CONTEXT failed', { error: err?.message || String(err) });
		}
		return;
	}
	if (message.type === 'OFFSCREEN_HLS_SAVE') {
		const clientId = typeof message.clientId === 'string' ? message.clientId : '';
		const rec = clientId ? offscreenSaveAdmissions.get(clientId) : null;
		const fromOffscreen = !!sender && sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL('offscreen-hls.html');
		const blobUrl = typeof message.blobUrl === 'string' ? message.blobUrl : '';
		const filename = (typeof message.filename === 'string' && message.filename) ? message.filename : 'video.mp4';
		if (!fromOffscreen || !rec || rec.phase !== 'admitted' || !blobUrl.startsWith('blob:' + chrome.runtime.getURL(''))) {
			const cancelled = fromOffscreen && rec && rec.phase === 'cancelled';
			sendResponse({ success: false, rejected: true, error: cancelled ? 'Download cancelled' : 'Unowned save request.' });
			return false;
		}
		rec.phase = 'submitting';
		rec.blobUrl = blobUrl;
		(async () => {
			let downloadId;
			try {
				downloadId = await chrome.downloads.download({ url: blobUrl, filename, saveAs: true });
			} catch (error) {
				// Ambiguous acknowledgement: never retried; the offscreen document keeps the blob alive.
				rec.phase = 'uncertain';
				sendResponse({ success: false, error: error?.message || 'Download failed' });
				return;
			}
			if (typeof downloadId !== 'number') {
				rec.phase = 'uncertain';
				sendResponse({ success: false, error: 'Download was not accepted' });
				return;
			}
			rec.phase = 'submitted';
			rec.nativeId = downloadId;
			offscreenNativeSaves.set(downloadId, clientId);
			if (rec.cancelled) {
				// Cancelled while the native submission was in flight: cancel the now-known native id once.
				try { await chrome.downloads.cancel(downloadId); } catch (_) { /* ignore */ }
				sendResponse({ success: false, cancelled: true, error: 'Download cancelled' });
			} else {
				sendResponse({ success: true, downloadId });
			}
			// A terminal state reached before the id was registered is picked up here (onChanged-before-ack race).
			try {
				const items = await chrome.downloads.search({ id: downloadId });
				const item = items && items[0];
				if (item && (item.state === 'complete' || item.state === 'interrupted')) finishOffscreenSave(downloadId);
			} catch (_) { /* ignore */ }
		})();
		return true;
	}
	if (message.type === 'HLS_CONTENT_ERROR') {
		const { clientId, error } = message;
		if (clientId) {
			// If we already finished this client, suppress fallback and error noise
			if (completedClientIds.has(clientId)) {
				logDebug('HLS_CONTENT_ERROR: suppressing fallback (already completed)', { clientId });
				return false;
			}
			// Suppress fallback for a benign finalize race
			if (error && /Unknown or missing clientId/i.test(String(error))) {
				logDebug('HLS_CONTENT_ERROR: suppressing fallback (benign finalize race)', { clientId });
				return false;
			}
			// A DRM-protected stream fails the same way in the service worker: stop here instead of falling back.
			if (hlsTrialErrorCode(message.errorCode)) {
				const meta = cleanupContentDownload(clientId);
				if (trialReservationTracker) void trialReservationTracker.settleApp(clientId, 'failed', undefined, 'drm_protected');
				const errorText = hlsFailureText(clientId, error, message.errorCode);
				upsertHlsJob(clientId, { status: 'error', error: errorText, phase: 'failed' });
				try {
					const entry = hlsJobs.get(clientId);
					sendDownloadManagerProgress(entry?.tabId ?? meta?.tabId, clientId, entry?.filename || meta?.filename || 'video.mp4', 0, 0, 0, `Download failed: ${errorText}`);
				} catch (_) { /* ignore */ }
				return false;
			}
			const meta = cleanupContentDownload(clientId);
			if (meta && meta.url) {
				logDebug('HLS_CONTENT_ERROR: falling back to service worker fetch', { clientId, error: error || null });
				(async () => {
					const fallbackKey = meta.downloadKey || `${meta.filename}:${meta.url}`;
					if (fallbackKey) activeStreamDownloads.set(fallbackKey, true);
					try {
						await downloadStreamAsMp4({ url: meta.url, filename: meta.filename, title: meta.title, pageUrl: meta.pageUrl, clientId, tabId: meta.tabId, frameId: meta.frameId });
					} catch (err2) {
						logDebug('HLS_CONTENT_ERROR fallback failed', { error: err2?.message || String(err2) });
						try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId, error: err2?.message || 'Stream download failed' }); } catch (_) {}
					} finally {
						if (fallbackKey) activeStreamDownloads.delete(fallbackKey);
					}
				})();
			} else {
				try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId, error: error || 'Content fetch failed' }); } catch (_) {}
			}
		}
		return false;
	}
	if (message.type === 'HLS_CONTENT_PROGRESS') {
		try {
			const progressPayload = {
				type: 'HLS_PROGRESS',
				clientId: message.clientId,
				phase: message.phase || 'fetch',
				fetched: message.fetched,
				total: message.total,
				message: message.message || undefined
			};
			chrome.runtime.sendMessage(progressPayload);
		} catch (_) {}
		return false;
	}
	if (message.type === 'HLS_CONTENT_TRANSMUX_REQUEST') {
		(async () => {
			try {
				await ensureOffscreen();
				chrome.runtime.sendMessage({
					type: 'OFFSCREEN_TRANSMUX_AND_DOWNLOAD',
					clientId: message.clientId,
					storagePrefix: message.storagePrefix,
					segmentMetadata: message.segmentMetadata,
					totalDuration: message.totalDuration,
					codecInfo: message.codecInfo,
					filename: message.filename
				}, (response) => {
					if (chrome.runtime.lastError) {
						sendResponse({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					sendResponse(response || { success: false, error: 'No response from offscreen' });
				});
			} catch (err) {
				sendResponse({ success: false, error: err?.message || String(err) });
			}
		})();
		return true;
	}
	if (message.type === 'OFFSCREEN_PROCESS_SEGMENT_DATA') {
		(async () => {
			try {
				await ensureOffscreen();
				chrome.runtime.sendMessage({ ...message, relayed: true }, (response) => {
					if (chrome.runtime.lastError) {
						logDebug('offscreen forward failed (PROCESS_SEGMENT_DATA)', { error: chrome.runtime.lastError.message });
						sendResponse({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					sendResponse(response || { success: false, error: 'No response from offscreen' });
				});
			} catch (err) {
				sendResponse({ success: false, error: err?.message || String(err) });
			}
		})();
		return true;
	}
	if (message.type === 'OFFSCREEN_SEGMENT_PIPELINE_INIT' || message.type === 'OFFSCREEN_SEGMENT_PIPELINE_APPEND' || message.type === 'OFFSCREEN_SEGMENT_PIPELINE_FINALIZE') {
		(async () => {
			try {
				await ensureOffscreen();
				if (message.type === 'OFFSCREEN_SEGMENT_PIPELINE_APPEND') {
					try {
								const count = Array.isArray(message.segments) ? message.segments.length : 0;
								const first = count ? (message.segments[0] || null) : null;
								const second = count > 1 ? (message.segments[1] || null) : null;
								const raw1 = first && (first.buffer ?? first.data ?? first);
								const raw2 = second && (second.buffer ?? second.data ?? second);
								const shape1 = describeValueShape(raw1);
								const shape2 = raw2 ? describeValueShape(raw2) : null;
								logDebug(`pipeline append relay diag clientId=${message.clientId || 'n/a'} count=${count} first.kind=${shape1.kind} first.byteLength=${shape1.byteLength}${shape1.keys ? ' first.keys=' + JSON.stringify(shape1.keys).slice(0,120) : ''}${shape2 ? ` second.kind=${shape2.kind} second.byteLength=${shape2.byteLength}` : ''}`);
					} catch (_) { /* ignore diag */ }
				}
				chrome.runtime.sendMessage({ ...message, relayed: true }, (response) => {
					if (chrome.runtime.lastError) {
						logDebug('offscreen forward failed (PIPELINE)', { type: message.type, error: chrome.runtime.lastError.message });
						sendResponse({ success: false, error: chrome.runtime.lastError.message });
						return;
					}
					sendResponse(response || { success: false, error: 'No response from offscreen' });
				});
			} catch (err) {
				sendResponse({ success: false, error: err?.message || String(err) });
			}
		})();
		return true;
	}
	if (message.type === 'HLS_CONTENT_COMPLETE') {
		const { clientId, filename, totalBytes } = message;
		if (clientId)
			cleanupContentDownload(clientId);
		try {
			chrome.runtime.sendMessage({
				type: 'HLS_PROGRESS',
				clientId,
				phase: 'complete',
				filename,
				totalBytes: typeof totalBytes === 'number' ? totalBytes : undefined
			});
		} catch (_) { /* ignore */ }
		if (typeof sendResponse === 'function') sendResponse({ ok: true });
		return false;
	}
	return false;
});

if (ENABLE_STARTPAGE) {
	chrome.runtime.onMessage.addListener(L64B.startpage.onMessage);
}
// Only listen for potentially relevant types to reduce noise
chrome.webRequest.onHeadersReceived.addListener(vdl.checkObject,
    {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest", "media"]
    }, ["responseHeaders"]);

chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
	try {
		if (!details || !details.url || !HLS_MANIFEST_REGEX.test(details.url))
			return;
		const initiator = details.initiator || details.documentUrl || details.originUrl || null;
		const headers = details.requestHeaders || [];
		const lc = (name) => name && name.toLowerCase();
		const refererHeader = headers.find((h) => lc(h.name) === 'referer') || null;
		const originHeader = headers.find((h) => lc(h.name) === 'origin') || null;
		const cookieHeader = headers.find((h) => lc(h.name) === 'cookie') || null;
        const fromExtension = initiator ? initiator.startsWith(`chrome-extension://${chrome.runtime.id}`) : false;
        const ctx = findHlsContext(details.url);
        const contextPageUrl = ctx?.pageUrl || null;
        if (!fromExtension && refererHeader && refererHeader.value)
            registerHlsContext(details.url, refererHeader.value, details.tabId, refererHeader.value, details.frameId);
        if (!fromExtension && !refererHeader && initiator && initiator !== 'null')
            registerHlsContext(details.url, initiator, details.tabId, initiator, details.frameId);
        if (fromExtension && contextPageUrl)
            registerHlsContext(details.url, contextPageUrl, details.tabId, ctx?.lastReferer || contextPageUrl, ctx?.frameId);
		logDebug('onBeforeSendHeaders: manifest request', {
			url: details.url,
			initiator,
			referer: refererHeader ? refererHeader.value : null,
			origin: originHeader ? originHeader.value : null,
			cookieLength: cookieHeader && typeof cookieHeader.value === 'string' ? cookieHeader.value.length : 0,
			type: details.type,
			fromExtension,
			tabId: details.tabId,
			requestId: details.requestId,
			contextPageUrl
		});
	} catch (err) {
		logDebug('onBeforeSendHeaders: diagnostics failed', { error: err?.message || String(err) });
	}
}, {
	urls: ["<all_urls>"],
	types: ["xmlhttprequest", "media"]
}, ["requestHeaders", "extraHeaders"]);

chrome.tabs.onRemoved.addListener((tabId) => {
	pageBridgeInjectedTabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
	if (changeInfo && changeInfo.status === 'loading') {
		pageBridgeInjectedTabs.delete(tabId);
	}
});

// Emit an event to the UI when a tracked download actually completes
try {
    chrome.downloads.onChanged.addListener((delta) => {
        try {
			// Background-owned offscreen saves: native terminal state releases the retained blob.
			try {
				const terminal = delta && delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted');
				if (terminal && offscreenNativeSaves.has(delta.id)) finishOffscreenSave(delta.id);
			} catch (_) { /* ignore */ }
			// Direct Chrome downloads started via popup
			try {
				const meta = chromeDownloadJobs.get(delta.id);
				if (meta) {
					chrome.downloads.search({ id: delta.id }, (items) => {
						try {
							const item = items && items[0] ? items[0] : null;
							if (!item) return;
							const received = typeof item.bytesReceived === 'number' ? item.bytesReceived : 0;
							const total = typeof item.totalBytes === 'number' ? item.totalBytes : 0;
							const pct = total > 0 ? Math.round(Math.max(0, Math.min(100, (received / total) * 100))) : 0;
							let status = 'Downloading...';
							if (item.state === 'complete') status = 'Download complete!';
							else if (item.state === 'interrupted') status = 'Download interrupted';
							sendDownloadManagerProgress(meta.tabId, String(delta.id), meta.filename || 'video.mp4', received, total, pct, status);
							if (item.state === 'complete' || item.state === 'interrupted') {
								chromeDownloadJobs.delete(delta.id);
							}
						} catch (_) { /* ignore */ }
					});
				}
			} catch (_) { /* ignore */ }

			// HLS jobs: completion is tied to the final Chrome downloads save.
            const map = globalThis.__vdpDownloadMap;
            if (!map || !map.size) return;
            const entry = map.get(delta.id);
            if (!entry) return;
            if (delta.state && delta.state.current === 'complete') {
                // Inform any open popup/sidepanel/content UI to reset the UI for this clientId
                try { chrome.runtime.sendMessage({ type: 'HLS_SAVED', clientId: entry.clientId, filename: entry.filename, downloadId: delta.id }); } catch (_) {}
                map.delete(delta.id);
            } else if (delta.state && delta.state.current === 'interrupted') {
                const error = (delta.error && delta.error.current) ? String(delta.error.current) : 'Download interrupted';
                try { chrome.runtime.sendMessage({ type: 'HLS_ERROR', clientId: entry.clientId, error, downloadId: delta.id }); } catch (_) {}
                map.delete(delta.id);
            }
        } catch (_) { /* ignore */ }
    });
} catch (_) { /* downloads API may be unavailable in some contexts */ }
async function ensurePageBridge(tabId, frameId = -1) {
	if (typeof tabId !== 'number' || tabId < 0)
		return false;
	const key = `${tabId}:${frameId >= 0 ? frameId : 'all'}`;
	if (pageBridgeInjectedFrames.has(key))
		return true;
	try {
		const target = frameId >= 0 ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true };
		await chrome.scripting.executeScript({
			target,
			files: ['page-bridge.js'],
			world: chrome.scripting.ExecutionWorld ? chrome.scripting.ExecutionWorld.MAIN : 'MAIN'
		});
		pageBridgeInjectedFrames.add(key);
		if (frameId < 0) pageBridgeInjectedTabs.add(tabId);
		logDebug('ensurePageBridge: injected bridge into tab', { tabId, frameId });
		return true;
	} catch (err) {
		logDebug('ensurePageBridge: injection failed', { tabId, frameId, error: err?.message || String(err) });
		return false;
	}
}

async function ensureContentScriptReady(tabId, frameId = -1, maxAttempts = 6) {
	if (typeof tabId !== 'number' || tabId < 0)
		return false;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const response = await new Promise((resolve) => {
			try {
				const options = {};
				if (typeof frameId === 'number' && frameId >= 0)
					options.frameId = frameId;
				chrome.tabs.sendMessage(tabId, { type: 'VDP_HLS_PING' }, options, (res) => {
					if (chrome.runtime.lastError) {
						resolve(null);
						return;
					}
					resolve(res || { success: true });
				});
			} catch (_) {
				resolve(null);
			}
		});
		if (response && response.success)
			return true;
		await new Promise((resolve) => setTimeout(resolve, 120 + attempt * 80));
	}
	return false;
}
