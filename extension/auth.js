// auth.js - SERP OTP + entitlements (classic script, importScripts-friendly)
// Reads endpoints and entitlement from global SiteConfig (see site-config.js).
//
// Important: this file must NOT use ESM `import`/`export`, because MV3 service
// workers load it via `importScripts()` in `background.js`.

// Hand port (2026-10-24) of the access / support-context part of
// scripts/access-trial-port/auth.template.js into this classic (importScripts) auth.js:
// 72 h unknown-state grace (no trial is consumed while access is unknown), appVersion on
// /auth/token, getSupportContext / getSignedInState / signOut (see
// docs/plans/active/2026-10-24-access-trial-support-context-port.md). Not overwritten by the port.
// Second hand port (2026-10-26, docs/plans/active/2026-10-26-weekly-trial-fleet.md): reservation
// client (reserve / commit / release / heartbeat, used when background.js passes reservation: true
// through trial-reservation.classic.js), weekly allowance and reset-day messages, no-PII funnel
// events, and the server's OTP resend wait.
(function initAuth() {
  const authSiteName = (globalThis.SiteConfig && globalThis.SiteConfig.SITE_NAME) || 'Extension';

  const _logger = (() => {
    try {
      const l = globalThis.VDPLogger;
      if (l && typeof l === 'object') {
        return {
          log: (...args) => (l.info ? l.info(...args) : console.log(...args)),
          warn: (...args) => (l.warn ? l.warn(...args) : console.warn(...args)),
          error: (...args) => (l.error ? l.error(...args) : console.error(...args)),
        };
      }
    } catch {}
    return { log: () => {}, warn: () => {}, error: () => {} };
  })();

  const AUTH_CONFIG = {
    baseUrl: (globalThis.SiteConfig && globalThis.SiteConfig.AUTH_BASE_URL) || 'https://auth.serp.co',
    entitlementName:
      (globalThis.SiteConfig && globalThis.SiteConfig.AUTH_ENTITLEMENT) || 'serp-video-downloader',
    storagePrefix: (globalThis.SiteConfig && globalThis.SiteConfig.AUTH_STORAGE_PREFIX) || 'auth',
    // A sign-in or token request that stalls must fail visibly instead of leaving the popup on
    // "Verifying code..." until the customer closes it and the accepted code is lost.
    requestTimeoutMs: Number(globalThis.SiteConfig && globalThis.SiteConfig.AUTH_REQUEST_TIMEOUT_MS) || 20000,
  };

  // auth telemetry helpers (local buffer + runtime relay)
  const AUTH_TELEMETRY_STORAGE_KEY = `telemetry:auth:${AUTH_CONFIG.storagePrefix}`;
  const AUTH_TELEMETRY_LIMIT = 300;
  const AUTH_TELEMETRY_PATH = '/telemetry/auth';

  // Owner decision (2026-10-24): keep the last confirmed paid state this long when SERP Auth
  // cannot be reached. Change only with owner approval.
  const ACCESS_UNKNOWN_GRACE_MS = 72 * 60 * 60 * 1000;
  const ACCESS_UNKNOWN_MESSAGE = "Can't reach SERP to confirm your access \u2014 retrying. Please try again in a moment.";
  const ACCESS_DIAGNOSTICS_KEY = `${AUTH_CONFIG.storagePrefix}:accessDiagnostics`;
  let lastRefreshFailure = null;

  function sanitizeErrorCode(value) {
    const code = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_').slice(0, 40);
    return code || null;
  }

  // transient (network, timeout, 408, 429, 5xx) | denied (other 4xx) | terminal (session gone).
  function classifyAuthFailure(error) {
    const message = error instanceof Error ? error.message : String((error && error.message) || error || '');
    const terminal = message.match(/\b(MISSING_SESSION_TOKEN|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING_EMAIL)\b/);
    if (terminal) return { kind: 'terminal', code: terminal[1] };
    if (/timed out|AbortError|aborted/i.test(message) || (error && error.name === 'AbortError')) {
      return { kind: 'transient', code: 'TIMEOUT' };
    }
    const statusMatch = message.match(/\((\d{3})\)/);
    const httpStatus = Number(error && error.status) || (statusMatch ? Number(statusMatch[1]) : 0);
    if (httpStatus) {
      if (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500) return { kind: 'transient', code: `HTTP_${httpStatus}` };
      if (httpStatus >= 400) {
        const named = message.slice(message.indexOf(')') + 1).match(/\b([A-Z][A-Z0-9_]{3,39})\b/);
        return { kind: 'denied', code: sanitizeErrorCode(named && named[1]) || `HTTP_${httpStatus}` };
      }
    }
    return { kind: 'transient', code: 'NETWORK' };
  }

  function appVersion() {
    try {
      const version = String((chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '');
      return /^[A-Za-z0-9._+-]{1,64}$/.test(version) ? version : null;
    } catch {
      return null;
    }
  }

  async function recordAccess(mode, code) {
    try {
      await chrome.storage.local.set({ [ACCESS_DIAGNOSTICS_KEY]: { mode, code: code || null, at: Date.now() } });
    } catch {}
  }

  async function readAccessDiagnostics() {
    try {
      const data = await chrome.storage.local.get(ACCESS_DIAGNOSTICS_KEY);
      return (data && data[ACCESS_DIAGNOSTICS_KEY]) || null;
    } catch {
      return null;
    }
  }

  function accessUnknownError(code) {
    const error = new Error(ACCESS_UNKNOWN_MESSAGE);
    error.code = 'ACCESS_UNKNOWN';
    error.accessErrorCode = code || 'ACCESS_UNKNOWN';
    return error;
  }

  function redactAuthTelemetryData(data) {
    if (!data || typeof data !== 'object') return data;
    const clone = { ...data };
    Object.keys(clone).forEach((key) => {
      if (/token|authorization|cookie/i.test(key)) clone[key] = '[redacted]';
    });
    return clone;
  }

  async function authTelemetryRead() {
    try {
      const res = await chrome.storage.local.get(AUTH_TELEMETRY_STORAGE_KEY);
      const entries = res && res[AUTH_TELEMETRY_STORAGE_KEY];
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  }

  async function authTelemetryWrite(entries) {
    try {
      await chrome.storage.local.set({ [AUTH_TELEMETRY_STORAGE_KEY]: entries });
    } catch {}
  }

  function authTelemetrySend(evt, data) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'TELEMETRY_LOG', evt, source: 'auth', data });
      }
    } catch {}
  }

  function authTelemetryEndpoint() {
    try {
      if (globalThis.SiteConfig && globalThis.SiteConfig.AUTH_TELEMETRY_URL) {
        return String(globalThis.SiteConfig.AUTH_TELEMETRY_URL);
      }
      const base = String(AUTH_CONFIG.baseUrl || '').replace(/\/$/, '');
      return base ? `${base}${AUTH_TELEMETRY_PATH}` : null;
    } catch {
      return null;
    }
  }

  function authShouldSendRemote(evt) {
    return String(evt || '').includes('.error') || String(evt || '').endsWith('.failed');
  }

  function authTelemetrySendRemote(evt, data) {
    const endpoint = authTelemetryEndpoint();
    if (!endpoint) return;
    try {
      fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ts: Date.now(), evt, ctx: AUTH_CONFIG.storagePrefix, data }),
        keepalive: true,
        mode: 'no-cors',
      }).catch(() => {});
    } catch {}
  }

  function authTelemetryLog(evt, data) {
    const payload = redactAuthTelemetryData({ ...data, ctx: AUTH_CONFIG.storagePrefix });
    const entry = {
      ts: Date.now(),
      evt,
      source: 'auth',
      ctx: AUTH_CONFIG.storagePrefix,
      data: payload,
    };
    authTelemetrySend(evt, payload);
    if (authShouldSendRemote(evt)) authTelemetrySendRemote(evt, payload);
    (async () => {
      const entries = await authTelemetryRead();
      entries.push(entry);
      if (entries.length > AUTH_TELEMETRY_LIMIT) {
        entries.splice(0, entries.length - AUTH_TELEMETRY_LIMIT);
      }
      await authTelemetryWrite(entries);
    })();
  }

  async function authTelemetryDump() {
    return await authTelemetryRead();
  }

  async function authTelemetryClear() {
    await authTelemetryWrite([]);
  }

  function createStorageKeys(prefix = 'auth') {
    return {
      token: `${prefix}:token`,
      entitlements: `${prefix}:entitlements`,
      expiresAt: `${prefix}:expiresAt`,
      sessionToken: `${prefix}:sessionToken`,
      deviceId: `${prefix}:deviceId`,
      lastCheck: `${prefix}:lastCheck`,
      email: `${prefix}:email`,
      // Keep activation flag global so background gating stays consistent.
      activatedFlag: 'isActivated',
    };
  }

  function decodeBase64Url(input) {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  function parseToken(token) {
    const parts = String(token || '').split('.');
    if (parts.length < 2) throw new Error('Invalid JWT');
    return {
      payload: JSON.parse(decodeBase64Url(parts[1])),
    };
  }

  function hasEntitlement(tokenOrEntitlements, name) {
    if (!name) return true;
    if (Array.isArray(tokenOrEntitlements)) return tokenOrEntitlements.includes(name);
    try {
      const payload = parseToken(tokenOrEntitlements).payload || {};
      return Array.isArray(payload.entitlements) && payload.entitlements.includes(name);
    } catch {
      return false;
    }
  }

  function isTokenFresh(expiresAt) {
    if (!expiresAt) return false;
    const expMs = Date.parse(expiresAt);
    if (Number.isNaN(expMs)) return false;
    return expMs > Date.now();
  }

  async function getOrCreateDeviceId(keys) {
    const existing = await chrome.storage.local.get(keys.deviceId);
    if (existing && existing[keys.deviceId]) return String(existing[keys.deviceId]);
    const id =
      (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' && globalThis.crypto.randomUUID()) ||
      `dev-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await chrome.storage.local.set({ [keys.deviceId]: id });
    return id;
  }

  // 2026-11-05 hand port of the OTP sign-in fix (legacy-fixup #89/#93, auth/auth-api.js) into this
  // classic auth.js: bounded Auth requests, session reuse, one sign-in per email+code.
  function getFetch(fetchImpl) {
    const fetchFn = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchFn) throw new Error('fetch is not available; provide fetchImpl');
    return (url, init = {}) => fetchWithTimeout(fetchFn, url, init);
  }

  // Every Auth request is bounded. On timeout the request is aborted and the caller gets an error
  // it can show ("timed out"), never a promise that stays pending while the popup spins.
  async function fetchWithTimeout(fetchFn, url, init) {
    const timeoutMs = Math.max(1, Number(AUTH_CONFIG.requestTimeoutMs) || 20000);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    const timedOut = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Request timed out after ${Math.round(timeoutMs / 1000) || 1}s`);
        error.code = 'AUTH_REQUEST_TIMEOUT';
        try { controller?.abort(error); } catch {}
        reject(error);
      }, timeoutMs);
    });
    try {
      return await Promise.race([fetchFn(url, controller ? { ...init, signal: controller.signal } : init), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  function sameEmail(a, b) {
    return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase() && Boolean(String(a || '').trim());
  }

  function isTerminalSessionError(message) {
    return /\b(MISSING_SESSION_TOKEN|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING_EMAIL)\b/.test(String(message || ''));
  }

  async function requestSignInOtp({ baseUrl, email, fetchImpl }) {
    const fetchFn = getFetch(fetchImpl);
    const res = await fetchFn(new URL('/api/auth/email-otp/send-verification-otp', baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, type: 'sign-in' }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`OTP request failed (${res.status}): ${text || res.statusText}`);
    }
    return res.json().catch(() => ({}));
  }

  async function signInWithOtp({ baseUrl, email, code, fetchImpl }) {
    const fetchFn = getFetch(fetchImpl);
    const res = await fetchFn(new URL('/api/auth/sign-in/email-otp', baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, otp: code }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`OTP verify failed (${res.status}): ${text || res.statusText}`);
    }
    const data = await res.json().catch(() => ({}));
    const sessionToken = data.sessionToken || data.session_token || data.token;
    if (!sessionToken) throw new Error('Missing sessionToken in response');
    return { sessionToken, raw: data };
  }

  async function exchangeSessionForToken({ baseUrl, sessionToken, deviceId, fetchImpl }) {
    if (!sessionToken) throw new Error('sessionToken is required');
    if (!deviceId) throw new Error('deviceId is required');
    const fetchFn = getFetch(fetchImpl);
    const res = await fetchFn(new URL('/auth/token', baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(appVersion() ? { sessionToken, deviceId, appVersion: appVersion() } : { sessionToken, deviceId }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Auth failed (${res.status}): ${text || res.statusText}`);
    }
    const data = await res.json().catch(() => ({}));
    const entitlements = Array.isArray(data.entitlements)
      ? data.entitlements
      : (() => {
          try {
            return parseToken(data.token).payload.entitlements || [];
          } catch {
            return [];
          }
        })();
    return {
      token: data.token || '',
      entitlements,
      expiresAt: data.expiresAt || data.expires_at || null,
      customerId: data.customerId || data.customer_id || null,
    };
  }

  async function trialStatus({ baseUrl, sessionToken, deviceId, entitlement, fetchImpl }) {
    if (!sessionToken) throw new Error('sessionToken is required');
    if (!deviceId) throw new Error('deviceId is required');
    if (!entitlement) throw new Error('entitlement is required');
    const fetchFn = getFetch(fetchImpl);
    const res = await fetchFn(new URL('/trial/status', baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionToken, deviceId, entitlement }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data?.error || `Trial status failed (${res.status})`), { status: res.status });
    }
    return data;
  }

  async function trialConsume({ baseUrl, sessionToken, deviceId, entitlement, fetchImpl }) {
    if (!sessionToken) throw new Error('sessionToken is required');
    if (!deviceId) throw new Error('deviceId is required');
    if (!entitlement) throw new Error('entitlement is required');
    const fetchFn = getFetch(fetchImpl);
    const res = await fetchFn(new URL('/trial/consume', baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionToken, deviceId, entitlement, reason: 'download-start' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data?.error || `Trial consume failed (${res.status})`), { status: res.status });
    }
    return data;
  }

  // One sign-in per email+code at a time: a double click or Enter+click shares the first request
  // instead of sending the (single-use) code twice.
  const inflightLogins = new Map();

  function login(email, code, keys) {
    const key = `${String(email || '').trim().toLowerCase()}\n${String(code || '').trim()}`;
    const existing = inflightLogins.get(key);
    if (existing) return existing;
    const attempt = loginOnce(email, code, keys).finally(() => inflightLogins.delete(key));
    inflightLogins.set(key, attempt);
    return attempt;
  }

  // Signs in again with the session this extension already holds for `email`, without a new code.
  // Returns the exchanged token, or null when there is no such session or the server does not
  // accept it (a rejected session is cleared; a transient failure keeps it for the next try).
  async function resumeStoredSession(email, keys) {
    const stored = await readStoredAuth(keys);
    if (!stored.sessionToken || !sameEmail(stored.email, email)) return null;
    const deviceId = stored.deviceId || (await getOrCreateDeviceId(keys));
    try {
      const exchanged = await exchangeSessionForToken({ baseUrl: AUTH_CONFIG.baseUrl, sessionToken: stored.sessionToken, deviceId });
      const entitled = hasEntitlement(exchanged.entitlements, AUTH_CONFIG.entitlementName);
      await chrome.storage.local.set({
        [keys.token]: exchanged.token || '',
        [keys.entitlements]: exchanged.entitlements || [],
        [keys.expiresAt]: exchanged.expiresAt || null,
        [keys.lastCheck]: Date.now(),
        ...(entitled ? { [keys.activatedFlag]: true } : {}),
      });
      authTelemetryLog('auth.session.resumed', { entitled, ctx: AUTH_CONFIG.storagePrefix });
      return { ...exchanged, deviceId, sessionToken: stored.sessionToken, raw: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isTerminalSessionError(message)) {
        await chrome.storage.local.remove([keys.sessionToken, keys.token, keys.entitlements, keys.expiresAt]);
      }
      return null;
    }
  }

  async function loginOnce(email, code, keys) {
    const deviceId = await getOrCreateDeviceId(keys);
    _logger.log('authLogin', { email, deviceId });
    authTelemetryLog('auth.verify.submit', { email, deviceId, ctx: AUTH_CONFIG.storagePrefix });

    // Already signed in as this email (an earlier code went through but the popup closed before
    // the exchange finished): use that session instead of spending another code.
    const resumed = await resumeStoredSession(email, keys);
    if (resumed && resumed.token) {
      await chrome.storage.local.set({ [keys.email]: email, [keys.deviceId]: deviceId });
      return resumed;
    }

    const { sessionToken, raw } = await signInWithOtp({
      baseUrl: AUTH_CONFIG.baseUrl,
      email,
      code,
    });

    // Always persist sessionToken/deviceId so trial can work even if /auth/token denies (no entitlement yet).
    try {
      await chrome.storage.local.set({
        [keys.sessionToken]: sessionToken,
        [keys.deviceId]: deviceId,
        [keys.email]: email,
        [keys.lastCheck]: Date.now(),
      });
    } catch {}

    let token = '';
    let entitlements = [];
    let expiresAt = null;
    try {
      const exchanged = await exchangeSessionForToken({
        baseUrl: AUTH_CONFIG.baseUrl,
        sessionToken,
        deviceId,
      });
      token = exchanged.token || '';
      entitlements = exchanged.entitlements || [];
      expiresAt = exchanged.expiresAt || null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      authTelemetryLog('auth.token.error', { email, error: message, ctx: AUTH_CONFIG.storagePrefix });
      _logger.warn('Auth token exchange failed (trial may still be available)', message);
    }

    const entitled = hasEntitlement(entitlements, AUTH_CONFIG.entitlementName);

    await chrome.storage.local.set({
      [keys.token]: token,
      [keys.entitlements]: entitlements,
      [keys.expiresAt]: expiresAt,
      [keys.sessionToken]: sessionToken,
      [keys.deviceId]: deviceId,
      [keys.lastCheck]: Date.now(),
      [keys.email]: email,
      [keys.activatedFlag]: Boolean(entitled),
    });

    authTelemetryLog('auth.storage.write', {
      hasToken: !!token,
      entitlementsCount: (entitlements || []).length,
      hasExpiresAt: !!expiresAt,
      hasSessionToken: !!sessionToken,
      deviceIdSet: !!deviceId,
      ctx: AUTH_CONFIG.storagePrefix,
    });

    return { token, entitlements, expiresAt, deviceId, sessionToken, raw };
  }

  async function readStoredAuth(keys) {
    const data = await chrome.storage.local.get([
      keys.token,
      keys.entitlements,
      keys.expiresAt,
      keys.sessionToken,
      keys.deviceId,
      keys.lastCheck,
      keys.email,
    ]);
    return {
      entitlements: data[keys.entitlements] || [],
      token: data[keys.token] || null,
      expiresAt: data[keys.expiresAt] || null,
      sessionToken: data[keys.sessionToken] || null,
      deviceId: data[keys.deviceId] || null,
      lastCheck: data[keys.lastCheck] || null,
      email: data[keys.email] || null,
    };
  }

  async function refreshWithSessionToken(keys, sessionToken, deviceId, name) {
    lastRefreshFailure = null;
    try {
      const refreshed = await exchangeSessionForToken({
        baseUrl: AUTH_CONFIG.baseUrl,
        sessionToken,
        deviceId,
      });
      const entitled = hasEntitlement(refreshed.entitlements || refreshed.token, name);
      await chrome.storage.local.set({
        [keys.token]: refreshed.token,
        [keys.entitlements]: refreshed.entitlements,
        [keys.expiresAt]: refreshed.expiresAt,
        [keys.sessionToken]: sessionToken,
        [keys.deviceId]: deviceId,
        [keys.lastCheck]: Date.now(),
        [keys.activatedFlag]: Boolean(entitled),
      });
      authTelemetryLog('auth.check.refresh', {
        name,
        ok: Boolean(entitled),
        entitlementsCount: (refreshed.entitlements || []).length,
        expiresAt: refreshed.expiresAt,
        ctx: AUTH_CONFIG.storagePrefix,
      });
      return {
        ok: Boolean(entitled),
        token: refreshed.token,
        entitlements: refreshed.entitlements,
        expiresAt: refreshed.expiresAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      authTelemetryLog('auth.check.refresh.error', { name, error: message, ctx: AUTH_CONFIG.storagePrefix });
      lastRefreshFailure = classifyAuthFailure(err);
      _logger.warn('Session refresh failed', message);
      return null;
    }
  }

  async function checkEntitlement(name, keys) {
    const stored = await readStoredAuth(keys);
    authTelemetryLog('auth.storage.read', {
      name,
      hasToken: !!stored.token,
      entitlementsCount: (stored.entitlements || []).length,
      hasSessionToken: !!stored.sessionToken,
      hasExpiresAt: !!stored.expiresAt,
      lastCheck: stored.lastCheck,
      ctx: AUTH_CONFIG.storagePrefix,
    });

    const deviceId = stored.deviceId || (await getOrCreateDeviceId(keys));

    // If we have a session token, always refresh so entitlement changes apply quickly.
    if (stored.sessionToken) {
      const refreshed = await refreshWithSessionToken(keys, stored.sessionToken, deviceId, name);
      if (refreshed) return refreshed;
    }

    const refreshFailure = stored.sessionToken ? lastRefreshFailure : null;
    const hasEnt = hasEntitlement(stored.entitlements || stored.token, name);
    const notExpired = !stored.expiresAt || isTokenFresh(stored.expiresAt);
    const stillValid = stored.token && hasEnt && notExpired;
    if (!stillValid && refreshFailure && refreshFailure.kind === 'transient') {
      // SERP Auth could not be reached: this is "unknown", never "unpaid". Keep isActivated as is.
      const lastCheck = Number(stored.lastCheck) || 0;
      const now = Date.now();
      const graceActive = Boolean(lastCheck) && now - lastCheck <= ACCESS_UNKNOWN_GRACE_MS && lastCheck - now <= 60 * 1000 &&
        hasEntitlement(stored.entitlements || [], name);
      authTelemetryLog('auth.check.unknown', { name, code: refreshFailure.code, graceActive, ctx: AUTH_CONFIG.storagePrefix });
      await recordAccess('unknown', refreshFailure.code);
      return { ok: false, unknown: true, graceActive, code: refreshFailure.code, token: null, entitlements: [], expiresAt: null };
    }
    if (stillValid) {
      await chrome.storage.local.set({ [keys.activatedFlag]: true });
      authTelemetryLog('auth.check.cached', {
        name,
        ok: true,
        entitlementsCount: (stored.entitlements || []).length,
        expiresAt: stored.expiresAt,
        ctx: AUTH_CONFIG.storagePrefix,
      });
      return { ok: true, token: stored.token, entitlements: stored.entitlements, expiresAt: stored.expiresAt };
    }

    await chrome.storage.local.set({ [keys.activatedFlag]: false });
    authTelemetryLog('auth.check.failed', {
      name,
      hasToken: !!stored.token,
      hasEnt,
      notExpired,
      reason: !stored.token ? 'missing-token' : !hasEnt ? 'missing-entitlement' : !notExpired ? 'expired' : 'unknown',
      ctx: AUTH_CONFIG.storagePrefix,
    });
    return { ok: false, token: null, entitlements: [], expiresAt: null };
  }

  async function getTrialStatus(keys) {
    const stored = await readStoredAuth(keys);
    const sessionToken = stored.sessionToken;
    if (!sessionToken) return { ok: false, remaining: 0 };
    const deviceId = stored.deviceId || (await getOrCreateDeviceId(keys));
    return trialStatus({
      baseUrl: AUTH_CONFIG.baseUrl,
      sessionToken,
      deviceId,
      entitlement: AUTH_CONFIG.entitlementName,
    });
  }

  async function consumeTrial(keys, context = {}) {
    const stored = await readStoredAuth(keys);
    const sessionToken = stored.sessionToken;
    if (!sessionToken) throw new Error('Please sign in to start your free trial.');
    const deviceId = stored.deviceId || (await getOrCreateDeviceId(keys));
    const trialContext = context && typeof context === 'object' ? context : {};
    return trialConsume({
      baseUrl: AUTH_CONFIG.baseUrl,
      sessionToken,
      deviceId,
      entitlement: AUTH_CONFIG.entitlementName,
      downloadIntentId: trialContext.downloadIntentId || trialContext.intentId || null,
      assetKey: trialContext.assetKey || null,
      operationType: trialContext.operationType || trialContext.action || null,
      metadata: trialContext.metadata || null,
    });
  }

  function registerAuthMessageListener(keys) {
    const handler = (request, _sender, sendResponse) => {
      if (request && request.type === 'auth/telemetry/dump') {
        authTelemetryDump()
          .then((events) => sendResponse && sendResponse({ ok: true, events }))
          .catch((err) => sendResponse && sendResponse({ ok: false, error: (err && err.message) || String(err) }));
        return true;
      }
      if (request && request.type === 'auth/telemetry/clear') {
        authTelemetryClear()
          .then(() => sendResponse && sendResponse({ ok: true }))
          .catch((err) => sendResponse && sendResponse({ ok: false, error: (err && err.message) || String(err) }));
        return true;
      }
      if (request && request.type === 'auth/login') {
        authTelemetryLog('auth.otp.request', { email: request.email, ctx: AUTH_CONFIG.storagePrefix });
        requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email: request.email })
          .then(() => {
            authTelemetryLog('auth.otp.sent', { email: request.email, ctx: AUTH_CONFIG.storagePrefix });
            sendResponse && sendResponse({ ok: true, step: 'code-sent' });
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            authTelemetryLog('auth.otp.error', { email: request.email, error: message, ctx: AUTH_CONFIG.storagePrefix });
            sendResponse && sendResponse({ ok: false, error: message });
          });
        return true;
      }
      if (request && request.type === 'auth/verify') {
        authTelemetryLog('auth.verify.request', { email: request.email, ctx: AUTH_CONFIG.storagePrefix });
        login(request.email, request.code, keys)
          .then((res) => {
            authTelemetryLog('auth.verify.success', {
              email: request.email,
              entitlementsCount: (res && res.entitlements ? res.entitlements.length : 0),
              hasToken: !!(res && res.token),
              hasExpiresAt: !!(res && res.expiresAt),
              ctx: AUTH_CONFIG.storagePrefix,
            });
            sendResponse && sendResponse({ ok: true, ...(res || {}) });
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            authTelemetryLog('auth.verify.error', { email: request.email, error: message, ctx: AUTH_CONFIG.storagePrefix });
            sendResponse && sendResponse({ ok: false, error: message });
          });
        return true;
      }
      if (request && request.type === 'auth/check') {
        (async () => {
          try {
            const name = request.name || AUTH_CONFIG.entitlementName;
            const paid = await checkEntitlement(name, keys);
            if (paid.ok) {
              sendResponse &&
                sendResponse({
                  ok: true,
                  token: paid.token,
                  entitlements: paid.entitlements,
                  expiresAt: paid.expiresAt,
                  mode: 'paid',
                  remaining: null,
                });
              return;
            }

            const trial = await getTrialStatus(keys);
            const remaining = Number(trial?.remaining) || 0;
            const ok = Boolean(trial?.ok) && remaining > 0;
            await chrome.storage.local.set({ [keys.activatedFlag]: ok });
            sendResponse &&
              sendResponse({
                ok,
                token: null,
                entitlements: [],
                expiresAt: null,
                mode: ok ? 'trial' : (trial?.ok ? 'trial_exhausted' : 'none'),
                remaining,
              });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            sendResponse && sendResponse({ ok: false, error: message });
          }
        })();
        return true;
      }
      return false;
    };

    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }

  const storageKeys = createStorageKeys(AUTH_CONFIG.storagePrefix);

  async function checkActivationWithTrial(keys) {
    const status = await checkActivationStatusWithTrial(keys);
    const result = { isActivated: status.isActivated, mode: status.mode, remaining: status.remaining };
    if (status.allowance) result.allowance = status.allowance;
    if (status.accessUnknown) {
      result.accessUnknown = true;
      result.graceActive = Boolean(status.graceActive);
      result.errorCode = status.errorCode || null;
    }
    return result;
  }

  function unknownStatus(stored, code, graceActive) {
    // Do not fall back to the trial UI or the OTP screen: access simply cannot be confirmed now.
    return {
      isActivated: true,
      mode: 'unknown',
      accessUnknown: true,
      graceActive: Boolean(graceActive),
      errorCode: code || null,
      remaining: null,
      licenseKey: null,
      email: stored.email || null,
      signedIn: Boolean(stored.sessionToken),
    };
  }

  async function checkActivationStatusWithTrial(keys) {
    const paid = await checkEntitlement(AUTH_CONFIG.entitlementName, keys);
    const stored = await readStoredAuth(keys);
    if (paid.unknown) return unknownStatus(stored, paid.code, paid.graceActive);
    if (paid.ok) {
      await recordAccess('paid', null);
      await chrome.storage.local.set({ [keys.activatedFlag]: true });
      return {
        isActivated: true,
        mode: 'paid',
        remaining: null,
        licenseKey: null,
        email: stored.email || null,
      };
    }

    try {
      const trial = await getTrialStatus(keys);
      const remaining = Number(trial?.remaining) || 0;
      const ok = Boolean(trial?.ok) && remaining > 0;
      await chrome.storage.local.set({ [keys.activatedFlag]: ok });
      await recordAccess(ok ? 'trial' : 'none', ok ? null : trial?.ok ? 'TRIAL_EXHAUSTED' : stored.sessionToken ? 'NO_ENTITLEMENT' : 'NOT_SIGNED_IN');
      return {
        isActivated: ok,
        mode: ok ? 'trial' : (trial?.ok ? 'trial_exhausted' : 'none'),
        remaining,
        allowance: normalizeAllowance(trial?.allowance),
        licenseKey: null,
        email: stored.email || null,
        signedIn: Boolean(stored.sessionToken),
      };
    } catch (err) {
      const failure = classifyAuthFailure(err);
      if (failure.kind === 'transient') {
        await recordAccess('unknown', failure.code);
        return unknownStatus(stored, failure.code, false);
      }
      await recordAccess('none', failure.code);
      await chrome.storage.local.set({ [keys.activatedFlag]: false });
      return {
        isActivated: false,
        mode: 'none',
        remaining: null,
        licenseKey: null,
        email: stored.email || null,
      };
    }
  }

  // ---- weekly trial reservations + funnel events (hand port of auth.template.js, 2026-10-26) ----
  const TRIAL_RESERVATION_PROTOCOL = 'reservation';
  const TRIAL_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
  const TRIAL_REQUEST_TIMEOUT_MS = 12000;
  const OTP_RESEND_DEFAULT_SECONDS = 60;
  const FINALIZATION_REASONS = new Set([
    'download_succeeded',
    'download_failed',
    'save_failed',
    'cancelled',
    'queued_cancelled',
    'user_cancelled',
    'worker_recovery',
  ]);
  const FUNNEL_EVENTS = new Set(['installed', 'signed_in', 'media_detected', 'download_attempted', 'download_finished', 'download_failed', 'auth_send_failed', 'auth_verify_failed']);
  const FUNNEL_THROTTLE_MS = { media_detected: 6 * 60 * 60 * 1000 };
  const FUNNEL_THROTTLE_KEY = `${AUTH_CONFIG.storagePrefix}:funnelThrottle`;
  const FUNNEL_TIMEOUT_MS = 8000;
  // Download funnel fields (2026-11-14, docs/plans/active/2026-11-14-telemetry-source-channel.md).
  // channel: where this build is distributed. The build stamps the literal below ('cws' for the
  // Chrome Web Store build, 'zip' for the serp.store ZIP); an unpacked checkout reports 'unknown'.
  const DISTRIBUTION_CHANNEL_STAMP = 'serp-distribution-channel:unknown';
  const DISTRIBUTION_CHANNELS = new Set(['cws', 'zip', 'unknown']);

  function distributionChannel() {
    const value = String(DISTRIBUTION_CHANNEL_STAMP).split(':').pop();
    return DISTRIBUTION_CHANNELS.has(value) ? value : 'unknown';
  }

  function sourceSlug(value) {
    return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  }

  // source: the provider that handled the download (the detector's platform name as a slug). The
  // site's own player, or a download without a platform name, is 'native'. A URL or hostname is never
  // sent: it reports 'other'.
  function downloadSourceSlug(value) {
    if (/[./]/.test(String(value || ''))) return 'other';
    const slug = sourceSlug(value);
    if (!slug) return 'native';
    const site = sourceSlug(globalThis.SiteConfig && globalThis.SiteConfig.SITE_NAME);
    if (site && slug === site) return 'native';
    return /^[a-z0-9_-]{1,24}$/.test(slug) ? slug : 'other';
  }

  // The access a download runs under carries its source, so the settled outcome reports it too.
  function withDownloadSource(access, context) {
    try {
      if (access && typeof access === 'object' && !access.source) {
        access.source = downloadSourceSlug(context && context.downloadSource);
      }
    } catch {}
    return access;
  }
  const FUNNEL_FLUSH_MS = 10 * 1000;
  const FUNNEL_MAX_BATCH = 20;

  async function postTrial(path, body, timeoutMs = TRIAL_REQUEST_TIMEOUT_MS) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetch(new URL(path, AUTH_CONFIG.baseUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const timeout = new Error(`${path} timed out after ${timeoutMs}ms`);
        timeout.code = 'TIMEOUT';
        throw timeout;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function trialHttpError(label, res) {
    const status = (res && res.status) || 0;
    const code = sanitizeErrorCode(res && res.data && res.data.error) || `HTTP_${status}`;
    const error = new Error(`${label} failed (${status}): ${code}`);
    error.status = status;
    error.code = code;
    return error;
  }

  function randomToken() {
    return (
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' && crypto.randomUUID()) ||
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
    );
  }

  function sanitizeIntentId(value) {
    const id = String(value || '').trim();
    return id && id.length <= 128 && /^[a-zA-Z0-9._:-]+$/.test(id) ? id : null;
  }

  async function trialRequestBase(keys) {
    const stored = await readStoredAuth(keys);
    if (!stored.sessionToken) return null;
    const deviceId = stored.deviceId || (await getOrCreateDeviceId(keys));
    return { sessionToken: stored.sessionToken, deviceId, entitlement: AUTH_CONFIG.entitlementName };
  }

  // serp-auth allowance ({ mode, total, used, reserved, remaining, resetsAt }); resetsAt is epoch seconds.
  function normalizeAllowance(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
    let resetsAt = null;
    if (typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0) {
      resetsAt = raw.resetsAt < 1e12 ? raw.resetsAt * 1000 : raw.resetsAt;
    } else if (typeof raw.resetsAt === 'string' && raw.resetsAt) {
      const parsed = Date.parse(raw.resetsAt);
      resetsAt = Number.isFinite(parsed) ? parsed : null;
    }
    return {
      mode: typeof raw.mode === 'string' ? raw.mode : null,
      total: num(raw.total),
      used: num(raw.used),
      reserved: num(raw.reserved),
      remaining: num(raw.remaining),
      resetsAt,
    };
  }

  function exhaustedMessage(allowance) {
    if (allowance && allowance.mode === 'reservation_weekly') {
      // Weekly allowance: push to buy; no reset day (2026-10-29 paywall).
      return "You've used your free downloads. Get unlimited access to keep downloading.";
    }
    return 'Free trial used up. Please purchase access to continue.';
  }

  async function trialAllowedResult(keys, data, extra = {}) {
    if ((data && data.mode === 'paid') || (data && data.paid === true)) {
      await chrome.storage.local.set({ [keys.activatedFlag]: true });
      return { ok: true, mode: 'paid', remaining: null };
    }
    const allowed = Boolean(data && data.allowed);
    const remaining = Number(data && data.remaining) || 0;
    await chrome.storage.local.set({ [keys.activatedFlag]: allowed });
    if (!allowed) {
      await recordAccess('none', sanitizeErrorCode(data && data.reason) || 'TRIAL_EXHAUSTED');
      const allowance = normalizeAllowance(data && data.allowance);
      const exhausted = new Error(exhaustedMessage(allowance));
      exhausted.code = 'TRIAL_EXHAUSTED';
      if (allowance) exhausted.allowance = allowance;
      throw exhausted;
    }
    await recordAccess('trial', null);
    return { ok: true, mode: 'trial', remaining, ...extra };
  }

  const activeReservationHeartbeats = new Map();
  const finalizedReservations = new Map();

  function stopReservationHeartbeat(reservationId) {
    const timer = activeReservationHeartbeats.get(reservationId);
    if (timer) clearInterval(timer);
    activeReservationHeartbeats.delete(reservationId);
  }

  function startReservationHeartbeat(access) {
    if (!access || !access.reservationId || activeReservationHeartbeats.has(access.reservationId)) return;
    const timer = setInterval(() => {
      (async () => {
        const base = await trialRequestBase(storageKeys);
        if (!base) return;
        const res = await postTrial('/trial/heartbeat', { ...base, entitlement: access.entitlement || base.entitlement, reservationId: access.reservationId });
        if (res.status === 404 || res.status === 409) stopReservationHeartbeat(access.reservationId);
      })().catch(() => {});
    }, TRIAL_HEARTBEAT_INTERVAL_MS);
    activeReservationHeartbeats.set(access.reservationId, timer);
  }

  // A restarted service worker keeps an in-flight reservation alive (trial-reservation.classic.js).
  function resumeDownloadAccess(access) {
    startReservationHeartbeat(access);
  }

  // Reserve one free download (reservation protocol), or spend it the legacy way when the server
  // has no enabled policy. Mirrors startTrialDownload() in auth.template.js.
  async function reserveTrial(keys, context) {
    const base = await trialRequestBase(keys);
    if (!base) throw new Error('Please sign in to start your free trial.');
    const intentFields = {};
    const legacyIntentId = context.downloadIntentId || context.intentId || null;
    if (legacyIntentId) intentFields.downloadIntentId = String(legacyIntentId);
    if (context.assetKey) intentFields.assetKey = String(context.assetKey);
    if (context.operationType || context.action) intentFields.operationType = String(context.operationType || context.action);
    if (context.metadata && typeof context.metadata === 'object') intentFields.metadata = context.metadata;
    let res = await postTrial('/trial/consume', { ...base, ...intentFields, trialProtocol: TRIAL_RESERVATION_PROTOCOL });
    if (!(res.status === 409 && res.data && res.data.error === 'USE_RESERVATION_PROTOCOL')) {
      if (!res.ok) throw trialHttpError('Trial consume', res);
      return trialAllowedResult(keys, res.data, { downloadIntentId: intentFields.downloadIntentId || null, assetKey: intentFields.assetKey || null });
    }
    const downloadIntentId = sanitizeIntentId(context.downloadIntentId || context.intentId) || `dl-${randomToken()}`.slice(0, 128);
    const reserveBody = {
      ...base,
      trialProtocol: TRIAL_RESERVATION_PROTOCOL,
      downloadIntentId,
      operationType: String(context.operationType || 'download').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 40) || 'download',
    };
    if (context.assetKey) reserveBody.assetKey = String(context.assetKey).slice(0, 512);
    const version = appVersion();
    if (version) reserveBody.metadata = { appVersion: version };
    res = await postTrial('/trial/reserve', reserveBody);
    if (res.status === 409 && res.data && res.data.error === 'WEEKLY_POLICY_DISABLED') {
      const legacy = await postTrial('/trial/consume', { ...base, ...intentFields });
      if (!legacy.ok) throw trialHttpError('Trial consume', legacy);
      return trialAllowedResult(keys, legacy.data);
    }
    if (!res.ok) throw trialHttpError('Trial reserve', res);
    if (!res.data.reservationId || res.data.mode === 'paid') return trialAllowedResult(keys, res.data);
    const result = await trialAllowedResult(keys, res.data, {
      reservationId: String(res.data.reservationId),
      downloadIntentId: res.data.downloadIntentId || downloadIntentId,
      leaseExpiresAt: res.data.leaseExpiresAt || null,
      entitlement: base.entitlement,
    });
    startReservationHeartbeat(result);
    return result;
  }

  // Commit on a confirmed save, release on error or cancel. Never throws.
  async function finalizeDownloadAccess(access, action, reason) {
    const reservationId = access && access.reservationId ? String(access.reservationId) : '';
    if (!reservationId) return { ok: true, skipped: true };
    const desired = action === 'commit' ? 'commit' : 'release';
    if (finalizedReservations.has(reservationId)) return { ok: true, idempotent: true, state: finalizedReservations.get(reservationId) };
    stopReservationHeartbeat(reservationId);
    const finalReason = FINALIZATION_REASONS.has(reason) ? reason : desired === 'commit' ? 'download_succeeded' : 'download_failed';
    const base = await trialRequestBase(storageKeys).catch(() => null);
    if (!base) return { ok: false, error: 'NOT_SIGNED_IN' };
    const body = { ...base, entitlement: access.entitlement || base.entitlement, reservationId, reason: finalReason };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await postTrial(`/trial/${desired}`, body);
        if (res.ok) {
          const state = desired === 'commit' ? 'committed' : 'released';
          finalizedReservations.set(reservationId, state);
          authTelemetryLog('auth.trial.reservation.finalized', { action: desired, reason: finalReason, ctx: AUTH_CONFIG.storagePrefix });
          return { ok: true, state };
        }
        if (res.status !== 408 && res.status !== 429 && res.status < 500) {
          finalizedReservations.set(reservationId, (res.data && res.data.state) || 'conflict');
          return { ok: false, status: res.status, error: (res.data && res.data.error) || null };
        }
      } catch {}
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    authTelemetryLog('auth.trial.reservation.finalize_failed', { action: desired, ctx: AUTH_CONFIG.storagePrefix });
    return { ok: false, error: 'FINALIZE_FAILED' };
  }

  // Funnel telemetry: fire-and-forget, device-scoped, no PII (never URLs, titles, media ids, emails).
  const funnelQueue = [];
  let funnelTimer = null;

  async function funnelThrottled(event) {
    const interval = FUNNEL_THROTTLE_MS[event];
    if (!interval) return false;
    try {
      const data = await chrome.storage.local.get(FUNNEL_THROTTLE_KEY);
      const seen = (data && data[FUNNEL_THROTTLE_KEY]) || {};
      const last = Number(seen[event]) || 0;
      if (last && Date.now() - last < interval && last <= Date.now()) return true;
      await chrome.storage.local.set({ [FUNNEL_THROTTLE_KEY]: { ...seen, [event]: Date.now() } });
    } catch {}
    return false;
  }

  async function flushFunnelEvents() {
    if (funnelTimer) clearTimeout(funnelTimer);
    funnelTimer = null;
    const events = funnelQueue.splice(0, FUNNEL_MAX_BATCH);
    if (!events.length) return { ok: true, sent: 0 };
    const deviceId = await getOrCreateDeviceId(storageKeys);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FUNNEL_TIMEOUT_MS) : null;
    try {
      const res = await fetch(new URL('/telemetry/events', AUTH_CONFIG.baseUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId, events }),
        keepalive: true,
        ...(controller ? { signal: controller.signal } : {}),
      });
      return { ok: res.ok, status: res.status, sent: events.length };
    } finally {
      if (timer) clearTimeout(timer);
      if (funnelQueue.length) flushFunnelEvents().catch(() => {});
    }
  }

  async function queueFunnelEvent(event, extra = {}) {
    if (!FUNNEL_EVENTS.has(event) || typeof fetch !== 'function' || !AUTH_CONFIG.baseUrl) return { ok: false, skipped: true };
    const product = String(AUTH_CONFIG.entitlementName || '').trim().toLowerCase();
    if (!product) return { ok: false, skipped: true };
    if (await funnelThrottled(event)) return { ok: true, throttled: true };
    const record = { event, product, eventId: `ev-${randomToken()}`.slice(0, 64) };
    const version = appVersion();
    if (version) record.appVersion = version;
    record.channel = distributionChannel();
    if (extra && extra.source !== undefined && extra.source !== null) record.source = downloadSourceSlug(extra.source);
    if (event === 'download_failed' || event === 'auth_send_failed' || event === 'auth_verify_failed') {
      const code = String((extra && extra.errorCode) || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
      if (code) record.errorCode = code;
    }
    funnelQueue.push(record);
    if (funnelQueue.length >= FUNNEL_MAX_BATCH) return flushFunnelEvents();
    if (!funnelTimer) {
      funnelTimer = setTimeout(() => {
        funnelTimer = null;
        flushFunnelEvents().catch(() => {});
      }, FUNNEL_FLUSH_MS);
    }
    return { ok: true, queued: true };
  }

  // Never awaited by download paths and never throws.
  // Paywall (2026-10-29, docs/plans/active/2026-10-29-trial-exhausted-paywall.md): a download the
  // user started that is refused because the free downloads are used up opens the buy page in a new
  // tab, at most once per 24 h per extension. Paid users, unknown access and signed-out users never
  // get TRIAL_EXHAUSTED; automatic checks pass { paywall: false } (or automatic / background: true).
  const PAYWALL_REOPEN_MS = 24 * 60 * 60 * 1000;
  const PAYWALL_UTM = Object.freeze({ utm_source: 'extension', utm_medium: 'paywall', utm_campaign: 'trial_exhausted' });
  const PAYWALL_OPENED_KEY = `${AUTH_CONFIG.storagePrefix}:paywallOpenedAt`;
  // serp-auth accepts only its six funnel events, so the paywall reuses download_failed with its own code.
  const PAYWALL_EVENT_CODE = 'trial_exhausted_paywall';
  let paywallPending = null;

  // SiteConfig.PRODUCT_URL with the paywall UTM. Other parameters are kept; the app's own
  // utm_campaign moves to utm_content so the product stays attributable.
  function paywallUrl(productUrl) {
    try {
      const url = new URL(String(productUrl || ''));
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      const campaign = url.searchParams.get('utm_campaign');
      if (campaign && campaign !== PAYWALL_UTM.utm_campaign && !url.searchParams.has('utm_content')) {
        url.searchParams.set('utm_content', campaign);
      }
      for (const [key, value] of Object.entries(PAYWALL_UTM)) url.searchParams.set(key, value);
      return url.toString();
    } catch {
      return null;
    }
  }

  async function openPaywallTab(context) {
    if (context && (context.paywall === false || context.automatic === true || context.background === true)) {
      return { opened: false, reason: 'automatic' };
    }
    if (typeof chrome === 'undefined' || !chrome.tabs || typeof chrome.tabs.create !== 'function') {
      return { opened: false, reason: 'no_tabs_api' };
    }
    const url = paywallUrl(globalThis.SiteConfig && globalThis.SiteConfig.PRODUCT_URL);
    if (!url) return { opened: false, reason: 'no_url' };
    const now = Date.now();
    const stored = await chrome.storage.local.get(PAYWALL_OPENED_KEY);
    const last = Number(stored && stored[PAYWALL_OPENED_KEY]) || 0;
    if (last && last <= now && now - last < PAYWALL_REOPEN_MS) return { opened: false, reason: 'throttled' };
    // Stamped before the tab opens, so a refusal racing this one (another worker wake) opens none.
    await chrome.storage.local.set({ [PAYWALL_OPENED_KEY]: now });
    try {
      await chrome.tabs.create({ url, active: true });
    } catch (err) {
      await chrome.storage.local.set({ [PAYWALL_OPENED_KEY]: last });
      return { opened: false, reason: 'tab_failed' };
    }
    void trackEvent('download_failed', { errorCode: PAYWALL_EVENT_CODE, source: downloadSourceSlug(context && context.downloadSource) });
    return { opened: true, url };
  }

  // Serialised, so the refusals of a bulk run open at most one tab. Never throws.
  function maybeOpenPaywall(context) {
    const run = (paywallPending || Promise.resolve())
      .then(() => openPaywallTab(context))
      .catch(() => ({ opened: false, reason: 'error' }));
    paywallPending = run;
    return run;
  }

  // Sign-in prompt (2026-12-01; hand-ported to this classic auth.js 2026-12-05, docs/plans/active/2026-12-01-sign-in-required-download.md): a
  // download refused because nobody is signed in reports download_failed (sign_in_required), and a
  // download the user started opens the popup's sign-in screen with a notice. An open popup shows
  // the notice itself; a browser that cannot open the popup gets the popup page in a tab.
  const SIGN_IN_REQUIRED_CODE = 'SIGN_IN_REQUIRED';
  const SIGN_IN_REQUIRED_EVENT_CODE = 'sign_in_required';
  const SIGN_IN_PROMPT_TTL_MS = 2 * 60 * 1000;
  const SIGN_IN_PROMPT_REOPEN_MS = 10 * 1000;
  const SIGN_IN_PROMPT_KEY = `${AUTH_CONFIG.storagePrefix}:signInPrompt`;
  let signInPromptPending = null;
  let signInPromptOpenedAt = 0;

  async function popupIsOpen() {
    try {
      if (!chrome.runtime || typeof chrome.runtime.getContexts !== 'function') return false;
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
      return Array.isArray(contexts) && contexts.length > 0;
    } catch {
      return false;
    }
  }

  async function openSignInPrompt(context) {
    if (context && (context.paywall === false || context.automatic === true || context.background === true)) {
      return { opened: false, reason: 'automatic' };
    }
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return { opened: false, reason: 'no_storage' };
    const now = Date.now();
    if (signInPromptOpenedAt && signInPromptOpenedAt <= now && now - signInPromptOpenedAt < SIGN_IN_PROMPT_REOPEN_MS) {
      return { opened: false, reason: 'throttled' };
    }
    signInPromptOpenedAt = now;
    await chrome.storage.local.set({ [SIGN_IN_PROMPT_KEY]: { at: now } });
    if (await popupIsOpen()) return { opened: false, reason: 'popup_open' };
    try {
      if (chrome.action && typeof chrome.action.openPopup === 'function') {
        await chrome.action.openPopup();
        return { opened: true, via: 'popup' };
      }
    } catch {}
    try {
      const page = chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest()?.action?.default_popup;
      if (page && chrome.tabs && typeof chrome.tabs.create === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL(page), active: true });
        return { opened: true, via: 'tab' };
      }
    } catch {}
    return { opened: false, reason: 'no_popup' };
  }

  // Serialised, so the refusals of a bulk run open at most one prompt. Never throws.
  function maybeOpenSignInPrompt(context) {
    const run = (signInPromptPending || Promise.resolve())
      .then(() => openSignInPrompt(context))
      .catch(() => ({ opened: false, reason: 'error' }));
    signInPromptPending = run;
    return run;
  }

  // The popup's sign-in screen: a fresh prompt, once (the key is removed).
  async function consumeSignInPrompt() {
    try {
      const stored = await chrome.storage.local.get(SIGN_IN_PROMPT_KEY);
      const at = Number(stored && stored[SIGN_IN_PROMPT_KEY] && stored[SIGN_IN_PROMPT_KEY].at) || 0;
      if (!at) return null;
      await chrome.storage.local.remove(SIGN_IN_PROMPT_KEY);
      const age = Date.now() - at;
      return age >= 0 && age < SIGN_IN_PROMPT_TTL_MS ? { at } : null;
    } catch {
      return null;
    }
  }

  function signInRequired(err, context) {
    try {
      if (err && typeof err === 'object' && !err.code) err.code = SIGN_IN_REQUIRED_CODE;
    } catch {}
    void trackEvent('download_failed', { errorCode: SIGN_IN_REQUIRED_EVENT_CODE, source: downloadSourceSlug(context && context.downloadSource) });
    void maybeOpenSignInPrompt(context);
    return err;
  }

  function trackEvent(event, extra) {
    try {
      return queueFunnelEvent(event, extra).catch(() => ({ ok: false }));
    } catch {
      return Promise.resolve({ ok: false });
    }
  }

  function flushEvents() {
    try {
      return flushFunnelEvents().catch(() => ({ ok: false }));
    } catch {
      return Promise.resolve({ ok: false });
    }
  }

  // installed / signed_in come from the background service worker only, so popups never double them.
  function registerFunnelListeners() {
    let worker = false;
    try {
      worker = typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope;
    } catch {}
    if (!worker || globalThis.__serpFunnelListeners) return;
    globalThis.__serpFunnelListeners = true;
    try {
      chrome.runtime.onInstalled.addListener((details) => {
        if (details && details.reason === 'install') trackEvent('installed');
      });
    } catch {}
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes) return;
        const change = changes[storageKeys.sessionToken];
        if (change && change.newValue && !change.oldValue) trackEvent('signed_in');
      });
    } catch {}
  }

  // "OTP request failed (429): {...\"retryAfterSeconds\":40}" -> 40 (serp-auth rate-limit body).
  function retryAfterFromError(err) {
    const direct = Number(err && err.retryAfterSeconds);
    if (direct > 0) return Math.ceil(direct);
    const match = String((err && err.message) || '').match(/"retryAfterSeconds"\s*:\s*(\d+)/);
    return match ? Number(match[1]) : null;
  }

  // The download gate the background calls: a used-up trial also opens the buy page (see above).
  async function ensureDownloadAccessWithPaywall(keys, context = {}) {
    try {
      return withDownloadSource(await ensureDownloadAccessWithTrial(keys, context), context);
    } catch (err) {
      if (err && err.code === 'TRIAL_EXHAUSTED') void maybeOpenPaywall(context);
      throw err;
    }
  }

  async function ensureDownloadAccessWithTrial(keys, context = {}) {
    trackEvent('download_attempted', { source: downloadSourceSlug(context && context.downloadSource) });
    // Paid users should never consume trial.
    const paid = await checkEntitlement(AUTH_CONFIG.entitlementName, keys);
    if (paid.ok) {
      await chrome.storage.local.set({ [keys.activatedFlag]: true });
      return { ok: true, mode: 'paid', remaining: null };
    }
    if (paid.unknown) {
      // Never spend a trial while access is unknown.
      if (paid.graceActive) return { ok: true, mode: 'paid-grace', remaining: null, accessUnknown: true };
      throw accessUnknownError(paid.code);
    }

    if (context && context.reservation === true) {
      try {
        return await reserveTrial(keys, context);
      } catch (err) {
        if (err && err.code === 'TRIAL_EXHAUSTED') throw err;
        if (/sign in/i.test(String((err && err.message) || ''))) throw signInRequired(err, context);
        const failure = classifyAuthFailure(err);
        if (failure.kind === 'transient') {
          await recordAccess('unknown', failure.code);
          throw accessUnknownError(failure.code);
        }
        await recordAccess('none', failure.code);
        throw err;
      }
    }

    let consumed;
    try {
      consumed = await consumeTrial(keys, context);
    } catch (err) {
      if (/sign in/i.test(String((err && err.message) || ''))) throw signInRequired(err, context);
      const failure = classifyAuthFailure(err);
      if (failure.kind === 'transient') {
        await recordAccess('unknown', failure.code);
        throw accessUnknownError(failure.code);
      }
      await recordAccess('none', failure.code);
      throw err;
    }
    const allowed = Boolean(consumed?.allowed);
    const remaining = Number(consumed?.remaining) || 0;
    await chrome.storage.local.set({ [keys.activatedFlag]: allowed });
    if (!allowed) {
      await recordAccess('none', sanitizeErrorCode(consumed?.reason) || 'TRIAL_EXHAUSTED');
      const allowance = normalizeAllowance(consumed?.allowance);
      const exhausted = new Error(exhaustedMessage(allowance));
      exhausted.code = 'TRIAL_EXHAUSTED';
      if (allowance) exhausted.allowance = allowance;
      throw exhausted;
    }
    await recordAccess('trial', null);
    return {
      ok: true,
      mode: 'trial',
      remaining,
      downloadIntentId: context?.downloadIntentId || context?.intentId || null,
      assetKey: context?.assetKey || null,
    };
  }

  function productSlug() {
    const config = globalThis.SiteConfig || {};
    if (config.PRODUCT_SLUG) return String(config.PRODUCT_SLUG);
    try {
      const segment = new URL(String(config.PRODUCT_URL || '')).pathname.split('/').filter(Boolean).pop();
      if (segment) return segment;
    } catch {}
    return null;
  }

  // Context for the support deep link. Never includes the email, tokens or device id.
  async function getSupportContext() {
    const diagnostics = await readAccessDiagnostics();
    const mode = ['paid', 'trial', 'unknown', 'none'].includes(diagnostics && diagnostics.mode) ? diagnostics.mode : null;
    return {
      product: productSlug(),
      entitlement: AUTH_CONFIG.entitlementName || null,
      version: appVersion(),
      access: mode,
      errorCode: (diagnostics && diagnostics.code) || null,
    };
  }

  async function getSignedInState() {
    const stored = await readStoredAuth(storageKeys).catch(() => ({}));
    return { signedIn: Boolean(stored.sessionToken), email: stored.sessionToken ? stored.email || null : null };
  }

  // Forget the session but keep the device id, so switching email never resets device trial counts.
  async function signOut() {
    try {
      await chrome.storage.local.remove([
        storageKeys.token,
        storageKeys.entitlements,
        storageKeys.expiresAt,
        storageKeys.sessionToken,
        storageKeys.lastCheck,
        storageKeys.email,
        ACCESS_DIAGNOSTICS_KEY,
      ]);
      await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
    } catch {}
  }

  const Auth = {
    requestCode: async (email) => {
      if (!email) throw new Error('Email is required');
      authTelemetryLog('auth.otp.request', { email, ctx: AUTH_CONFIG.storagePrefix });
      try {
        const sent = await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email });
        authTelemetryLog('auth.otp.sent', { email, ctx: AUTH_CONFIG.storagePrefix });
        // Truthy like the former `true`; the resend wait is the server's when it sends one.
        const wait = Number(sent && sent.retryAfterSeconds);
        return { ok: true, retryAfterSeconds: wait > 0 ? Math.ceil(wait) : OTP_RESEND_DEFAULT_SECONDS };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        authTelemetryLog('auth.otp.error', { email, error: message, ctx: AUTH_CONFIG.storagePrefix });
        const wait = retryAfterFromError(err);
        if (wait && err && typeof err === 'object') err.retryAfterSeconds = wait;
        throw err;
      }
    },
    activate: async ({ email, code }) => {
      if (!email || !code) throw new Error('Email and code are required');
      return login(email, code, storageKeys);
    },
    // Signed in already as this email: get access back without sending a new code.
    resumeSession: (email) => resumeStoredSession(email, storageKeys),
    activateLicense: async (licenseKey, email) => {
      if (!email) return { success: false, error: 'Email is required' };
      if (!licenseKey) {
        await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email });
        return { success: false, error: 'Code sent. Please enter the verification code.' };
      }
      try {
        const res = await login(email, licenseKey, storageKeys);
        const entitled = hasEntitlement(res.entitlements || res.token, AUTH_CONFIG.entitlementName);
        if (!entitled) {
          await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
          return { success: false, error: `This email does not have access to ${authSiteName}.` };
        }
        await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
        return { success: true };
      } catch (err) {
        return { success: false, error: (err && err.message) || 'Activation failed' };
      }
    },
    hasEntitlement: async (scope) => {
      const res = await checkEntitlement(scope || AUTH_CONFIG.entitlementName, storageKeys);
      return Boolean(res.ok);
    },
    checkActivation: async () => {
      return checkActivationWithTrial(storageKeys);
    },
    checkActivationStatus: async () => {
      return checkActivationStatusWithTrial(storageKeys);
    },
    ensureDownloadAccess: async (context = {}) => ensureDownloadAccessWithPaywall(storageKeys, context),
    finalizeDownloadAccess: (access, action, reason) => finalizeDownloadAccess(access, action, reason),
    resumeDownloadAccess: (access) => resumeDownloadAccess(access),
    trackEvent: (event, extra) => trackEvent(event, extra),
    flushEvents: () => flushEvents(),
    consumeSignInPrompt: () => consumeSignInPrompt(),
    signInPromptKey: SIGN_IN_PROMPT_KEY,
    normalizeAllowance: (raw) => normalizeAllowance(raw),
    getSupportContext: () => getSupportContext(),
    getSignedInState: () => getSignedInState(),
    signOut: () => signOut(),
    deactivate: async () => {
      try {
        await chrome.storage.local.remove([...Object.values(storageKeys), ACCESS_DIAGNOSTICS_KEY]);
      } catch {}
    },
    registerAuthMessageListener: () => registerAuthMessageListener(storageKeys),
    telemetryDump: () => authTelemetryDump(),
    telemetryClear: () => authTelemetryClear(),
    storageKeys,
    config: AUTH_CONFIG,
    accessUnknownGraceMs: ACCESS_UNKNOWN_GRACE_MS,
  };

  registerFunnelListeners();

  try {
    globalThis.Auth = Auth;
  } catch {}
})();
