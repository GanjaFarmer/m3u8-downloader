// GENERATED from scripts/access-trial-port/trial-reservation.template.js by
// scripts/access-trial-port/port-trial-reservation.mjs for classic (importScripts) service workers.
// Do not edit: change the template and re-run the port. Exposes globalThis.SerpTrialReservation.
(function initTrialReservation() {
// Trial reservation settlement for one download execution, driven by Chrome's own download state.
// Installed by scripts/access-trial-port/port-trial-reservation.mjs; see
// docs/plans/active/2026-10-24-access-trial-support-context-port.md and
// docs/plans/active/2026-10-26-weekly-trial-fleet.md. Edit the template and re-run the port instead
// of hand-editing app copies.
//
// Contract (serp-auth trialProtocol "reservation"):
// - withTrialReservation() asks Auth.ensureDownloadAccess() to reserve (reservation: true) only when
//   this Auth build can also settle (finalizeDownloadAccess). Servers without an enabled policy
//   answer like the legacy consume, so the returned access has no reservationId and nothing here
//   is sent to the server (paid and legacy downloads are only observed for funnel telemetry).
// - A reservation is committed only after chrome.downloads reports state "complete" for a file the
//   execution produced. It is released on failure, cancellation, or a "success" that Chrome cannot
//   confirm. Never charge on doubt: every unclear case releases or lets the lease expire.
// - Two kinds of execution:
//   - "queue" (track/attach/settle): the app's DownloadTaskRegistry names the Chrome ids and the
//     app reports the outcome. Interrupted files do not release on their own: the execution may
//     still retry or fall back to another save; its terminal outcome decides. An unattached
//     download this extension creates while exactly one queue execution is open is attributed to
//     it; with several open it stays unattributed and that reservation is released.
//   - "simple" (runHeld/openHold/settleApp): engines whose download is prepared elsewhere
//     (offscreen HLS/MP4 pipelines, blob saves, direct saves without a registry). The first
//     Chrome download this extension creates afterwards (FIFO over simple holds without a file)
//     is the hold's file; Chrome's "complete" commits and an interruption releases. The app's own
//     error/cancel signal releases a hold that has no file yet. A hold whose app reported a save
//     but no Chrome file appears is released after SAVE_CONFIRM_MS.
//   - A simple hold with more than one linked file (e.g. a video and its sound saved separately)
//     waits while any of them is still running. Once none is running it commits only if every
//     linked file Chrome still lists completed; a failed or cancelled file releases it. This covers
//     the files linked before the hold settles: a partial save is not charged when all its files
//     are linked before the first one completes (trade-off: it is then free, also when the user
//     cancels one file). A file linked after the hold settled is not charged again (see below).
//     Ids Chrome does not list (an app's numeric job id) neither block nor decide the hold.
// - A Chrome id that belonged to a settled hold is retired: it is never attributed or attached to
//   another hold, so a late look (the created re-check below, an onCreated that reaches the worker
//   after a fast blob save settled, an app reporting it again) cannot charge a second hold for a
//   finished item's file. A Chrome id an app links to a hold that already settled is retired the
//   same way (recent settled hold keys are remembered, MAX_SETTLED_HOLD_KEYS). The set is bounded (MAX_RETIRED_CHROME_IDS, oldest dropped) and kept in
//   memory only: Chrome fires onCreated once per download, and a restarted worker restores holds
//   (whose settlement during recovery retires their ids again) before it handles any event, so no
//   path re-offers an id retired by an earlier worker. Not persisting it also means a download id
//   Chrome may reuse after its history is cleared is never refused for good.
// - Open holds (reservation id, download intent, Chrome ids, app ids) are persisted in
//   chrome.storage.local. When the service worker starts again (idle stop, update, crash) the
//   tracker reconciles them with chrome.downloads: a completed file commits, a failed/cancelled or
//   vanished file releases, an in-progress file keeps its hold and its heartbeat. A hold without a
//   file cannot be finished by a restarted worker (its in-memory work is gone) and is released,
//   except a simple hold with app ids while this extension's offscreen document is still alive:
//   that pipeline keeps running across a worker stop and reports its outcome (settleApp), so the
//   hold waits for it (the sweep still releases it if nothing comes).
// - A release may carry the app's own failure code (settle/settleApp errorCode, e.g. drm_protected)
//   for funnel telemetry only; the server release reason stays one of RELEASE_REASONS.
// - Chrome sets byExtensionId only after onCreated has fired for a chrome.downloads.download()
//   call, so a created download without it is looked up again before it is ignored.

const RELEASE_REASONS = Object.freeze({
  failed: 'download_failed',
  cancelled: 'user_cancelled',
  unconfirmed: 'save_failed',
  recovery: 'worker_recovery',
});
const MAX_PENDING_ATTACH_KEYS = 200;
// Chrome ids of settled holds remembered so they are never given to another hold.
const MAX_RETIRED_CHROME_IDS = 1000;
// Keys of settled holds remembered so a file linked to them late is retired, not parked.
const MAX_SETTLED_HOLD_KEYS = 1000;
const TRIAL_HOLDS_STORAGE_KEY = 'serpTrialHolds:v1';
// A simple hold whose app said "saved" but no Chrome download showed up.
const SAVE_CONFIRM_MS = 90 * 1000;
// A simple hold that never produced a Chrome file (silent app failure) stops blocking an allowance.
const UNATTACHED_HOLD_MAX_MS = 3 * 60 * 60 * 1000;
// serp-auth caps a reservation at 24 h; older persisted holds are released and dropped.
const MAX_HOLD_AGE_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
// Delay before a created download without byExtensionId is looked up again.
const CREATED_RECHECK_MS = 250;

function trialReservationSupported(auth = globalThis.Auth) {
  return Boolean(
    auth &&
      typeof auth.ensureDownloadAccess === 'function' &&
      typeof auth.finalizeDownloadAccess === 'function'
  );
}

// The access context with the reservation flag, when (and only when) this Auth can settle it.
function withTrialReservation(context, auth = globalThis.Auth) {
  const base = context && typeof context === 'object' ? context : {};
  return trialReservationSupported(auth) ? { ...base, reservation: true } : base;
}

function hasTrialReservation(access) {
  return Boolean(access && access.reservationId);
}

// Only the fields needed to settle a reservation are kept (no email, tokens or URLs).
function persistableAccess(access) {
  const out = { reservationId: String(access.reservationId) };
  for (const key of ['downloadIntentId', 'entitlement', 'leaseExpiresAt', 'mode', 'source']) {
    if (access[key] !== undefined && access[key] !== null) out[key] = access[key];
  }
  return out;
}

// An app failure code for telemetry (lowercase slug), or null.
function telemetryErrorCode(value) {
  return typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : null;
}

function isCancelError(error) {
  const text = String((error && (error.code || error.message)) || error || '');
  return /cancel|abort/i.test(text);
}

function createTrialReservationTracker({
  chromeApi = globalThis.chrome,
  getAuth = () => globalThis.Auth,
  storage = chromeApi?.storage?.local,
  now = () => Date.now(),
} = {}) {
  // key -> { key, kind: 'queue'|'simple', access, chromeIds: Set, appIds: Set,
  //          state: 'open'|'awaiting'|'done', createdAt, observeOnly, saveReportedAt }
  const executions = new Map();
  const chromeToKey = new Map();
  const appToKey = new Map();
  // access object -> hold key, so an access-scoped engine can link its own job id (linkAccess).
  const accessToKey = new WeakMap();
  // Chrome ids attached before the execution was tracked (attach and track race on start).
  const pendingAttach = new Map();
  // App outcomes reported before the app id was linked to a hold (offscreen races the caller).
  const pendingAppOutcome = new Map();
  const saveTimers = new Map();
  // Chrome ids of settled holds (insertion order = age); see the contract above.
  const retiredChromeIds = new Set();
  // Keys of settled holds (insertion order = age): a Chrome id linked to one of them is retired.
  const settledKeys = new Set();
  let writeChain = Promise.resolve();
  let holdCounter = 0;

  function emit(event, extra) {
    try {
      const auth = getAuth();
      if (auth && typeof auth.trackEvent === 'function') void Promise.resolve(auth.trackEvent(event, extra)).catch(() => {});
    } catch {}
  }

  function persist() {
    if (!storage || typeof storage.set !== 'function') return Promise.resolve();
    const holds = [];
    for (const execution of executions.values()) {
      if (execution.observeOnly || execution.state === 'done') continue;
      holds.push({
        key: execution.key,
        kind: execution.kind,
        access: persistableAccess(execution.access),
        chromeIds: [...execution.chromeIds],
        appIds: [...execution.appIds].slice(0, 8),
        state: execution.state,
        createdAt: execution.createdAt,
        saveReportedAt: execution.saveReportedAt || null,
      });
    }
    writeChain = writeChain
      .then(() => (holds.length ? storage.set({ [TRIAL_HOLDS_STORAGE_KEY]: holds }) : storage.remove?.(TRIAL_HOLDS_STORAGE_KEY)))
      .catch(() => {});
    return writeChain;
  }

  function retire(chromeId) {
    retiredChromeIds.delete(chromeId);
    retiredChromeIds.add(chromeId);
    while (retiredChromeIds.size > MAX_RETIRED_CHROME_IDS) retiredChromeIds.delete(retiredChromeIds.values().next().value);
  }

  function forget(key, execution) {
    executions.delete(key);
    settledKeys.delete(key);
    settledKeys.add(key);
    while (settledKeys.size > MAX_SETTLED_HOLD_KEYS) settledKeys.delete(settledKeys.values().next().value);
    for (const chromeId of execution.chromeIds) {
      if (chromeToKey.get(chromeId) === key) chromeToKey.delete(chromeId);
      retire(chromeId);
    }
    for (const appId of execution.appIds) {
      if (appToKey.get(appId) === key) appToKey.delete(appId);
    }
    const timer = saveTimers.get(key);
    if (timer) clearTimeout(timer);
    saveTimers.delete(key);
  }

  function finalize(key, execution, action, reason, errorCode = null) {
    if (execution.state === 'done') return Promise.resolve({ ok: true, skipped: true });
    execution.state = 'done';
    forget(key, execution);
    const source = execution.access && execution.access.source;
    if (action === 'commit') emit('download_finished', source ? { source } : undefined);
    else emit('download_failed', { errorCode: telemetryErrorCode(errorCode) || (reason === RELEASE_REASONS.cancelled ? 'cancelled' : reason), ...(source ? { source } : {}) });
    if (execution.observeOnly) return Promise.resolve({ ok: true, skipped: true });
    void persist();
    const auth = getAuth();
    if (!auth || typeof auth.finalizeDownloadAccess !== 'function') return Promise.resolve({ ok: false, skipped: true });
    return Promise.resolve()
      .then(() => auth.finalizeDownloadAccess(execution.access, action, reason))
      .catch(() => ({ ok: false }));
  }

  async function readItems(chromeIds) {
    const items = [];
    for (const id of chromeIds) {
      try {
        const found = await new Promise((resolve) => {
          let settled = false;
          const done = (value) => {
            if (!settled) {
              settled = true;
              resolve(value);
            }
          };
          const maybe = chromeApi.downloads.search({ id }, done);
          if (maybe && typeof maybe.then === 'function') maybe.then(done, () => done([]));
        });
        const item = Array.isArray(found) ? found.find((entry) => entry && entry.id === id) : null;
        items.push(item ? { state: item.state || 'unknown', error: item.error || null } : { state: 'missing', error: null });
      } catch {
        items.push({ state: 'unknown', error: null });
      }
    }
    return items;
  }

  async function readStates(chromeIds) {
    return (await readItems(chromeIds)).map((item) => item.state);
  }

  function addExecution(key, access, kind, extra = {}) {
    const execution = {
      key,
      kind,
      access,
      chromeIds: new Set(),
      appIds: new Set(),
      state: 'open',
      createdAt: now(),
      observeOnly: !hasTrialReservation(access),
      saveReportedAt: null,
      ...extra,
    };
    settledKeys.delete(key);
    executions.set(key, execution);
    return execution;
  }

  function track(key, access) {
    if (key === undefined || key === null || key === '' || !access || typeof access !== 'object') return false;
    const existing = executions.get(key);
    if (existing) return !existing.observeOnly;
    const execution = addExecution(key, access, 'queue');
    const early = pendingAttach.get(key);
    if (early) {
      pendingAttach.delete(key);
      for (const chromeId of early) attach(key, chromeId);
    }
    if (!execution.observeOnly) void persist();
    return !execution.observeOnly;
  }

  // Returns false when the id was not taken (invalid, or the file of an already settled hold).
  function attach(key, chromeId) {
    if (key === undefined || key === null || !Number.isInteger(chromeId) || chromeId <= 0) return false;
    if (retiredChromeIds.has(chromeId)) return false;
    const execution = executions.get(key);
    if (!execution && settledKeys.has(key)) {
      // The hold already settled: this late file is its own, never another hold's.
      retire(chromeId);
      return false;
    }
    if (!execution) {
      if (!pendingAttach.has(key)) {
        if (pendingAttach.size >= MAX_PENDING_ATTACH_KEYS) pendingAttach.delete(pendingAttach.keys().next().value);
        pendingAttach.set(key, new Set());
      }
      pendingAttach.get(key).add(chromeId);
      return true;
    }
    const previous = chromeToKey.get(chromeId);
    if (previous !== undefined && previous !== key) executions.get(previous)?.chromeIds.delete(chromeId);
    execution.chromeIds.add(chromeId);
    chromeToKey.set(chromeId, key);
    // A simple hold's outcome is its file's outcome: Chrome decides from here on.
    if (execution.kind === 'simple' && execution.state === 'open') execution.state = 'awaiting';
    const timer = saveTimers.get(key);
    if (timer) clearTimeout(timer);
    saveTimers.delete(key);
    if (!execution.observeOnly) void persist();
    // The file may already have finished (fast blob saves) before it was attached.
    if (execution.state === 'awaiting') void checkAwaiting(key, execution);
    return true;
  }

  function ownExtensionId() {
    try {
      return chromeApi?.runtime?.id || null;
    } catch {
      return null;
    }
  }

  function createdByThisExtension(item, extensionId) {
    if (item.byExtensionId === extensionId) return true;
    // Anchor/blob saves from this extension's offscreen or extension pages carry no byExtensionId.
    const prefixes = [`blob:chrome-extension://${extensionId}/`, `chrome-extension://${extensionId}/`];
    return [item.url, item.finalUrl].some((url) => typeof url === 'string' && prefixes.some((p) => url.startsWith(p)));
  }

  async function searchItem(id) {
    try {
      const found = await new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        const maybe = chromeApi.downloads.search({ id }, done);
        if (maybe && typeof maybe.then === 'function') maybe.then(done, () => done([]));
      });
      return Array.isArray(found) ? found.find((entry) => entry && entry.id === id) || null : null;
    } catch {
      return null;
    }
  }

  // An unattached download created by this extension, attributed only when it is unambiguous
  // (queue) or to the oldest simple hold still waiting for its file (simple).
  function onChromeDownloadCreated(item) {
    if (!item || !Number.isInteger(item.id) || chromeToKey.has(item.id) || retiredChromeIds.has(item.id)) return;
    const extensionId = ownExtensionId();
    if (!extensionId) return;
    if (createdByThisExtension(item, extensionId)) {
      attributeCreated(item);
      return;
    }
    if (item.byExtensionId) return; // another extension's download
    // chrome.downloads.download() marks its item only after onCreated: look again shortly.
    const timer = setTimeout(() => {
      void searchItem(item.id).then((later) => {
        if (later && !chromeToKey.has(later.id) && !retiredChromeIds.has(later.id) && createdByThisExtension(later, extensionId)) attributeCreated(later);
      });
    }, CREATED_RECHECK_MS);
    if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  }

  function attributeCreated(item) {
    if (retiredChromeIds.has(item.id)) return;
    const waitingSimple = [...executions.values()]
      .filter((execution) => execution.kind === 'simple' && execution.state !== 'done' && execution.chromeIds.size === 0)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (waitingSimple.length) {
      attach(waitingSimple[0].key, item.id);
      return;
    }
    const open = [...executions.entries()].filter(([, execution]) => execution.kind === 'queue' && execution.state === 'open');
    if (open.length !== 1) return;
    attach(open[0][0], item.id);
  }

  // outcome: 'succeeded' | 'failed' | 'cancelled'. Safe to call more than once. errorCode: the
  // app's failure code for telemetry on a failed outcome.
  async function settle(key, outcome, errorCode = null) {
    if (!loaded) await ready;
    pendingAttach.delete(key);
    const execution = executions.get(key);
    if (!execution || execution.state === 'done') return { ok: true, skipped: true };
    if (outcome === 'cancelled') return finalize(key, execution, 'release', RELEASE_REASONS.cancelled);
    if (outcome !== 'succeeded') return finalize(key, execution, 'release', RELEASE_REASONS.failed, errorCode);
    const states = await readStates([...execution.chromeIds]);
    if (execution.state === 'done') return { ok: true, skipped: true };
    if (states.includes('complete')) return finalize(key, execution, 'commit', 'download_succeeded');
    if (states.includes('in_progress')) {
      // The app finished before Chrome did: chrome.downloads.onChanged settles it.
      execution.state = 'awaiting';
      if (!execution.observeOnly) void persist();
      return { ok: true, awaiting: true };
    }
    return finalize(key, execution, 'release', RELEASE_REASONS.unconfirmed);
  }

  // A reservation that never reached an execution (refused or failed before it was queued).
  function releaseAccess(access, reason = RELEASE_REASONS.failed) {
    if (!hasTrialReservation(access)) return Promise.resolve({ ok: true, skipped: true });
    const auth = getAuth();
    if (!auth || typeof auth.finalizeDownloadAccess !== 'function') return Promise.resolve({ ok: false, skipped: true });
    return Promise.resolve()
      .then(() => auth.finalizeDownloadAccess(access, 'release', reason))
      .catch(() => ({ ok: false }));
  }

  // Chrome's verdict for an execution's files: 'commit', 'release', or null (still running / unclear).
  // Queue: any complete file commits (the app already reported success; earlier failed tries may have
  // been retried). Simple: see the contract (every listed file complete commits; a failure releases).
  function verdict(kind, items) {
    const states = items.map((item) => item.state);
    if (kind !== 'simple') {
      if (states.includes('complete')) return 'commit';
      return states.includes('in_progress') || states.includes('unknown') ? null : 'release';
    }
    if (states.includes('in_progress') || states.includes('unknown')) return null;
    const listed = states.filter((state) => state !== 'missing');
    return listed.length && listed.every((state) => state === 'complete') ? 'commit' : 'release';
  }

  function isCancelled(items, hint) {
    return (hint && hint.error === 'USER_CANCELED') || items.some((item) => item.error === 'USER_CANCELED');
  }

  // Chrome decides an awaiting execution (see verdict()).
  async function checkAwaiting(key, execution, hint = null) {
    const items = await readItems([...execution.chromeIds]);
    if (execution.state !== 'awaiting' || executions.get(key) !== execution) return;
    const decision = verdict(execution.kind, items);
    if (decision === 'commit') {
      await finalize(key, execution, 'commit', 'download_succeeded');
    } else if (decision === 'release') {
      await finalize(key, execution, 'release', isCancelled(items, hint) ? RELEASE_REASONS.cancelled : RELEASE_REASONS.failed);
    }
  }

  function onChromeDownloadChanged(delta) {
    if (!delta || !Number.isInteger(delta.id)) return;
    const key = chromeToKey.get(delta.id);
    if (key === undefined) return;
    const execution = executions.get(key);
    if (!execution || execution.state === 'done') return;
    const state = delta.state && delta.state.current;
    if (state === 'complete' && (execution.kind !== 'simple' || execution.chromeIds.size === 1)) {
      void finalize(key, execution, 'commit', 'download_succeeded');
      return;
    }
    if (state === 'complete' && execution.state === 'awaiting') {
      // More than one file: the others decide too.
      void checkAwaiting(key, execution);
      return;
    }
    if (state === 'interrupted' && execution.state === 'awaiting') {
      void checkAwaiting(key, execution, { error: delta.error && delta.error.current });
    }
  }

  // ---- simple engines ---------------------------------------------------------------------------

  // Opens a hold for an access the app just obtained. Returns the hold key (also for paid/legacy
  // access, which is only observed for telemetry and never sent to the server).
  function openHold(access, key) {
    if (!access || typeof access !== 'object') return null;
    holdCounter += 1;
    const holdKey =
      key !== undefined && key !== null && key !== ''
        ? key
        : `hold:${access.reservationId || 'obs'}:${now().toString(36)}:${holdCounter}`;
    if (executions.has(holdKey)) return holdKey;
    const execution = addExecution(holdKey, access, 'simple');
    if (!execution.observeOnly) void persist();
    return holdKey;
  }

  function linkApp(key, appId) {
    if (key === undefined || key === null || appId === undefined || appId === null || appId === '') return;
    if (Number.isInteger(appId)) {
      attach(key, appId);
      return;
    }
    const id = String(appId);
    const execution = executions.get(key);
    if (!execution) return;
    execution.appIds.add(id);
    appToKey.set(id, key);
    if (!execution.observeOnly) void persist();
    const early = pendingAppOutcome.get(id);
    if (early) {
      pendingAppOutcome.delete(id);
      void settleApp(id, early.outcome, early.chromeDownloadId, early.errorCode);
    }
  }

  // The app's own completion signal for an app id ('saved' | 'failed' | 'cancelled').
  // 'saved' with a Chrome id attaches it; without one, the next attributable Chrome file (or a
  // timeout) decides. 'failed'/'cancelled' release only while no file is attached; errorCode is the
  // app's failure code for telemetry on such a release.
  async function settleApp(appId, outcome, chromeDownloadId, errorCode = null) {
    if (!loaded) await ready;
    if (appId === undefined || appId === null || appId === '') return { ok: true, skipped: true };
    const id = String(appId);
    const key = appToKey.get(id);
    if (key === undefined) {
      if (pendingAppOutcome.size >= MAX_PENDING_ATTACH_KEYS) pendingAppOutcome.delete(pendingAppOutcome.keys().next().value);
      pendingAppOutcome.set(id, { outcome, chromeDownloadId, errorCode });
      return { ok: true, pending: true };
    }
    const execution = executions.get(key);
    if (!execution || execution.state === 'done') return { ok: true, skipped: true };
    if (outcome === 'saved') {
      const numericId = Number(chromeDownloadId);
      // A settled hold's file is not this hold's: it is handled like a save without a Chrome id.
      if (Number.isInteger(numericId) && numericId > 0 && attach(key, numericId)) {
        return { ok: true, attached: true };
      }
      if (execution.chromeIds.size) return { ok: true, awaiting: true };
      execution.saveReportedAt = now();
      if (!execution.observeOnly) void persist();
      scheduleSaveConfirm(key, execution);
      return { ok: true, awaiting: true };
    }
    if (execution.chromeIds.size) {
      // A file exists: Chrome's state decides, unless nothing is running any more.
      execution.state = 'awaiting';
      await checkAwaiting(key, execution);
      return { ok: true, awaiting: true };
    }
    if (outcome === 'cancelled') return finalize(key, execution, 'release', RELEASE_REASONS.cancelled);
    return finalize(key, execution, 'release', RELEASE_REASONS.failed, errorCode);
  }

  function scheduleSaveConfirm(key, execution) {
    if (saveTimers.has(key)) return;
    const timer = setTimeout(() => {
      saveTimers.delete(key);
      if (execution.state !== 'done' && execution.chromeIds.size === 0) {
        void finalize(key, execution, 'release', RELEASE_REASONS.unconfirmed);
      }
    }, SAVE_CONFIRM_MS);
    if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
    saveTimers.set(key, timer);
  }

  // Access-scoped engines (no per-download hook): the access itself opens a simple hold that the
  // next Chrome download this extension creates settles; a hold that never gets a file is released
  // by the sweep. Returns the access unchanged.
  function holdAccess(access) {
    if (access && typeof access === 'object') {
      const key = openHold(access);
      if (key !== null) accessToKey.set(access, key);
    }
    return access;
  }

  // Links the engine's own job id (an offscreen HLS client id, ...) to the hold holdAccess()
  // opened for this access, so settleApp(appId, ...) and worker-restart retention apply to it.
  function linkAccess(access, appId) {
    if (!access || typeof access !== 'object') return false;
    const key = accessToKey.get(access);
    if (key === undefined) return false;
    linkApp(key, appId);
    return true;
  }

  // Runs one user download action of a simple engine. fn(hold) must call hold.adopt(access) with
  // the access it obtained; the action's result ({ downloadId } / a Chrome id) links the app id.
  async function runHeld(fn) {
    const hold = {
      key: null,
      adopt(access) {
        if (access && typeof access === 'object' && hold.key === null) hold.key = openHold(access);
        return access;
      },
      link(appId) {
        if (hold.key !== null) linkApp(hold.key, appId);
      },
    };
    let result;
    try {
      result = await fn(hold);
    } catch (error) {
      if (hold.key !== null) {
        const execution = executions.get(hold.key);
        if (execution && execution.chromeIds.size === 0) {
          void finalize(hold.key, execution, 'release', isCancelError(error) ? RELEASE_REASONS.cancelled : RELEASE_REASONS.failed);
        }
      }
      throw error;
    }
    if (hold.key !== null) {
      const ids = [];
      if (Number.isInteger(result)) ids.push(result);
      else if (typeof result === 'string') ids.push(result);
      else if (result && typeof result === 'object') {
        for (const field of ['downloadId', 'chromeDownloadId', 'id']) {
          const value = result[field];
          if (Number.isInteger(value) || (typeof value === 'string' && value)) ids.push(value);
        }
        if (result.success === false) {
          const execution = executions.get(hold.key);
          if (execution && execution.chromeIds.size === 0) void finalize(hold.key, execution, 'release', RELEASE_REASONS.failed);
          return result;
        }
      }
      for (const id of ids) linkApp(hold.key, id);
    }
    return result;
  }

  // ---- persistence and recovery -------------------------------------------------------------

  function sweep() {
    const cutoff = now() - UNATTACHED_HOLD_MAX_MS;
    for (const [key, execution] of [...executions.entries()]) {
      if (execution.kind === 'simple' && execution.state !== 'done' && execution.chromeIds.size === 0 && execution.createdAt < cutoff) {
        void finalize(key, execution, 'release', RELEASE_REASONS.failed);
      }
    }
  }

  // This extension's offscreen document outlives a worker stop; its pipeline still reports.
  async function offscreenAlive() {
    try {
      if (typeof chromeApi?.runtime?.getContexts !== 'function') return false;
      const contexts = await chromeApi.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return Array.isArray(contexts) && contexts.length > 0;
    } catch {
      return false;
    }
  }

  async function reconcile(holds) {
    const auth = getAuth();
    let offscreen = null;
    for (const hold of holds) {
      if (!hold || !hold.key || !hold.access || !hold.access.reservationId || executions.has(hold.key)) continue;
      const execution = addExecution(hold.key, hold.access, hold.kind === 'simple' ? 'simple' : 'queue', {
        createdAt: Number(hold.createdAt) || now(),
        state: 'awaiting',
      });
      const chromeIds = Array.isArray(hold.chromeIds) ? hold.chromeIds.filter((id) => Number.isInteger(id) && id > 0) : [];
      for (const chromeId of chromeIds) {
        execution.chromeIds.add(chromeId);
        chromeToKey.set(chromeId, hold.key);
      }
      if (now() - execution.createdAt > MAX_HOLD_AGE_MS) {
        await finalize(hold.key, execution, 'release', RELEASE_REASONS.recovery);
        continue;
      }
      if (!chromeIds.length) {
        const appIds = Array.isArray(hold.appIds) ? hold.appIds.filter((id) => typeof id === 'string' && id) : [];
        if (offscreen === null && execution.kind === 'simple' && appIds.length) offscreen = await offscreenAlive();
        if (execution.kind === 'simple' && appIds.length && offscreen) {
          // The offscreen pipeline that prepares this file is still running and will report.
          execution.state = 'open';
          if (hold.saveReportedAt) execution.saveReportedAt = Number(hold.saveReportedAt) || null;
          for (const appId of appIds) {
            execution.appIds.add(appId);
            appToKey.set(appId, hold.key);
          }
          try {
            if (auth && typeof auth.resumeDownloadAccess === 'function') auth.resumeDownloadAccess(execution.access);
          } catch {}
          if (execution.saveReportedAt) scheduleSaveConfirm(hold.key, execution);
          continue;
        }
        // The worker that prepared this download is gone, so no file will come from it.
        await finalize(hold.key, execution, 'release', RELEASE_REASONS.recovery);
        continue;
      }
      const items = await readItems(chromeIds);
      if (execution.state === 'done') continue;
      const decision = verdict(execution.kind, items);
      if (decision === 'commit') {
        await finalize(hold.key, execution, 'commit', 'download_succeeded');
      } else if (decision === null) {
        // Still downloading: keep the hold alive until Chrome reports the outcome.
        try {
          if (auth && typeof auth.resumeDownloadAccess === 'function') auth.resumeDownloadAccess(execution.access);
        } catch {}
      } else {
        await finalize(hold.key, execution, 'release', isCancelled(items) ? RELEASE_REASONS.cancelled : RELEASE_REASONS.failed);
      }
    }
    void persist();
  }

  async function load() {
    if (!storage || typeof storage.get !== 'function') return;
    let data = null;
    try {
      data = await new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        const maybe = storage.get(TRIAL_HOLDS_STORAGE_KEY, done);
        if (maybe && typeof maybe.then === 'function') maybe.then(done, () => done(null));
      });
    } catch {
      data = null;
    }
    const holds = data && Array.isArray(data[TRIAL_HOLDS_STORAGE_KEY]) ? data[TRIAL_HOLDS_STORAGE_KEY] : [];
    if (holds.length) await reconcile(holds);
  }

  let loaded = false;
  const ready = load()
    .catch(() => {})
    .then(() => {
      loaded = true;
    });

  // Events that woke a restarted worker are handled after the persisted holds are loaded.
  function afterReady(handler) {
    return (arg) => {
      if (loaded) handler(arg);
      else void ready.then(() => handler(arg));
    };
  }

  // Mirror every Chrome id the app's DownloadTaskRegistry attaches to an execution.
  function observeRegistry(registry) {
    if (!registry || typeof registry.attachChromeDownload !== 'function' || registry.__trialReservationObserved) return registry;
    const original = registry.attachChromeDownload;
    registry.attachChromeDownload = function attachChromeDownloadWithTrialReservation(downloadId, chromeDownloadId, ...rest) {
      const result = original.call(this, downloadId, chromeDownloadId, ...rest);
      try {
        attach(downloadId, chromeDownloadId);
      } catch {}
      return result;
    };
    registry.__trialReservationObserved = true;
    return registry;
  }

  try {
    chromeApi?.downloads?.onChanged?.addListener(afterReady(onChromeDownloadChanged));
  } catch {}
  try {
    chromeApi?.downloads?.onCreated?.addListener(afterReady(onChromeDownloadCreated));
  } catch {}
  try {
    const timer = setInterval(sweep, SWEEP_INTERVAL_MS);
    if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  } catch {}

  return {
    track,
    attach,
    settle,
    releaseAccess,
    observeRegistry,
    openHold,
    linkApp,
    settleApp,
    runHeld,
    holdAccess,
    linkAccess,
    ready,
    isTracking: (key) => {
      const execution = executions.get(key);
      return Boolean(execution && !execution.observeOnly);
    },
    _onChanged: onChromeDownloadChanged,
    _onCreated: onChromeDownloadCreated,
    _sweep: sweep,
    _retiredCount: () => retiredChromeIds.size,
  };
}

  globalThis.SerpTrialReservation = Object.freeze({ MAX_RETIRED_CHROME_IDS, MAX_SETTLED_HOLD_KEYS, TRIAL_HOLDS_STORAGE_KEY, SAVE_CONFIRM_MS, UNATTACHED_HOLD_MAX_MS, MAX_HOLD_AGE_MS, CREATED_RECHECK_MS, trialReservationSupported, withTrialReservation, hasTrialReservation, createTrialReservationTracker });
})();
