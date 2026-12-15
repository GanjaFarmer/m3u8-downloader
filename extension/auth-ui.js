// auth-ui.js - shared OTP auth UI wiring for legacy popup.html
// This runs after popup.js to override old license-key handlers and normalize UI.

// Support deep link: help center / support chat URL carrying product, entitlement, extension
// version, access mode and last auth error code so support sees the context. Only short
// [A-Za-z0-9._:+-] tokens are accepted, so an email address or token can never be added.
(function (root) {
  const DEFAULT_SUPPORT_BASE_URL = "https://help.serp.store/en/";
  const ACCESS_MODES = ["paid", "trial", "unknown", "none"];

  function cleanToken(value, maxLength) {
    const text = String(value === undefined || value === null ? "" : value).trim();
    if (!text || text.length > maxLength || !/^[A-Za-z0-9._:+-]+$/.test(text)) return "";
    return text;
  }

  function buildSupportUrl(context, baseUrl) {
    const ctx = context || {};
    // Never let a missing URL global (test sandboxes, old engines) stop the popup auth UI.
    if (typeof URL !== "function") return String(baseUrl || DEFAULT_SUPPORT_BASE_URL);
    let url;
    try {
      url = new URL(baseUrl || DEFAULT_SUPPORT_BASE_URL);
    } catch (_) {
      url = new URL(DEFAULT_SUPPORT_BASE_URL);
    }
    const params = [
      ["product", cleanToken(ctx.product, 80)],
      ["ent", cleanToken(ctx.entitlement, 80)],
      ["v", cleanToken(ctx.version, 32)],
      ["access", ACCESS_MODES.indexOf(ctx.access) >= 0 ? ctx.access : ""],
      ["err", cleanToken(ctx.errorCode, 40)],
    ];
    params.forEach(([key, value]) => {
      if (value) url.searchParams.set(key, value);
    });
    return url.toString();
  }

  root.SerpSupportLink = Object.freeze({ DEFAULT_SUPPORT_BASE_URL, buildSupportUrl });
})(globalThis);

