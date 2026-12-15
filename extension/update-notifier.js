// update-notifier.js
//
// Canonical copy: serp-extensions-v2-app-factory factory/shared-core/files/update-notifier.js.
// Synced byte for byte into every app (factory: `node factory/tools/sync-update-notifier.mjs --write`,
// legacy fleet: `node scripts/update-notifier/sync-update-notifier.mjs --write`). Edit it here only.
//
// Popup banner that tells the user a newer version is out. Release sources are tried in order and the
// first valid answer wins:
//   1. serp.store  GET https://serp.store/api/extensions/latest/<UPDATE_CHECK.productSlug>
//      (GitHub-shaped { tag_name, name, html_url }; CORS *; no request headers, so no preflight).
//   2. GitHub's latest-release API, only when UPDATE_CHECK.fallbackApiUrl names a public repo. It is
//      used when serp.store answers 404, 5xx, any other error, a timeout or an unreadable payload.
// Configs written before productSlug existed keep working: their single releaseApiUrl is the only
// source (a serp.store releaseApiUrl also supplies the slug).
//
// The result is cached per source list (keyed by the URLs), so changing the config never reuses an
// answer from the old endpoint. No host permission is needed: both endpoints send CORS headers.
(function () {
  const STORAGE_CACHE_KEY = "update:lastResultByUrl";
  const STORAGE_DISMISSED_VERSION_KEY = "update:dismissedVersion";
  const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const DEFAULT_TIMEOUT_MS = 8000;
  const BACKGROUND_CHECK_TIMEOUT_MS = 1500;
  const SERP_STORE_API_BASE = "https://serp.store/api/extensions/latest/";
  const SERP_STORE_PAGE_URL = "https://serp.store/account/products";
  const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
  const TAILSGATE_PATTERN = /tailsgate/i;
  const STYLE_ID = "serp-update-notifier-style";
  const VERSION_FOOTER_ID = "serpVersionFooter";

  function normalizeVersion(value) {
    return String(value || "").trim().replace(/^v/i, "").split("+")[0].trim();
  }

  function parseSemverLike(value) {
    const normalized = normalizeVersion(value);
    if (!normalized) return null;
    const parts = normalized.split("-", 2);
    const corePart = parts[0];
    const prePart = parts[1] || "";
    const core = corePart.split(".").map((segment) => {
      const parsed = Number.parseInt(segment, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    if (!core.length || core.every((part) => part === 0 && !/\d/.test(corePart))) {
      return null;
    }
    const pre = prePart
      ? prePart.split(".").map((token) => {
          const parsed = Number.parseInt(token, 10);
          return Number.isFinite(parsed) && String(parsed) === token
            ? parsed
            : String(token || "").toLowerCase();
        })
      : [];
    return { core, pre };
  }

  function comparePreRelease(aPre, bPre) {
    const aHas = Array.isArray(aPre) && aPre.length > 0;
    const bHas = Array.isArray(bPre) && bPre.length > 0;
    if (!aHas && !bHas) return 0;
    if (!aHas) return 1;
    if (!bHas) return -1;
    const max = Math.max(aPre.length, bPre.length);
    for (let i = 0; i < max; i += 1) {
      const aToken = aPre[i];
      const bToken = bPre[i];
      if (aToken === undefined) return -1;
      if (bToken === undefined) return 1;
      if (aToken === bToken) continue;
      const aNumeric = typeof aToken === "number";
      const bNumeric = typeof bToken === "number";
      if (aNumeric && bNumeric) return aToken > bToken ? 1 : -1;
      if (aNumeric && !bNumeric) return -1;
      if (!aNumeric && bNumeric) return 1;
      const compare = String(aToken).localeCompare(String(bToken));
      if (compare !== 0) return compare > 0 ? 1 : -1;
    }
    return 0;
  }

  function compareVersions(aValue, bValue) {
    const a = parseSemverLike(aValue);
    const b = parseSemverLike(bValue);
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    const max = Math.max(a.core.length, b.core.length);
    for (let i = 0; i < max; i += 1) {
      const aPart = Number.isFinite(a.core[i]) ? a.core[i] : 0;
      const bPart = Number.isFinite(b.core[i]) ? b.core[i] : 0;
      if (aPart !== bPart) return aPart > bPart ? 1 : -1;
    }
    return comparePreRelease(a.pre, b.pre);
  }

  function parseProductRepoSlug(siteConfig) {
    try {
      const productUrl = String(siteConfig && siteConfig.PRODUCT_URL ? siteConfig.PRODUCT_URL : "").trim();
      if (!productUrl) return null;
      const parsed = new URL(productUrl);
      const slug = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
      return slug || null;
    } catch (_) {
      return null;
    }
  }

  function isSerpStoreUrl(url) {
    return String(url || "").indexOf(SERP_STORE_API_BASE) === 0;
  }

  function isGithubApiUrl(url) {
    return /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(String(url || ""));
  }

  function manifestName() {
    try {
      return String((chrome.runtime.getManifest() || {}).name || "");
    } catch (_) {
      return "";
    }
  }

  // A Tailsgate build (white-label Skool/Whop) and the SERP app of the same site share a repo name,
  // so a source meant for one must never be used by the other: a Tailsgate build only checks
  // *-tailsgate sources, every other build skips them.
  function sourceMatchesBuild(url, tailsgateBuild) {
    return TAILSGATE_PATTERN.test(String(url || "")) === tailsgateBuild;
  }

  function readConfig() {
    const siteConfig = globalThis.SiteConfig || {};
    const cfg = siteConfig.UPDATE_CHECK || {};
    const owner = String(cfg.repoOwner || "serpapps").trim();
    const repo = String(cfg.repoName || parseProductRepoSlug(siteConfig) || "").trim();
    const repoSlug = owner && repo ? owner + "/" + repo : "";
    const tailsgateBuild = cfg.variant === "tailsgate" || TAILSGATE_PATTERN.test(manifestName());
    const configuredApi = String(cfg.releaseApiUrl || "").trim();
    const configuredPage = String(cfg.releasePageUrl || "").trim();

    let productSlug = String(cfg.productSlug || "").trim();
    if (!productSlug && isSerpStoreUrl(configuredApi)) productSlug = configuredApi.slice(SERP_STORE_API_BASE.length);
    if (!SLUG_PATTERN.test(productSlug)) productSlug = "";

    const sources = [];
    if (productSlug) {
      sources.push({
        kind: "serp-store",
        apiUrl: SERP_STORE_API_BASE + productSlug,
        pageUrl: isSerpStoreUrl(configuredApi) && configuredPage ? configuredPage : SERP_STORE_PAGE_URL
      });
    }
    const fallbackApi = String(cfg.fallbackApiUrl || "").trim();
    if (fallbackApi && isGithubApiUrl(fallbackApi)) {
      sources.push({
        kind: "github",
        apiUrl: fallbackApi,
        pageUrl: String(cfg.fallbackPageUrl || "").trim() || fallbackApi.replace("https://api.github.com/repos/", "https://github.com/")
      });
    }
    // Pre-productSlug configs: the one configured endpoint (GitHub, or the repo's GitHub default).
    if (!sources.length) {
      const legacyApi =
        configuredApi || (repoSlug ? "https://api.github.com/repos/" + repoSlug + "/releases/latest" : "");
      if (legacyApi) {
        sources.push({
          kind: isSerpStoreUrl(legacyApi) ? "serp-store" : "github",
          apiUrl: legacyApi,
          pageUrl: configuredPage || (repoSlug ? "https://github.com/" + repoSlug + "/releases/latest" : "")
        });
      }
    }

    const usable = sources.filter((source) => sourceMatchesBuild(source.apiUrl, tailsgateBuild));
    return {
      enabled: cfg.enabled !== false,
      productSlug,
      tailsgateBuild,
      sources: usable,
      skippedSources: sources.length - usable.length,
      releaseUrl: usable.length ? usable[0].pageUrl : configuredPage || null,
      checkIntervalMs:
        Number.isFinite(Number(cfg.checkIntervalMs)) && Number(cfg.checkIntervalMs) > 0
          ? Number(cfg.checkIntervalMs)
          : DEFAULT_CHECK_INTERVAL_MS,
      requestTimeoutMs:
        Number.isFinite(Number(cfg.requestTimeoutMs)) && Number(cfg.requestTimeoutMs) > 0
          ? Number(cfg.requestTimeoutMs)
          : DEFAULT_TIMEOUT_MS
    };
  }

  function getStorage(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (data) => {
          if (chrome.runtime.lastError) {
            resolve({});
            return;
          }
          resolve(data || {});
        });
      } catch (_) {
        resolve({});
      }
    });
  }

  function setStorage(value) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(value, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  async function tryBackgroundUpdateCheck() {
    return await new Promise((resolve) => {
      let settled = false;
      let timeoutId = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timeoutId) clearTimeout(timeoutId);
        resolve(value);
      };
      // Most backgrounds have no "update/check" handler, and an onMessage listener that returns
      // true for unknown actions keeps the request open forever. Fall back to the direct release
      // lookup after a short wait instead of never showing the banner.
      timeoutId = setTimeout(() => finish(null), BACKGROUND_CHECK_TIMEOUT_MS);
      try {
        chrome.runtime.sendMessage({ action: "update/check" }, (response) => {
          if (chrome.runtime.lastError) {
            finish(null);
            return;
          }
          if (response && response.success) {
            finish(response);
            return;
          }
          finish(null);
        });
      } catch (_) {
        finish(null);
      }
    });
  }

  // Installed version in the popup footer, so customers can tell support which build they run.
  function renderVersionFooter() {
    try {
      if (!document || document.getElementById(VERSION_FOOTER_ID)) return;
      const version = String((chrome.runtime.getManifest() || {}).version || "").trim();
      if (!version) return;
      const footer = document.createElement("div");
      footer.id = VERSION_FOOTER_ID;
      footer.className = "serp-version-footer";
      footer.textContent = "v" + version;
      footer.setAttribute("style", "margin-top:10px;text-align:center;font-size:11px;opacity:0.6;");
      const container = document.querySelector(".container") || document.body;
      if (container) container.appendChild(footer);
    } catch (_) {}
  }

  // Banner colours when the popup defines no --brand-accent. UPDATE_CHECK.accentColor /
  // accentBackground override them (LinkedIn keeps its blue).
  function bannerColors() {
    const cfg = (globalThis.SiteConfig && globalThis.SiteConfig.UPDATE_CHECK) || {};
    const accent = String(cfg.accentColor || "");
    const background = String(cfg.accentBackground || "");
    return {
      accent: /^#[0-9a-f]{3,8}$/i.test(accent) ? accent : "#15d5ff",
      background: /^rgba?\([0-9., ]+\)$/i.test(background) ? background : "rgba(21,213,255,0.1)"
    };
  }

  function ensureStyle() {
    if (!document || document.getElementById(STYLE_ID)) return;
    const colors = bannerColors();
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      ".update-notice{margin-top:14px;padding:10px;border:1px solid var(--brand-accent," + colors.accent + ");border-radius:6px;background:" + colors.background + ";}",
      ".update-notice-text{color:var(--text-primary,#fff);font-size:12px;line-height:1.4;}",
      ".update-notice-actions{margin-top:8px;display:flex;align-items:center;gap:8px;}",
      ".update-notice-link{color:var(--brand-accent," + colors.accent + ");text-decoration:none;font-size:12px;font-weight:700;}",
      ".update-notice-link:hover{text-decoration:underline;}",
      ".update-notice-dismiss{margin-left:auto;border:1px solid var(--border-dark,#333);background:var(--bg-darker,#2a2a2a);color:var(--text-subtle,#ccc);border-radius:4px;font-size:11px;padding:4px 8px;cursor:pointer;}",
      ".update-notice-dismiss:hover{border-color:var(--brand-accent," + colors.accent + ");color:var(--text-primary,#fff);}"
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureBannerElement() {
    const existing = document.getElementById("updateNotice");
    if (existing) return existing;
    const container = document.querySelector(".container") || document.body;
    if (!container) return null;
    const root = document.createElement("div");
    root.id = "updateNotice";
    root.className = "update-notice hidden";
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    root.innerHTML = [
      '<div id="updateNoticeText" class="update-notice-text"></div>',
      '<div class="update-notice-actions">',
      '<a id="updateNoticeLink" class="update-notice-link" href="#" target="_blank" rel="noopener noreferrer">View update</a>',
      '<button id="updateNoticeDismiss" class="update-notice-dismiss" type="button">Dismiss</button>',
      "</div>"
    ].join("");
    container.appendChild(root);
    return root;
  }

  function extractReleaseVersion(payload) {
    const candidates = [
      payload && payload.tag_name ? payload.tag_name : "",
      payload && payload.name ? payload.name : ""
    ]
      .map((value) => normalizeVersion(value))
      .filter(Boolean);
    for (const candidate of candidates) {
      if (/\d/.test(candidate) && parseSemverLike(candidate)) return candidate;
    }
    return null;
  }

  function safeReleaseUrl(value, fallback) {
    const url = String(value || "").trim();
    return /^https:\/\//i.test(url) ? url : fallback || null;
  }

  // One source: a valid version, or an error that moves on to the next source.
  async function fetchRelease(source, timeoutMs) {
    let controller = null;
    let timeoutId = null;
    try {
      if (typeof AbortController !== "undefined") {
        controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      }
      const init = {
        method: "GET",
        signal: controller ? controller.signal : undefined,
        cache: "no-store"
      };
      // GitHub wants its media type; serp.store gets a plain GET (no preflight, no GitHub headers).
      if (source.kind === "github") {
        init.headers = {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28"
        };
      }
      const response = await fetch(source.apiUrl, init);
      if (!response || !response.ok) {
        const status = response ? response.status : 0;
        return { latestVersion: null, error: (status === 404 ? "No release found" : "Release lookup failed") + " (" + status + ")." };
      }
      const payload = await response.json();
      const latestVersion = extractReleaseVersion(payload);
      if (!latestVersion) return { latestVersion: null, error: "Release payload has no version." };
      return {
        latestVersion,
        releaseUrl: safeReleaseUrl(payload && payload.html_url, source.pageUrl),
        error: null
      };
    } catch (error) {
      return { latestVersion: null, error: error && error.message ? error.message : "Update check failed." };
    } finally {
      try {
        if (timeoutId) clearTimeout(timeoutId);
      } catch (_) {}
    }
  }

  // Tries the sources in order; the first valid answer wins.
  async function fetchFromSources(config) {
    const errors = [];
    for (const source of config.sources) {
      const result = await fetchRelease(source, config.requestTimeoutMs);
      if (result.latestVersion) {
        return { latestVersion: result.latestVersion, releaseUrl: result.releaseUrl, source: source.kind, apiUrl: source.apiUrl, error: null };
      }
      errors.push(source.kind + ": " + result.error);
    }
    return {
      latestVersion: null,
      releaseUrl: config.releaseUrl || null,
      source: null,
      apiUrl: null,
      error: errors.length ? errors.join("; ") : "No release source configured."
    };
  }

  function sourcesKey(config) {
    return config.sources.map((source) => source.apiUrl).join(" ");
  }

  async function checkForUpdates() {
    const config = readConfig();
    const currentVersion = normalizeVersion(chrome.runtime.getManifest().version);
    if (!config.enabled || !config.sources.length) {
      return {
        hasUpdate: false,
        currentVersion: currentVersion,
        latestVersion: currentVersion,
        releaseUrl: config.releaseUrl || null,
        source: config.enabled ? "no-source" : "disabled"
      };
    }

    const bgResult = await tryBackgroundUpdateCheck();
    if (bgResult && typeof bgResult.hasUpdate === "boolean") {
      return {
        hasUpdate: !!bgResult.hasUpdate,
        currentVersion: normalizeVersion(bgResult.currentVersion || currentVersion),
        latestVersion: normalizeVersion(bgResult.latestVersion || ""),
        releaseUrl: bgResult.releaseUrl || config.releaseUrl || null,
        source: "background",
        error: bgResult.error || null
      };
    }

    const key = sourcesKey(config);
    const stored = await getStorage([STORAGE_CACHE_KEY]);
    const cached = stored && stored[STORAGE_CACHE_KEY] && typeof stored[STORAGE_CACHE_KEY] === "object" ? stored[STORAGE_CACHE_KEY] : null;
    const cacheFresh =
      cached &&
      cached.key === key &&
      cached.result &&
      Number(cached.checkedAt) > 0 &&
      Date.now() - Number(cached.checkedAt) < config.checkIntervalMs;

    let releaseResult = null;
    let source = "network";
    if (cacheFresh) {
      releaseResult = cached.result;
      source = "cache";
    } else {
      releaseResult = await fetchFromSources(config);
      await setStorage({ [STORAGE_CACHE_KEY]: { key: key, checkedAt: Date.now(), result: releaseResult } });
    }

    const latestVersion = normalizeVersion(releaseResult && releaseResult.latestVersion ? releaseResult.latestVersion : "");
    const hasUpdate = latestVersion && currentVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;

    return {
      hasUpdate: !!hasUpdate,
      currentVersion: currentVersion,
      latestVersion: latestVersion || null,
      releaseUrl: (releaseResult && releaseResult.releaseUrl) || config.releaseUrl || null,
      source: source,
      releaseSource: releaseResult ? releaseResult.source : null,
      error: releaseResult && releaseResult.error ? releaseResult.error : null
    };
  }

  async function showUpdateBannerIfNeeded() {
    ensureStyle();
    const root = ensureBannerElement();
    if (!root) return;

    const textEl = root.querySelector("#updateNoticeText");
    const linkEl = root.querySelector("#updateNoticeLink");
    const dismissEl = root.querySelector("#updateNoticeDismiss");
    if (!textEl || !linkEl || !dismissEl) return;

    const result = await checkForUpdates();
    if (!result || !result.hasUpdate || !result.latestVersion) {
      root.classList.add("hidden");
      return;
    }

    const dismissed = await getStorage([STORAGE_DISMISSED_VERSION_KEY]);
    const dismissedVersion = normalizeVersion(dismissed && dismissed[STORAGE_DISMISSED_VERSION_KEY]);
    if (dismissedVersion && dismissedVersion === normalizeVersion(result.latestVersion)) {
      root.classList.add("hidden");
      return;
    }

    const current = normalizeVersion(result.currentVersion) || "current";
    const latest = normalizeVersion(result.latestVersion) || "latest";
    textEl.textContent = "Update available: v" + latest + " (installed v" + current + ")";
    linkEl.setAttribute("href", result.releaseUrl || "#");

    dismissEl.addEventListener("click", async () => {
      await setStorage({ [STORAGE_DISMISSED_VERSION_KEY]: latest });
      root.classList.add("hidden");
    });

    root.classList.remove("hidden");
  }

  // Exposed for tests and support diagnostics; nothing in the popup depends on it.
  globalThis.SerpUpdateNotifier = {
    compareVersions: compareVersions,
    readConfig: readConfig,
    checkForUpdates: checkForUpdates
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderVersionFooter);
    document.addEventListener("DOMContentLoaded", showUpdateBannerIfNeeded);
  } else {
    renderVersionFooter();
    showUpdateBannerIfNeeded();
  }
})();
