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
      entitlement: (Auth && Auth.config && Auth.config.entitlementName) || SiteConfig.AUTH_ENTITLEMENT || "",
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
      if (Auth && typeof Auth.getSupportContext === "function") {
        const ctx = await Auth.getSupportContext();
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

#activationSection:not(.hidden) ~ #mainContent,
body:has(#activationSection:not(.hidden)) #mainContent,
body:has(#activationSection:not(.hidden)) .main-content,
body[data-auth-screen="visible"] #mainContent,
body[data-auth-screen="visible"] .main-content,
body.serp-auth-active #mainContent,
body.serp-auth-active .main-content {
  display: none !important;
}

body:has(#activationSection:not(.hidden)) #activationSection[data-serp-auth-ui="1"],
body[data-auth-screen="visible"] #activationSection[data-serp-auth-ui="1"],
body.serp-auth-active #activationSection[data-serp-auth-ui="1"] {
  display: block !important;
}

.activation-section {
  position: relative;
  overflow: hidden;
  padding: 0 !important;
  border-radius: 16px;
  border: 1px solid var(--border-dark) !important;
  background:
    radial-gradient(circle at 20% -10%, color-mix(in srgb, var(--brand-accent) 18%, transparent), transparent 45%),
    radial-gradient(circle at 90% 120%, color-mix(in srgb, var(--brand-accent) 11%, transparent), transparent 45%),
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

  function setMainContentHidden(hidden) {
    document.body?.classList.toggle("serp-auth-active", hidden);
    try {
      if (hidden) {
        document.body?.setAttribute("data-auth-screen", "visible");
      } else {
        document.body?.removeAttribute("data-auth-screen");
      }
    } catch {}

    const mainContent = document.getElementById("mainContent");
    if (!mainContent) return;
    mainContent.classList.toggle("hidden", hidden);
    mainContent.toggleAttribute("hidden", hidden);
    mainContent.setAttribute("aria-hidden", hidden ? "true" : "false");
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

  function clearLegacyAuthLoading() {
    try {
      document.querySelectorAll('[data-serp-auth-loading="true"]').forEach((node) => {
        try { node.remove(); } catch {}
      });
    } catch {}

    try {
      const bootSplash = document.getElementById("bootSplash");
      if (bootSplash) bootSplash.classList.add("hidden");
    } catch {}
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
      clearLegacyAuthLoading();
      activationSection.dataset.serpAuthUi = "1";
      setMainContentHidden(true);

    const existingBuyLink = document.getElementById("buyKeyLink");
    const buyHref = existingBuyLink ? existingBuyLink.getAttribute("href") : "";

    const helpSection = document.getElementById("helpSection");
    if (helpSection) helpSection.remove();

    ensureActivationStyles();
    renderActivationSection(activationSection, buyHref);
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
    const sendCodeLabel = sendCodeBtn.textContent || "Send verification code";
    const resendCooldownSeconds = Number(Auth.resendCooldownSeconds) > 0 ? Number(Auth.resendCooldownSeconds) : 60;
    let resendTimer = null;

    function persistOtpState(email) {
      const payload = { email: email || null, sentAt: Date.now() };
      otpStateEmail = String(email || "");
      try { chrome.storage.local.set({ [otpStateKey]: payload }); } catch {}
    }

    function clearOtpState() {
      otpStateEmail = "";
      try { chrome.storage.local.remove([otpStateKey]); } catch {}
      // The resend cooldown is per email: a different address can be sent a code right away.
      if (resendTimer) {
        try { clearInterval(resendTimer); } catch {}
        resendTimer = null;
        sendCodeBtn.disabled = false;
        sendCodeBtn.textContent = sendCodeLabel;
      }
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
        const waitSeconds = resendCooldownSeconds - Math.floor((Date.now() - sentAt) / 1000);
        if (waitSeconds > 0) startResendCountdown(waitSeconds);
        else sendCodeBtn.textContent = "Resend code";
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

    function isValidEmail(email) {
      if (typeof Auth.isValidEmail === "function") return Boolean(Auth.isValidEmail(email));
      return /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*\.[^\s@.]{2,}$/.test(email) && email.length <= 254;
    }

    // Disable "Resend" until SERP Auth's per-email cooldown has passed, showing the seconds left.
    function startResendCountdown(seconds) {
      try { clearInterval(resendTimer); } catch {}
      let left = Math.max(0, Math.ceil(Number(seconds) || 0));
      const tick = () => {
        if (left <= 0) {
          try { clearInterval(resendTimer); } catch {}
          resendTimer = null;
          sendCodeBtn.disabled = false;
          sendCodeBtn.textContent = otpStateEmail ? "Resend code" : sendCodeLabel;
          return;
        }
        sendCodeBtn.disabled = true;
        sendCodeBtn.textContent = `Resend code in ${left}s`;
        left -= 1;
      };
      tick();
      if (left >= 0 && sendCodeBtn.disabled) resendTimer = setInterval(tick, 1000);
    }

    async function handleSendCode() {
      const email = String(emailInput.value || "").trim();
      if (!email) {
        setStatus(activationStatus, "Please enter your email.", "error");
        return;
      }
      if (!isValidEmail(email)) {
        setStatus(activationStatus, "Please enter a valid email address, like you@example.com.", "error");
        try { emailInput.focus(); } catch {}
        return;
      }
      sendCodeBtn.disabled = true;
      setStatus(activationStatus, "Sending code...", "info");
      let cooldown = 0;
      try {
        await Auth.requestCode(email);
        setStatus(
          activationStatus,
          `Code sent to ${email}. Check your inbox (and spam). You can request a new code in ${resendCooldownSeconds} seconds.`,
          "success"
        );
        revealCodeEntry(codeGroup, activateBtn, codeInput);
        persistOtpState(email);
        cooldown = resendCooldownSeconds;
      } catch (err) {
        const msg = err && err.message ? err.message : "Failed to send code.";
        setStatus(activationStatus, msg, "error");
        cooldown = err && Number(err.retryAfterSeconds) > 0 ? Number(err.retryAfterSeconds) : 0;
      } finally {
        if (cooldown > 0) startResendCountdown(cooldown);
        else sendCodeBtn.disabled = false;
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
          .then((state) => { if (state && state.signedIn && state.email) showSignedInNoAccess(state.email); })
          .catch(() => {});
      }
    } catch {}

    function trialExhaustedMessage(status) {
      let described = null;
      try {
        if (typeof Auth.describeTrialAllowance === "function") described = Auth.describeTrialAllowance(status);
      } catch {}
      if (described && described.weekly && described.resetDay) {
        const when = described.resetDay === "today" || described.resetDay === "tomorrow" ? described.resetDay : `on ${described.resetDay}`;
        return `You've used this week's free downloads. They reset ${when}. Purchase access, or sign in with the email you checked out with.`;
      }
      return "Your free downloads are used up. Purchase access, or sign in with the email you checked out with.";
    }

    async function handleVerify() {
      const email = String(emailInput.value || "").trim();
      const code = String(codeInput.value || "").trim();
      if (!email || !code) {
        setStatus(activationStatus, "Please enter both email and code.", "error");
        return;
      }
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
              ? trialExhaustedMessage(status)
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
        const msg = err && err.message ? err.message : "Activation failed.";
        setStatus(activationStatus, msg, "error");
      } finally {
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

  const scheduleInit = () => {
    setTimeout(init, 0);
  };

  if (document.readyState === "complete") {
    scheduleInit();
  } else {
    document.addEventListener("DOMContentLoaded", scheduleInit, { once: true });
  }
})();