(function () {
  const Auth = globalThis.Auth;
  const SiteConfig = globalThis.SiteConfig || {};
  const siteName = SiteConfig.SITE_NAME || "Downloader";
  const HELP_BASE_URL = SiteConfig.HELP_URL || SiteConfig.helpUrl || globalThis.SerpSupportLink.DEFAULT_SUPPORT_BASE_URL;
  const HELP_LABEL = SiteConfig.helpLinkLabel || "Need help?";

  function staticSupportContext() {
    let version = "";
    try { version = String(chrome.runtime.getManifest().version || ""); } catch {}
    let product = SiteConfig.PRODUCT_SLUG || "";
    if (!product) {
      try { product = new URL(String(SiteConfig.PRODUCT_URL || "")).pathname.split("/").filter(Boolean).pop() || ""; } catch {}
    }
    return {
      product,
      entitlement: (globalThis.Auth && globalThis.Auth.config && globalThis.Auth.config.entitlementName) || SiteConfig.AUTH_ENTITLEMENT || "",
      version,
    };
  }

  let supportContext = staticSupportContext();
  const HELP_URL = globalThis.SerpSupportLink.buildSupportUrl(supportContext, HELP_BASE_URL);

  function applySupportHref(link) {
    try { link.href = globalThis.SerpSupportLink.buildSupportUrl(supportContext, HELP_BASE_URL); } catch {}
  }

  function markSupportLink(link) {
    link.setAttribute("data-serp-support-link", "1");
    applySupportHref(link);
    // Re-read access mode and last error right before the customer leaves for support.
    link.addEventListener("mousedown", () => { void refreshSupportLinks(); });
  }

  async function refreshSupportLinks() {
    try {
      // globalThis.Auth: some popups resolve Auth lazily (skool/sprout getAuth()).
      const auth = globalThis.Auth;
      if (auth && typeof auth.getSupportContext === "function") {
        const ctx = await auth.getSupportContext();
        supportContext = { ...supportContext, ...Object.fromEntries(Object.entries(ctx || {}).filter(([, v]) => v)) };
        supportContext.access = ctx && ctx.access ? ctx.access : supportContext.access;
        supportContext.errorCode = ctx && ctx.errorCode ? ctx.errorCode : "";
      }
    } catch {}
    try {
      document.querySelectorAll('[data-serp-support-link="1"]').forEach(applySupportHref);
    } catch {}
  }


  // Failsafe: never leave the boot splash stuck forever (some popups can hang on auth/network).
  try {
    const bootSplash = document.getElementById("bootSplash");
    if (bootSplash) {
      setTimeout(() => { try { bootSplash.classList.add("hidden"); } catch {} }, 2500);
    }
  } catch {}
  const ACTIVATION_STYLES = `
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-dark);
}

.header h1,
.header h2 {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  margin: 0;
  color: var(--text-primary) !important;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.header > :first-child {
  flex: 1 1 auto;
  min-width: 0;
}

.header-right,
.auth-status,
#helpBtn,
.help-btn,
#helpTextDisplay,
.help-text-display,
#helpSection,
#quickHelpBtn,
#quickHelpBanner,
.quick-help-banner,
.help-icon-btn {
  display: none !important;
}

.need-help-link {
  color: var(--text-muted);
  text-decoration: none;
  font-size: 13px;
}

.need-help-link:hover {
  color: var(--text-subtle);
}

.top-help-link {
  margin-left: auto;
  margin-top: 0;
  align-self: center;
  flex: 0 0 auto;
  white-space: nowrap;
  padding-left: 10px;
}

/* Popup-shell compatibility (social/capture layouts) */
body[data-auth-screen="visible"] {
  margin: 0 !important;
  width: 400px !important;
  min-height: auto !important;
  overflow-x: hidden !important;
}

body[data-auth-screen="visible"] .bg-orbit {
  display: none !important;
}

body[data-auth-screen="visible"] .popup-shell {
  width: 400px !important;
  min-height: 200px !important;
  padding: 16px !important;
  background: var(--bg-dark) !important;
  color: var(--text-primary) !important;
}

body[data-auth-screen="visible"] .popup-shell > #bootSplash,
body[data-auth-screen="visible"] .popup-shell > .boot-splash,
body[data-auth-screen="visible"] .popup-shell > #status,
body[data-auth-screen="visible"] .popup-shell > .status {
  display: none !important;
}

body[data-auth-screen="visible"] .popup-shell .kicker,
body[data-auth-screen="visible"] .popup-shell .subtitle,
body[data-auth-screen="visible"] .popup-shell .ghost-btn {
  display: none !important;
}

#activationSection:not(.hidden) ~ #mainContent {
  display: none !important;
}

.activation-section {
  position: relative;
  overflow: hidden;
  padding: 0 !important;
  border-radius: 16px;
  border: 1px solid var(--border-dark) !important;
  background:
    radial-gradient(circle at 20% -10%, rgba(80, 108, 240, 0.14), transparent 45%),
    radial-gradient(circle at 90% 120%, rgba(80, 108, 240, 0.1), transparent 45%),
    var(--bg-dark) !important;
}

.activation-ambient {
  position: absolute;
  width: 420px;
  height: 420px;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -52%);
  border-radius: 50%;
  background: radial-gradient(circle, color-mix(in srgb, var(--brand-accent) 25%, transparent) 0%, transparent 72%);
  pointer-events: none;
  z-index: 0;
}

.activation-panel {
  position: relative;
  z-index: 1;
  padding: 24px 22px 20px;
}

.activation-icon-badge {
  width: 48px;
  height: 48px;
  border-radius: 12px;
  background: linear-gradient(135deg, var(--brand-accent), var(--brand-accent-hover));
  box-shadow: 0 8px 28px color-mix(in srgb, var(--brand-accent) 36%, transparent);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 16px;
}

.activation-icon-badge svg {
  width: 24px;
  height: 24px;
  color: var(--text-primary);
}

.activation-header h2 {
  color: var(--text-primary);
  font-size: 22px;
  line-height: 1.15;
  margin: 0 0 10px 0;
  text-align: left;
}

.activation-subtitle {
  color: var(--text-subtle);
  margin: 0 0 18px 0;
  font-size: 13px;
  line-height: 1.5;
  text-align: left;
}

.trial-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  color: var(--success);
  background: color-mix(in srgb, var(--success) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--success) 35%, transparent);
  padding: 6px 11px;
  border-radius: 999px;
  margin-bottom: 18px;
}

.trial-pill svg {
  width: 14px;
  height: 14px;
}

.activation-form {
  width: 100%;
}

.input-group {
  margin-bottom: 14px;
}

.input-group label {
  display: block;
  color: var(--text-subtle);
  font-size: 13px;
  margin-bottom: 8px;
  font-weight: 600;
}

.input-wrapper {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--input-border) !important;
  border-radius: 10px;
  background: var(--bg-darker) !important;
  box-sizing: border-box;
}

.input-icon {
  position: static;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  pointer-events: none;
  flex: 0 0 18px;
  order: -1;
}

.input-icon svg {
  width: 18px;
  height: 18px;
  display: block;
}

.input-wrapper input {
  width: 100%;
  min-width: 0;
  height: 100%;
  margin: 0 !important;
  padding: 0 !important;
  line-height: 42px !important;
  border: 0 !important;
  border-radius: 0;
  background: transparent !important;
  appearance: none;
  -webkit-appearance: none;
  transform: none;
  color: var(--text-primary) !important;
  font-family: inherit;
  font-size: 14px;
  font-weight: 500;
  box-sizing: border-box;
}

.input-wrapper input::placeholder {
  color: var(--text-muted);
}

.input-wrapper:focus-within {
  border-color: color-mix(in srgb, var(--brand-accent) 65%, var(--input-border)) !important;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand-accent) 25%, transparent);
}

.input-wrapper input:focus {
  outline: none;
  box-shadow: none;
}

.activation-actions {
  display: grid;
  gap: 10px;
  margin-top: 2px;
}

.activate-btn {
  width: 100%;
  padding: 13px;
  background: var(--brand-accent) !important;
  color: var(--text-primary) !important;
  border: none !important;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  transition: background 0.2s ease, box-shadow 0.2s ease, transform 0.1s ease;
}

.activate-btn:hover:not(:disabled) {
  background: var(--brand-accent-hover) !important;
  box-shadow: 0 8px 24px color-mix(in srgb, var(--brand-accent) 28%, transparent);
}

.activate-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.activate-btn:disabled {
  opacity: 0.62;
  cursor: not-allowed;
}

.activation-actions .secondary {
  background: var(--bg-darker) !important;
  border: 1px solid var(--border-dark) !important;
  color: var(--text-primary) !important;
}

.activation-actions .secondary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--brand-accent) 20%, var(--bg-darker)) !important;
  border-color: color-mix(in srgb, var(--brand-accent) 50%, var(--border-dark)) !important;
  box-shadow: none;
}

.activation-status {
  padding: 10px;
  border-radius: 10px;
  margin: 14px 0;
  font-size: 13px;
  font-weight: 600;
  text-align: center;
}

.activation-status.success {
  background: color-mix(in srgb, var(--success) 14%, transparent);
  color: var(--success);
  border: 1px solid color-mix(in srgb, var(--success) 38%, transparent);
}

.activation-status.error {
  background: color-mix(in srgb, var(--error) 14%, transparent);
  color: var(--error);
  border: 1px solid color-mix(in srgb, var(--error) 38%, transparent);
}

.activation-status.info {
  background: color-mix(in srgb, var(--info) 14%, transparent);
  color: var(--info);
  border: 1px solid color-mix(in srgb, var(--info) 38%, transparent);
}

.signed-in-panel {
  margin: 0 0 12px 0;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--info, #7aa2ff) 38%, transparent);
  background: color-mix(in srgb, var(--info, #7aa2ff) 10%, transparent);
  font-size: 12px;
  line-height: 1.4;
}

.signed-in-panel strong {
  word-break: break-all;
}

.signed-in-hint {
  margin-top: 4px;
  color: var(--text-muted);
}

.signed-in-switch {
  margin-top: 8px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--brand-accent, #7aa2ff);
  font-size: 12px;
  font-weight: 700;
  text-decoration: underline;
  cursor: pointer;
}

.upgrade-link {
  display: block;
  text-align: center;
  margin-top: 6px;
  font-size: 13px;
  color: var(--text-muted);
  text-decoration: none;
}

.upgrade-link span {
  color: var(--brand-accent);
  font-weight: 700;
}

.upgrade-link:hover span {
  color: color-mix(in srgb, var(--brand-accent) 85%, white 15%);
}

.quick-help-link {
  color: var(--brand-accent);
  text-decoration: underline;
  white-space: nowrap;
}

.hidden {
  display: none !important;
}
`;

  function setStatus(el, message, type) {
    if (!el) return;
    el.textContent = message || "";
    el.className = "activation-status";
    if (type) {
      el.classList.add(type);
      el.classList.add("status-" + type);
    }
    el.classList.remove("hidden");
    if (type !== "success") {
      try { clearTimeout(el.__hideTimer); } catch {}
      el.__hideTimer = setTimeout(() => {
        try { el.classList.add("hidden"); } catch {}
      }, 5000);
    }
  }

  function ensureActivationStyles() {
    if (document.getElementById("serp-auth-ui-styles")) return;
    const style = document.createElement("style");
    style.id = "serp-auth-ui-styles";
    style.textContent = ACTIVATION_STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  function renderActivationSection(activationSection, buyHref) {
    const activationHeading = SiteConfig.activationHeading || "Get started in seconds";
    const activationSubtitle =
      SiteConfig.activationSubtitle ||
      "Enter your email to activate the extension. We'll send a quick verification code - no password needed.";
    const sendLabel = SiteConfig.sendCodeLabel || "Send verification code";
    const verifyLabel = SiteConfig.verifyCodeLabel || "Verify & Continue";
    const upgradePrefixText = SiteConfig.upgradePrefixText || "Want unlimited downloads?";
    const buyLabel = SiteConfig.buyLinkLabel || "Get a license ->";
    const trialPillText = SiteConfig.trialPillText || "3 free downloads every week";

    activationSection.innerHTML = `
      <div class="activation-ambient" aria-hidden="true"></div>
      <div class="activation-panel">
        <div class="activation-icon-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"/>
          </svg>
        </div>
        <div class="activation-header">
          <h2>${activationHeading}</h2>
          <p class="activation-subtitle">${activationSubtitle}</p>
        </div>
        <div class="trial-pill" role="status" aria-live="polite">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
          </svg>
          ${trialPillText}
        </div>
        <div class="activation-form">
        <div id="signedInPanel" class="signed-in-panel hidden" role="status" aria-live="polite">
          <div class="signed-in-line">Signed in as <strong id="signedInEmail"></strong></div>
          <div class="signed-in-hint" id="signedInHint">No purchase found for this email \u2014 use the email you checked out with.</div>
          <button type="button" id="useDifferentEmailBtn" class="signed-in-switch">Use a different email</button>
        </div>
        <div class="input-group">
          <label for="emailInput">Email address</label>
          <div class="input-wrapper">
            <input type="email" id="emailInput" placeholder="you@example.com" autocomplete="email" />
            <span class="input-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 01-2.25 2.25h-15a2.25 2.25 0 01-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25m19.5 0v.243a2.25 2.25 0 01-1.07 1.916l-7.5 4.615a2.25 2.25 0 01-2.36 0L3.32 8.91a2.25 2.25 0 01-1.07-1.916V6.75"/>
              </svg>
            </span>
          </div>
        </div>
        <div class="input-group hidden" id="codeGroup">
          <label for="codeInput">Verification Code</label>
          <div class="input-wrapper">
            <input type="text" id="codeInput" placeholder="123456" inputmode="numeric" autocomplete="one-time-code" />
            <span class="input-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 7.5V6a3 3 0 10-6 0v1.5m6 0h-6m6 0h1.5A1.5 1.5 0 0118 9v9a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 016 18V9a1.5 1.5 0 011.5-1.5H9"/>
              </svg>
            </span>
          </div>
        </div>
        <div class="activation-actions">
          <button id="sendCodeBtn" class="activate-btn" type="button">${sendLabel}</button>
          <button id="activateBtn" class="activate-btn hidden" type="button">${verifyLabel}</button>
        </div>
        <div id="activationStatus" class="activation-status hidden"></div>
        <a href="#" id="buyKeyLink" class="upgrade-link" target="_blank">${upgradePrefixText} <span>${buyLabel}</span></a>
        </div>
      </div>
    `;

    const link = activationSection.querySelector("#buyKeyLink");
    const url = SiteConfig.PRODUCT_URL || buyHref || "";

    if (link) {
      if (url) {
        link.setAttribute("href", url);
      } else {
        link.remove();
      }
    }
  }


  // Sign-in prompt (2026-12-01, docs/plans/active/2026-12-01-sign-in-required-download.md): a
  // download refused because nobody is signed in opens this popup; say why above the email form.
  const SIGN_IN_PROMPT_TEXT = "Sign in to download. Enter your email below and we'll send you a sign-in code.";
  function showSignInPromptNotice(activationSection) {
    const auth = globalThis.Auth;
    if (!activationSection || !auth || typeof auth.consumeSignInPrompt !== "function") return;
    const render = () => {
      let notice = activationSection.querySelector("#signInPromptNotice");
      if (!notice) {
        notice = document.createElement("div");
        notice.id = "signInPromptNotice";
        notice.setAttribute("role", "alert");
        notice.style.cssText =
          "margin:0 0 12px;padding:10px 12px;border-radius:8px;border:1px solid #f5a623;background:#fff4e5;color:#7a4b00;font-size:13px;font-weight:600;line-height:1.4;text-align:left;";
        const form = activationSection.querySelector(".activation-form");
        if (form && form.parentNode) form.parentNode.insertBefore(notice, form);
        else activationSection.insertBefore(notice, activationSection.firstChild);
      }
      notice.textContent = SIGN_IN_PROMPT_TEXT;
      try {
        const email = activationSection.querySelector("#emailInput");
        if (email && !email.value) email.focus();
      } catch {}
    };
    const check = () => {
      Promise.resolve(auth.consumeSignInPrompt())
        .then((prompt) => {
          if (prompt) render();
        })
        .catch(() => {});
    };
    check();
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        const key = auth.signInPromptKey;
        if (area === "local" && key && changes && changes[key] && changes[key].newValue) check();
      });
    } catch {}
  }

  function injectTopHelpLink() {
    if (!HELP_URL || document.getElementById("needHelpTopLink")) return;

    const helpLink = document.createElement("a");
    helpLink.id = "needHelpTopLink";
    helpLink.className = "need-help-link top-help-link";
    markSupportLink(helpLink);
    helpLink.target = "_blank";
    helpLink.rel = "noopener noreferrer";
    helpLink.textContent = HELP_LABEL;

    const header = document.querySelector(".header");
    if (header) {
      header.appendChild(helpLink);
      return;
    }

    const headerTitle = document.querySelector(".header h1, .header h2");
    if (headerTitle) headerTitle.insertAdjacentElement("afterend", helpLink);
  }


  function injectQuickHelpLink() {
    if (!HELP_URL) return;

    const targets = document.querySelectorAll(
      ".help-text-content, #helpSection, #quickHelpBanner, .quick-help-banner"
    );

    targets.forEach((target) => {
      if (!target || target.querySelector('[data-serp-help-link="1"]')) return;

      const link = document.createElement("a");
      markSupportLink(link);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = HELP_LABEL;
      link.className = "quick-help-link";
      link.style.color = "var(--brand-accent, #7aa2ff)";
      link.style.textDecoration = "underline";
      link.setAttribute("data-serp-help-link", "1");

      target.appendChild(document.createTextNode(" "));
      target.appendChild(link);
    });
  }

  function revealCodeEntry(codeGroup, verifyBtn, codeInput) {
    if (codeGroup) codeGroup.classList.remove("hidden");
    if (verifyBtn) verifyBtn.classList.remove("hidden");
    try { codeInput && codeInput.focus(); } catch {}
  }

  function init() {
    injectQuickHelpLink();
    void refreshSupportLinks();
    if (!Auth || !chrome?.storage?.local) return;

    const activationSection = document.getElementById("activationSection");
    if (!activationSection) return;
    if (activationSection.dataset.serpAuthUi === "1") return;

    // meta: avoid showing OTP UI when already activated
    const start = () => {
      activationSection.dataset.serpAuthUi = "1";
      const mainContent = document.getElementById("mainContent");
      if (mainContent) {
        mainContent.classList.add("hidden");
      }

    const existingBuyLink = document.getElementById("buyKeyLink");
    const buyHref = existingBuyLink ? existingBuyLink.getAttribute("href") : "";

    const helpSection = document.getElementById("helpSection");
    if (helpSection) helpSection.remove();

    ensureActivationStyles();
    renderActivationSection(activationSection, buyHref);
    showSignInPromptNotice(activationSection);
    injectTopHelpLink();

    const emailInput = document.getElementById("emailInput");
    const codeInput = document.getElementById("codeInput");
    const codeGroup = document.getElementById("codeGroup");
    const sendCodeBtn = document.getElementById("sendCodeBtn");
    const activateBtn = document.getElementById("activateBtn");
    const activationStatus = document.getElementById("activationStatus");

    if (!emailInput || !codeInput || !activateBtn || !sendCodeBtn) return;

    const emailKey = (Auth.storageKeys && Auth.storageKeys.email) || "authEmail";
    const authConfig = Auth.config || {};
    const entitlement =
      authConfig.entitlementName ||
      SiteConfig.AUTH_ENTITLEMENT ||
      SiteConfig.ENTITLEMENT ||
      SiteConfig.SITE_NAME ||
      siteName ||
      "default-entitlement";
    const otpStateKey = `otpState:${String(entitlement).replace(/[^a-z0-9_-]+/gi, "-")}`;
    const otpStateTtlMs = 10 * 60 * 1000;
    let otpStateEmail = "";

    function persistOtpState(email) {
      const payload = { email: email || null, sentAt: Date.now() };
      otpStateEmail = String(email || "");
      try { chrome.storage.local.set({ [otpStateKey]: payload }); } catch {}
    }

    // serp-sign-in-errors:begin v1 (generated by scripts/access-trial-port/port-sign-in-errors.mjs; edit sign-in-errors.block.js there)
    // A failed "Send code" or "Verify" shows a sentence for the kind of error, never the raw response
    // ('OTP verify failed (400): {"code":"INVALID_OTP",...}', 'Failed to fetch'), and reports only that
    // kind (never the email, code or server text) to serp-auth as auth_send_failed / auth_verify_failed.
    const SIGN_IN_SUPPORT_HINT = "If it keeps happening, contact serp.store/support.";

    function signInErrorClass(err) {
      const raw = err && err.message ? String(err.message) : "";
      if (isRequestTimeout(err)) return "timeout";
      const statusMatch = raw.match(/^[^({]*\((\d{3})\)/);
      const status = statusMatch ? Number(statusMatch[1]) : Number(err && err.status) || 0;
      const codeMatch = raw.match(/"(?:code|error)"\s*:\s*"([A-Za-z0-9_]+)"/);
      const code = codeMatch ? codeMatch[1].toUpperCase() : "";
      if (code === "INVALID_OTP") return "invalid_code";
      if (code === "OTP_EXPIRED") return "expired_code";
      if (code === "TOO_MANY_ATTEMPTS") return "too_many_attempts";
      if (status === 429 || /^AUTH_RATE_LIMIT/.test(code)) return "rate_limited";
      if (code === "DISPOSABLE_EMAIL_NOT_ALLOWED") return "email_not_allowed";
      if (code === "NO_ENTITLEMENTS" || code === "UNKNOWN_CUSTOMER" || status === 401) return "no_access";
      if (!status && /failed to fetch|networkerror|network request failed|load failed|err_internet_disconnected/i.test(raw)) return "network";
      if (status >= 500) return "server_error";
      return "unknown";
    }

    // The server's own rate-limit sentence ("Please wait 4 minutes and try again.") when it is plain
    // text; otherwise the wait it states, or a generic wait.
    function signInRateLimitText(err) {
      const raw = err && err.message ? String(err.message) : "";
      const messageMatch = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (messageMatch) {
        let text = "";
        try { text = JSON.parse('"' + messageMatch[1] + '"'); } catch {}
        if (/^[A-Za-z0-9 .,'\u2019!?:()-]{8,200}$/.test(text) && /wait/i.test(text)) return text;
      }
      const waitMatch = raw.match(/"retryAfterSeconds"\s*:\s*(\d+)/);
      const seconds = Number(err && err.retryAfterSeconds) || (waitMatch ? Number(waitMatch[1]) : 0);
      if (seconds > 0 && seconds < 90) return "Too many attempts. Please wait " + Math.ceil(seconds) + " seconds and try again.";
      if (seconds >= 90) return "Too many attempts. Please wait " + Math.ceil(seconds / 60) + " minutes and try again.";
      return "Too many attempts. Please wait a few minutes and try again.";
    }

    function signInErrorText(errorClass, err, step) {
      switch (errorClass) {
        case "invalid_code":
          return "That code isn't right, or it was already used. Enter the 6-digit code from your most recent SERP email, or request a new code.";
        case "expired_code":
          return "That code has expired. Request a new code and enter it within 5 minutes.";
        case "too_many_attempts":
          return "Too many wrong codes. Request a new code and try again.";
        case "rate_limited":
          return signInRateLimitText(err);
        case "email_not_allowed":
          return "Temporary email addresses can't be used. Please use your regular email.";
        case "no_access":
          return "You're signed in, but this email does not have access yet. Please purchase access or use the email that owns your license.";
        case "timeout":
          return step === "send"
            ? "Sending the code is taking too long. Check your connection and try again."
            : "Signing in is taking too long. Check your connection and press Verify again \u2014 the same code still works for a few minutes.";
        case "network":
          return "Can't reach SERP. Check your internet connection and try again.";
        case "server_error":
          return "Sign-in is temporarily unavailable. Please try again in a minute. " + SIGN_IN_SUPPORT_HINT;
        default:
          return step === "send"
            ? "We couldn't send your code. Please try again. " + SIGN_IN_SUPPORT_HINT
            : "We couldn't sign you in with that code. Request a new code and try again. " + SIGN_IN_SUPPORT_HINT;
      }
    }

    // Fire-and-forget; sent at once because the popup may close before the funnel queue flushes.
    function reportSignInFailure(step, errorClass) {
      try {
        if (typeof Auth === "undefined" || !Auth || typeof Auth.trackEvent !== "function") return;
        const event = step === "send" ? "auth_send_failed" : "auth_verify_failed";
        Promise.resolve(Auth.trackEvent(event, { errorCode: errorClass }))
          .then(() => (typeof Auth.flushEvents === "function" ? Auth.flushEvents() : null))
          .catch(() => {});
      } catch {}
    }

    // step: "send" (requesting a code) or "verify" (signing in with it).
    function signInFailureText(err, step) {
      const errorClass = signInErrorClass(err);
      reportSignInFailure(step, errorClass);
      return signInErrorText(errorClass, err, step);
    }
    // serp-sign-in-errors:end

    function isRequestTimeout(err) {
      return Boolean(err && (err.code === "AUTH_REQUEST_TIMEOUT" || /timed out/i.test(String(err.message || ""))));
    }

    function clearOtpState() {
      otpStateEmail = "";
      try { chrome.storage.local.remove([otpStateKey]); } catch {}
    }

    function restoreOtpState(savedState) {
      if (!savedState) return;
      const sentAt = savedState.sentAt;
      const savedEmail = savedState.email;
      if (savedEmail && !emailInput.value) emailInput.value = String(savedEmail);
      const isFresh = typeof sentAt === "number" && Date.now() - sentAt < otpStateTtlMs;
      if (isFresh) {
        otpStateEmail = String(savedEmail || "");
        revealCodeEntry(codeGroup, activateBtn, codeInput);
        setStatus(activationStatus, "Enter the code we emailed you.", "info");
      } else {
        clearOtpState();
      }
    }

    try {
      chrome.storage.local.get([emailKey, otpStateKey], (data) => {
        const cached = data && data[emailKey];
        if (cached && !emailInput.value) emailInput.value = String(cached);
        restoreOtpState(data && data[otpStateKey]);
      });
    } catch {}

    emailInput.addEventListener("input", () => {
      try {
        const value = String(emailInput.value || "").trim();
        chrome.storage.local.set({ [emailKey]: value });
        if (otpStateEmail && otpStateEmail !== value) clearOtpState();
      } catch {}
    });

    // Checked before a code is requested, so a typo never costs a send (or a rate-limit slot).
    const EMAIL_FORMAT = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*\.[A-Za-z]{2,}$/;
    // serp-auth's per-email resend cooldown when the server states no wait of its own.
    const DEFAULT_RESEND_SECONDS = 60;
    let resendTimer = null;
    let resendUntil = 0;

    function startResendCountdown(seconds) {
      const wait = Math.ceil(Number(seconds) || 0);
      if (wait <= 0 || typeof setInterval !== "function") return;
      resendUntil = Date.now() + wait * 1000;
      if (resendTimer) clearInterval(resendTimer);
      const tick = () => {
        const left = Math.ceil((resendUntil - Date.now()) / 1000);
        if (left <= 0) {
          clearInterval(resendTimer);
          resendTimer = null;
          resendUntil = 0;
          sendCodeBtn.disabled = false;
          sendCodeBtn.textContent = "Resend code";
          return;
        }
        sendCodeBtn.disabled = true;
        sendCodeBtn.textContent = "Resend code in " + left + "s";
      };
      tick();
      resendTimer = setInterval(tick, 1000);
    }

    function otpErrorWait(err) {
      const direct = Number(err && err.retryAfterSeconds);
      if (direct > 0) return Math.ceil(direct);
      const match = String((err && err.message) || "").match(/"retryAfterSeconds"\s*:\s*(\d+)/);
      return match ? Number(match[1]) : 0;
    }

    async function handleSendCode() {
      const email = String(emailInput.value || "").trim();
      if (!email) {
        setStatus(activationStatus, "Please enter your email.", "error");
        return;
      }
      if (!EMAIL_FORMAT.test(email)) {
        setStatus(activationStatus, "That doesn't look like an email address. Please check it (for example you@example.com).", "error");
        return;
      }
      if (resendUntil > Date.now()) return;
      sendCodeBtn.disabled = true;
      // Already signed in as this email (an earlier sign-in went through): no new code needed.
      if (typeof Auth.resumeSession === "function") {
        try {
          const resumed = await Auth.resumeSession(email);
          if (resumed && resumed.token) {
            const status = await Auth.checkActivation();
            if (status && status.isActivated) {
              clearOtpState();
              setStatus(activationStatus, "You're already signed in. Loading...", "success");
              setTimeout(() => {
                try { window.location.reload(); } catch {}
              }, 600);
              sendCodeBtn.disabled = false;
              return;
            }
          }
        } catch {}
      }
      setStatus(activationStatus, "Sending code...", "info");
      let wait = 0;
      try {
        const sent = await Auth.requestCode(email);
        wait = Number(sent && sent.retryAfterSeconds) || DEFAULT_RESEND_SECONDS;
        setStatus(activationStatus, "Code sent to " + email + ". Check your inbox (and spam folder).", "success");
        revealCodeEntry(codeGroup, activateBtn, codeInput);
        persistOtpState(email);
      } catch (err) {
        wait = otpErrorWait(err);
        setStatus(activationStatus, signInFailureText(err, "send"), "error");
      } finally {
        sendCodeBtn.disabled = false;
        if (wait > 0) startResendCountdown(wait);
      }
    }

    const signedInPanel = document.getElementById("signedInPanel");
    const signedInEmail = document.getElementById("signedInEmail");
    const useDifferentEmailBtn = document.getElementById("useDifferentEmailBtn");
    const trialPill = activationSection.querySelector(".trial-pill");

    function showSignedInNoAccess(email) {
      if (!signedInPanel || !email) return;
      if (signedInEmail) signedInEmail.textContent = String(email);
      signedInPanel.classList.remove("hidden");
      if (trialPill) trialPill.classList.add("hidden");
    }

    function trialUsedUpText(status) {
      const allowance = status && status.allowance;
      if (allowance && allowance.mode === "reservation_weekly") {
        return "You've used your free downloads. Get unlimited access to keep downloading.";
      }
      return "Your free downloads are used up. Purchase access, or sign in with the email you checked out with.";
    }

    function showTrialUsedUpHint(status) {
      const hint = document.getElementById("signedInHint");
      const check = Auth.checkActivation || Auth.checkActivationStatus;
      if (!hint || (!status && typeof check !== "function")) return;
      Promise.resolve(status || check.call(Auth))
        .then((s) => { if (s && s.mode === "trial_exhausted") hint.textContent = trialUsedUpText(s); })
        .catch(() => {});
    }

    function hideSignedInPanel() {
      if (signedInPanel) signedInPanel.classList.add("hidden");
      if (trialPill) trialPill.classList.remove("hidden");
    }

    async function handleUseDifferentEmail() {
      try {
        if (typeof Auth.signOut === "function") await Auth.signOut();
      } catch {}
      clearOtpState();
      hideSignedInPanel();
      emailInput.value = "";
      codeInput.value = "";
      if (codeGroup) codeGroup.classList.add("hidden");
      activateBtn.classList.add("hidden");
      if (activationStatus) activationStatus.classList.add("hidden");
      void refreshSupportLinks();
      try { emailInput.focus(); } catch {}
    }

    if (useDifferentEmailBtn) useDifferentEmailBtn.addEventListener("click", handleUseDifferentEmail);

    // A signed-in customer without access sees who they are signed in as, not just the OTP form.
    try {
      if (typeof Auth.getSignedInState === "function") {
        Promise.resolve(Auth.getSignedInState())
          .then((state) => {
            if (!state || !state.signedIn || !state.email) return;
            showSignedInNoAccess(state.email);
            showTrialUsedUpHint();
          })
          .catch(() => {});
      }
    } catch {}

    let verifying = false;

    async function handleVerify() {
      // Enter and click can both fire; the code is single-use, so submit it once.
      if (verifying) return;
      const email = String(emailInput.value || "").trim();
      const code = String(codeInput.value || "").trim();
      if (!email || !code) {
        setStatus(activationStatus, "Please enter both email and code.", "error");
        return;
      }
      verifying = true;
      activateBtn.disabled = true;
      setStatus(activationStatus, "Verifying code...", "info");
      try {
        await Auth.activate({ email, code });
        const status = await Auth.checkActivation();
        void refreshSupportLinks();
        if (!status || !status.isActivated) {
          // Keep the signed-in session so the user can purchase, then retry without
          // re-entering everything. Show which email is signed in so a customer who bought
          // with another address can switch.
          clearOtpState();
          showSignedInNoAccess((status && status.email) || email);
          setStatus(
            activationStatus,
            status && status.mode === "trial_exhausted"
              ? trialUsedUpText(status)
              : "No purchase found for this email \u2014 use the email you checked out with.",
            "error"
          );
          return;
        }
        clearOtpState();
        setStatus(activationStatus, "Activation successful! Loading...", "success");
        setTimeout(() => {
          try { window.location.reload(); } catch {}
        }, 600);
      } catch (err) {
        // A timeout may follow an accepted code; the code entry stays, and Verify again replays it.
        const msg = signInFailureText(err, "verify");
        setStatus(activationStatus, msg, "error");
      } finally {
        verifying = false;
        activateBtn.disabled = false;
      }
    }

    if (sendCodeBtn) sendCodeBtn.addEventListener("click", handleSendCode);
    if (activateBtn) activateBtn.addEventListener("click", handleVerify);

    emailInput.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        try { codeInput && codeInput.focus(); } catch {}
      }
    });

    codeInput.addEventListener("keypress", (e) => {
      if (e.key === "Enter") handleVerify();
    });

    };

    try {
      chrome.storage.local.get(["isActivated"], (data) => {
        if (data && data.isActivated) return;
        start();
      });
    } catch {
      start();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
