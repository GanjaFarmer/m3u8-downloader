// site-config.js
// Centralized configuration for M3U8 extension: brand colors and service endpoints

(function () {
  const SiteConfig = {
    SITE_NAME: "M3U8",
    POPUP_TITLE: "Downloader for M3U8",
    activationHeading: "Get started in seconds",
    activationTitle: "Activate Video Downloader for M3U8",
    // Auth (SERP OTP + entitlements via https://auth.serp.co)
    AUTH: {
      baseUrl: "https://auth.serp.co",
      // IMPORTANT: entitlement is the canonical product slug (no "2").
      entitlement: "m3u8-downloader",
      storagePrefix: "m3u8-downloader",
      requiresCode: true,
    },
    // Service/config values
    WORKER_URL: "",
    GUMROAD_PRODUCT_ID: "",
    GH_LICENSE_ID: "",
    // Public product page for "Buy Product Key" link
    PRODUCT_URL: "https://serp.ly/m3u8-downloader?utm_source=extension&utm_medium=in_app&utm_campaign=m3u8-downloader",
    // Popup update notifier (GitHub releases)
    UPDATE_CHECK: {
      enabled: true,
      provider: "serp-store",
      productSlug: "m3u8-downloader",
      repoOwner: "serpapps",
      repoName: "m3u8-downloader",
      checkIntervalMs: 6 * 60 * 60 * 1000,
      requestTimeoutMs: 8000,
      releaseApiUrl: "https://serp.store/api/extensions/latest/m3u8-downloader",
      releasePageUrl: "https://serp.store/account/products",
      fallbackApiUrl: "https://api.github.com/repos/serpapps/m3u8-downloader/releases/latest",
      fallbackPageUrl: "https://github.com/serpapps/m3u8-downloader/releases/latest"
    },
    // Logging level: 'none' | 'error' | 'warn' | 'log' | 'debug'
    LOG_LEVEL: "debug",
    // Mirror content/popup logs into background console
    LOG_MIRROR_TO_BG: true,
    LOG_FULL_MANIFEST: true,
    // Entitlement aliases accepted for activation (none for this app)
    AUTH_ENTITLEMENT_ALIASES: [],
    // Brand colors used across popup and in-page UI
    COLORS: {
      brandAccent: "#0ea5e9",
      brandAccentHover: "#0b73b9",
      bgDark: "#1b1b1b",
      bgDarker: "#2a2a2a",
      borderDark: "#333",
      inputBorder: "#555",
      textPrimary: "#ffffff",
      textMuted: "#999999",
      textSubtle: "#cccccc",
      success: "#4caf50",
      error: "#f44336",
      info: "#2196f3",
      lightBg: "#ffffff",
      lightBorder: "#e9ecef",
      lightMutedText: "#6c757d",
      lightPanelBg: "#f8f9fa",
      lightMutedText2: "#95a5a6",
      darkTextStrong: "#2c3e50",
    },
  };

  function toCssVarName(colorKey = "") {
    return String(colorKey)
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/_/g, "-")
      .toLowerCase();
  }

  function applyThemeVariables(
    doc = typeof document !== "undefined" ? document : null,
    colors = SiteConfig.COLORS,
    styleId = "site-theme-vars"
  ) {
    if (!doc) return;
    try {
      if (doc.getElementById(styleId)) return;
      const styleElement = doc.createElement("style");
      styleElement.id = styleId;
      const cssVars = Object.entries(colors || {})
        .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
        .map(([key, value]) => `--${toCssVarName(key)}:${String(value)};`)
        .join("\n        ");
      styleElement.textContent = `:root{\n        ${cssVars}\n      }`;
      (doc.head || doc.documentElement).appendChild(styleElement);
    } catch {}
  }

  try {
    globalThis.SiteConfig = SiteConfig;
  } catch {}

  // Compatibility for auth/* scripts (used by auth.js + auth-ui.js)
  try {
    SiteConfig.AUTH_BASE_URL = SiteConfig.AUTH && SiteConfig.AUTH.baseUrl;
    SiteConfig.AUTH_ENTITLEMENT = SiteConfig.AUTH && SiteConfig.AUTH.entitlement;
    SiteConfig.AUTH_STORAGE_PREFIX = SiteConfig.AUTH && SiteConfig.AUTH.storagePrefix;
    SiteConfig.AUTH_ENTITLEMENT_ALIASES = Array.isArray(SiteConfig.AUTH_ENTITLEMENT_ALIASES)
      ? [...new Set(SiteConfig.AUTH_ENTITLEMENT_ALIASES.map((item) => String(item).trim()).filter(Boolean))]
      : [];
  } catch {}

  try {
    if (typeof document !== "undefined")
      applyThemeVariables(document, SiteConfig.COLORS, "serp-auth-theme-vars");
  } catch {}
  try {
    globalThis.applySiteThemeVariables = applyThemeVariables;
  } catch {}
  try {
    globalThis.applyVDPThemeVariables = applyThemeVariables;
  } catch {}
  try {
    applyThemeVariables();
  } catch {}

  try {
    const levelMap = { none: "silent", error: "error", warn: "warn", log: "info", info: "info", debug: "debug" };
    const mappedLevel = levelMap[String(SiteConfig.LOG_LEVEL || "").toLowerCase()];
    if (mappedLevel) {
      globalThis.VDP_LOG_LEVEL = mappedLevel;
    }
  } catch {}
})();

