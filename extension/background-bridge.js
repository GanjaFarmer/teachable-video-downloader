(function initSerpBackgroundBridge(root) {
  if (root.SerpBackgroundBridge?.version) return;

  const fallbackLogger = {
    log() {},
    warn() {},
    error() {},
  };

  function getLogger(logger) {
    return logger || fallbackLogger;
  }

  // SERP ad-creative format filter BEGIN
  // In-player ad creatives (pre-roll and overlay videos from ad networks) are requested by the page,
  // so page extraction and observed-media collection can offer them as formats, and a customer who
  // picks one gets a few-second advert. Every app's format list (getVideoFormats) and download request
  // (downloadVideo, context menu, offscreen MP4) passes through this bridge, so ad creatives are
  // dropped here whatever the site adapter does. When only ads were found the list is empty ("no
  // formats"); an ad is never offered as a fallback.
  // The host/path rules are per-app data in SiteConfig.SITE_RULES (written by the factory from
  // factory/tools/lib/site-rules.mjs, which mirrors AD_CREATIVE_URL_RULES and CAM_WIDGET_URL_RULES in
  // factory/unified-runners/shared/download-evidence-policy.mjs, the QA runner's rejection list):
  //   adCreativeUrlRules      ad creatives, always dropped;
  //   camWidgetUrlRules       live-cam widget streams, dropped unless the app's
  //                           SiteConfig.AUTH.entitlement is in camContentEntitlements (on a cam
  //                           site the widget stream may be the page video).
  // An app without SITE_RULES has empty tables. Filter version 3 (2026-10-24).
  const siteRuleCache = new Map();

  function siteRules() {
    try {
      const rules = root.SiteConfig?.SITE_RULES;
      return rules && typeof rules === "object" ? rules : {};
    } catch {
      return {};
    }
  }

  // SITE_RULES[key] as RegExps ({ source, flags } entries), compiled once per table.
  function siteRuleRegExps(key) {
    const list = siteRules()[key];
    if (!Array.isArray(list)) return [];
    const cached = siteRuleCache.get(key);
    if (cached && cached.list === list) return cached.rules;
    const rules = [];
    for (const rule of list) {
      try {
        if (rule && typeof rule.source === "string") rules.push(new RegExp(rule.source, rule.flags || ""));
      } catch {}
    }
    siteRuleCache.set(key, { list, rules });
    return rules;
  }

  function siteRuleStrings(key) {
    const list = siteRules()[key];
    return Array.isArray(list) ? list.map((value) => String(value)) : [];
  }

  const AD_CREATIVE_FORMAT_URL_KEYS = ["url", "src", "href", "video_url", "videoUrl", "downloadUrl", "download_url", "manifestUrl", "manifest_url", "playlistUrl"];
  const AD_CREATIVE_DOWNLOAD_ERROR = "The selected video is an advert, not the page video.";

  function camWidgetRulesApply() {
    let entitlement = "";
    try {
      entitlement = String(root.SiteConfig?.AUTH?.entitlement || "").trim().toLowerCase();
    } catch {}
    return !siteRuleStrings("camContentEntitlements").includes(entitlement);
  }

  function isAdCreativeUrl(url) {
    if (typeof url !== "string") return false;
    const value = url.trim();
    if (!value) return false;
    if (siteRuleRegExps("adCreativeUrlRules").some((rule) => rule.test(value))) return true;
    return siteRuleRegExps("camWidgetUrlRules").some((rule) => rule.test(value)) && camWidgetRulesApply();
  }

  function isAdCreativeFormat(format) {
    if (!format) return false;
    if (typeof format === "string") return isAdCreativeUrl(format);
    if (typeof format !== "object") return false;
    return AD_CREATIVE_FORMAT_URL_KEYS.some((key) => isAdCreativeUrl(format[key]));
  }

  // getVideoFormats result: ad-creative formats removed. Returns the same object when none were found.
  function filterAdCreativeFormatResult(result) {
    if (!result || typeof result !== "object" || !Array.isArray(result.formats)) return result;
    const formats = result.formats.filter((format) => !isAdCreativeFormat(format));
    const dropKeys = ["selectedFormat", "bestFormat", "defaultFormat"].filter((key) => isAdCreativeFormat(result[key]));
    if (formats.length === result.formats.length && !dropKeys.length) return result;
    const out = { ...result, formats, adCreativeFormatsRemoved: result.formats.length - formats.length };
    for (const key of dropKeys) delete out[key];
    return out;
  }

  // downloadVideo input: ad-creative formats and URLs removed. A request whose selected format is an
  // ad creative is refused, never downloaded or swapped for another format.
  function filterAdCreativeVideoInfo(videoInfo) {
    if (!videoInfo || typeof videoInfo !== "object") return videoInfo;
    if (isAdCreativeFormat(videoInfo.selectedFormat)) throw new Error(AD_CREATIVE_DOWNLOAD_ERROR);
    const out = { ...videoInfo };
    let changed = false;
    if (Array.isArray(videoInfo.formats)) {
      const formats = videoInfo.formats.filter((format) => !isAdCreativeFormat(format));
      if (formats.length !== videoInfo.formats.length) {
        out.formats = formats;
        changed = true;
      }
    }
    for (const key of ["video_url", "videoUrl", "url"]) {
      if (isAdCreativeUrl(videoInfo[key])) {
        delete out[key];
        changed = true;
      }
    }
    return changed ? out : videoInfo;
  }

  async function downloadVideoWithoutAdCreatives(downloadVideo, videoInfo, ...args) {
    return downloadVideo(filterAdCreativeVideoInfo(videoInfo), ...args);
  }
  // SERP ad-creative format filter END

  function isNoReceiverError(error) {
    const message = String(error?.message || error || "");
    return /Receiving end does not exist|Could not establish connection|The message port closed before a response was received/i.test(message);
  }

  function fireAndForget(promise, contextLabel = "async message", logger = fallbackLogger) {
    if (!promise || typeof promise.catch !== "function") return;
    promise.catch((error) => {
      if (!isNoReceiverError(error)) {
        try {
          getLogger(logger).warn(`${contextLabel} failed:`, error);
        } catch {}
      }
    });
  }

  async function sendMessageToTabSafely(tabId, payload, logger = fallbackLogger) {
    if (!tabId || !root.chrome?.tabs?.sendMessage) return false;
    try {
      await root.chrome.tabs.sendMessage(tabId, payload);
      return true;
    } catch (error) {
      if (!isNoReceiverError(error)) {
        try {
          const action = payload?.action || payload?.type || "message";
          getLogger(logger).warn(`Could not forward "${action}" to tab ${tabId}:`, error);
        } catch {}
      }
      return false;
    }
  }

  async function getActiveTabId() {
    if (!root.chrome?.tabs?.query) return null;
    try {
      const tabs = await root.chrome.tabs.query({ active: true, currentWindow: true });
      return tabs?.[0]?.id || null;
    } catch {
      return null;
    }
  }

  async function resolveSenderOrActiveTabId(sender) {
    return sender?.tab?.id || await getActiveTabId();
  }

  function getBackgroundConfig() {
    return root.SiteConfig?.BACKGROUND || {};
  }

  function getContextMenuConfig(overrides = {}) {
    const configured = {
      ...(getBackgroundConfig().contextMenu || {}),
      ...(overrides || {}),
    };
    const menu = {
      id: configured.id || "download-video",
      title: configured.title || `Download ${root.SiteConfig?.SITE_NAME || "Video"} Video`,
      contexts: Array.isArray(configured.contexts) && configured.contexts.length ? configured.contexts : ["page", "video"],
    };
    if (Array.isArray(configured.documentUrlPatterns) && configured.documentUrlPatterns.length) {
      menu.documentUrlPatterns = configured.documentUrlPatterns;
    }
    if (Array.isArray(configured.targetUrlPatterns) && configured.targetUrlPatterns.length) {
      menu.targetUrlPatterns = configured.targetUrlPatterns;
    }
    return menu;
  }

  function createConfiguredContextMenu(options = {}) {
    const { logger, contextMenu } = options;
    if (!root.chrome?.contextMenus?.create) return false;
    try {
      root.chrome.contextMenus.create(getContextMenuConfig(contextMenu));
      return true;
    } catch (error) {
      try {
        getLogger(logger).warn("Could not create configured context menu:", error);
      } catch {}
      return false;
    }
  }

  function isConfiguredContextMenuClick(info, contextMenu) {
    return info?.menuItemId === getContextMenuConfig(contextMenu).id;
  }

  function handleConfiguredContextMenuClick(options = {}) {
    const {
      info,
      tab,
      downloadVideo,
      setCurrentDownloadTabId,
      afterSetCurrentDownloadTabId,
      lastErrorContext,
      logger,
      contextMenu,
    } = options;
    const configured = {
      ...(getBackgroundConfig().contextMenu || {}),
      ...(contextMenu || {}),
    };
    if (!isConfiguredContextMenuClick(info, configured)) return false;

    const tabId = tab?.id || null;
    if (typeof setCurrentDownloadTabId === "function") setCurrentDownloadTabId(tabId);
    if (typeof afterSetCurrentDownloadTabId === "function") {
      try {
        afterSetCurrentDownloadTabId(tabId);
      } catch {}
    }
    try {
      root.chrome.tabs.sendMessage(tabId, { action: configured.messageAction || "getVideoInfo" }, (response) => {
        const lastError = root.chrome?.runtime?.lastError;
        if (lastError) {
          try {
            getLogger(logger).log(lastErrorContext || "Configured context menu getVideoInfo failed:", lastError.message || lastError);
          } catch {}
          return;
        }
        if (!response || !response.success || typeof downloadVideo !== "function") return;
        let videoInfo;
        try {
          videoInfo = filterAdCreativeVideoInfo(response.data);
        } catch (error) {
          try {
            getLogger(logger).warn("Configured context menu download refused:", error.message || error);
          } catch {}
          return;
        }
        if (configured.passTabIdToDownloadVideo) downloadVideo(videoInfo, tabId);
        else downloadVideo(videoInfo);
      });
    } catch (error) {
      try {
        getLogger(logger).warn("Configured context menu click failed:", error);
      } catch {}
    }
    return true;
  }

  function notifyUser(notify, title, message) {
    try {
      if (typeof notify === "function") notify(title, message);
    } catch {}
  }

  function showNotification(title, message, options = {}) {
    try {
      root.chrome?.notifications?.create?.({
        type: options.type || "basic",
        iconUrl: options.iconUrl || "icons/icon128.png",
        title,
        message,
      });
      return true;
    } catch {
      return false;
    }
  }

  const NON_LATIN_WORD_CHAR = /^[\p{L}\p{N}]$/u;
  const LATIN_OR_SHARED_CHAR = /^[\p{Script_Extensions=Latin}\p{Script_Extensions=Common}\p{Script_Extensions=Inherited}]$/u;
  // Room for ".mp4" and Chrome's " (1)" suffix within the 255-byte filename limit.
  const NON_ASCII_FILENAME_MAX_BYTES = 240;

  function sanitizeFilename(filename, options = {}) {
    const replacement = typeof options.replacement === "string" ? options.replacement : "";
    const maxLength = Number(options.maxLength) || 200;
    const unicodeReplacements = {
      "\u2018": "'",
      "\u2019": "'",
      "\u201A": ",",
      "\u201B": "'",
      "\u201C": '"',
      "\u201D": '"',
      "\u201E": '"',
      "\u2013": "-",
      "\u2014": "-",
      "\u2212": "-",
      "\u2022": "-",
      "\u2026": "...",
      "\u00AB": "",
      "\u00BB": "",
      "\u00A1": "",
      "\u00BF": "",
      // Vietnamese D with stroke has no NFKD decomposition, so the ASCII path would drop it.
      "\u0110": "D",
      "\u0111": "d",
    };
    let normalized = Array.from(String(filename || ""), (char) => unicodeReplacements[char] ?? char).join("");
    try {
      normalized = normalized.normalize("NFKD");
    } catch {}
    // Latin text keeps the ASCII-only treatment (accents dropped, other characters removed).
    // A cluster whose base is a letter or digit of a non-Latin script (Arabic, Devanagari,
    // Japanese, Cyrillic, ...) is kept whole with its combining marks, so non-Latin titles
    // are not emptied.
    const asciiOnly = (text) => text
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, replacement)
      .replace(/[^A-Za-z0-9 !#$%&'()+,./;=@\[\]^_`{}~-]/g, replacement);
    let cleaned = normalized.replace(/\P{M}\p{M}*|\p{M}+/gsu, (cluster) => {
      const base = String.fromCodePoint(cluster.codePointAt(0));
      return NON_LATIN_WORD_CHAR.test(base) && !LATIN_OR_SHARED_CHAR.test(base) ? cluster : asciiOnly(cluster);
    });
    if (/[^\x00-\x7f]/.test(cleaned)) {
      try {
        cleaned = cleaned.normalize("NFC");
      } catch {}
    }
    cleaned = cleaned
      .replace(/\s+/g, " ")
      .trim()
      .substring(0, maxLength);
    return dropTrailingDots(/[^\x00-\x7f]/.test(cleaned) ? limitUtf8Bytes(cleaned, NON_ASCII_FILENAME_MAX_BYTES).trim() : cleaned);
  }

  // A title ending in "." would otherwise be saved as "<title>..mp4" (callers append ".mp4"), and
  // a name that already carries the extension as "<title>..mp4". A name made only of dots is kept.
  const MEDIA_EXTENSION_AFTER_DOTS = /\.{2,}((?:mp4|m4v|m4a|webm|mkv|mov|ts|mp3|gif|jpe?g|png|webp))$/i;

  function dropTrailingDots(name) {
    const collapsed = name.replace(MEDIA_EXTENSION_AFTER_DOTS, ".$1");
    if (collapsed !== name) return collapsed;
    const stripped = name.replace(/[.\s]+$/, "");
    return stripped || name;
  }

  function limitUtf8Bytes(text, maxBytes) {
    let bytes = 0;
    let out = "";
    for (const char of text) {
      const cp = char.codePointAt(0);
      const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + size > maxBytes) break;
      bytes += size;
      out += char;
    }
    return out.replace(/[\uD800-\uDBFF]$/, "");
  }

  // SERP slow-start Chrome download BEGIN
  // chrome.downloads.download calls back when the server sends response headers. A start slower than
  // startChromeDownload's 15 s (background-enhanced.js) resolves with a "chrome-pending-<n>" id instead
  // of failing; Chrome's real id (or error) is linked here when it arrives. A second start of the same
  // URL while it is pending gets the same id, so no duplicate download starts.
  const PENDING_CHROME_DOWNLOAD_PREFIX = "chrome-pending-";
  const PENDING_CHROME_DOWNLOAD_MAX_MS = 5 * 60 * 1000;
  const pendingChromeDownloads = new Map();
  let pendingChromeDownloadSeq = 0;

  function isPendingChromeDownloadId(id) {
    return typeof id === "string" && id.startsWith(PENDING_CHROME_DOWNLOAD_PREFIX);
  }

  function findPendingChromeDownload(url) {
    if (!url) return null;
    for (const [id, entry] of pendingChromeDownloads) {
      if (entry.state === "starting" && entry.url === url) return id;
    }
    return null;
  }

  function forgetPendingChromeDownloadLater(id) {
    try {
      setTimeout(() => pendingChromeDownloads.delete(id), PENDING_CHROME_DOWNLOAD_MAX_MS);
    } catch {}
  }

  function beginPendingChromeDownload({ url = "", filename = "" } = {}) {
    pendingChromeDownloadSeq += 1;
    const id = `${PENDING_CHROME_DOWNLOAD_PREFIX}${Date.now()}-${pendingChromeDownloadSeq}`;
    const entry = { url: String(url || ""), filename: String(filename || ""), state: "starting", realId: null, error: "", monitor: null, timer: null };
    pendingChromeDownloads.set(id, entry);
    try {
      entry.timer = setTimeout(() => settlePendingChromeDownload(id, new Error("Chrome download did not start before timeout.")), PENDING_CHROME_DOWNLOAD_MAX_MS);
    } catch {}
    return id;
  }

  function attachPendingChromeDownloadMonitor(id, entry) {
    const monitor = entry.monitor;
    if (!monitor) return false;
    entry.monitor = null;
    if (entry.state === "error") {
      notifyUser(monitor.notify || showNotification, "Download Failed", `Failed to download ${monitor.filename || entry.filename}`);
      return true;
    }
    const progress = monitor.downloadProgress;
    const current = progress?.get?.(id);
    if (current && !progress?.get?.(entry.realId)) progress?.set?.(entry.realId, { ...current });
    let finished = false;
    const notifyOnce = (title, message) => {
      if (finished) return;
      finished = true;
      if (title === "Download Failed") {
        entry.state = "error";
        entry.error = entry.error || "Download failed.";
        entry.checked = true;
      }
      notifyUser(monitor.notify || showNotification, title, message);
    };
    const attached = monitorDownloadCompletion({
      ...monitor,
      notify: notifyOnce,
      downloadId: entry.realId,
      downloadProgress: {
        get: (key) => progress?.get?.(key),
        set: (key, value) => progress?.set?.(key, value),
        delete: (key) => {
          progress?.delete?.(id);
          return progress?.delete?.(key);
        },
      },
    });
    // When the slow server finally answers with an HTTP error, Chrome creates the download and fails it
    // at once, sometimes with no state change event. The pending id keeps reporting "starting" until
    // the download has bytes, completes or fails (checked every second, at most 10 times), so the
    // popup shows that error instead of a false "Download Started".
    entry.checked = false;
    let checks = 0;
    const check = () => {
      checks += 1;
      try {
        root.chrome.downloads.search({ id: entry.realId }, (items) => {
          const item = Array.isArray(items) ? items[0] : null;
          if (finished || entry.state === "error") {
            entry.checked = true;
            return;
          }
          if (item && item.state === "interrupted") {
            entry.error = `Download failed (${item.error || "interrupted"}).`;
            notifyOnce("Download Failed", `Failed to download ${monitor.filename || entry.filename}`);
            progress?.delete?.(id);
            progress?.delete?.(entry.realId);
            return;
          }
          if (!item || item.state === "complete" || Number(item.bytesReceived) > 0 || checks >= 10) {
            entry.checked = true;
            return;
          }
          setTimeout(check, 1000);
        });
      } catch {
        entry.checked = true;
      }
    };
    check();
    return attached;
  }

  function settlePendingChromeDownload(id, error, downloadId) {
    const entry = pendingChromeDownloads.get(id);
    if (!entry || entry.state !== "starting") return false;
    try {
      clearTimeout(entry.timer);
    } catch {}
    if (error || downloadId === undefined || downloadId === null) {
      entry.state = "error";
      entry.error = getErrorMessage(error, "Chrome download did not start.");
    } else {
      entry.state = "started";
      entry.realId = downloadId;
    }
    attachPendingChromeDownloadMonitor(id, entry);
    forgetPendingChromeDownloadLater(id);
    return true;
  }

  function deferPendingChromeDownloadMonitor(options = {}) {
    const entry = pendingChromeDownloads.get(options.downloadId);
    if (!entry) return false;
    entry.monitor = { ...options };
    if (entry.state !== "starting") return attachPendingChromeDownloadMonitor(options.downloadId, entry);
    return true;
  }

  function pendingChromeDownloadProgress(entry, progress, downloadProgress) {
    if (entry.state === "starting" || entry.checked === false) return { ...(progress || {}), status: "starting", pending: true };
    if (entry.state === "error") return { ...(progress || {}), status: "error", error: entry.error, pending: false };
    return { ...(downloadProgress?.get?.(entry.realId) || progress || {}), downloadId: entry.realId, pending: false };
  }
  // SERP slow-start Chrome download END

  function monitorDownloadCompletion(options = {}) {
    const {
      downloadId,
      filename,
      downloadProgress,
      notify = showNotification,
      numericOnly = false,
      nonNumericMessage,
      onSettled,
    } = options;

    // A pending Chrome start (slow server) is monitored once Chrome reports its real id.
    if (!numericOnly && isPendingChromeDownloadId(downloadId)) return deferPendingChromeDownloadMonitor(options);

    if (numericOnly && typeof downloadId !== "number") {
      if (nonNumericMessage) {
        try {
          console.log(nonNumericMessage);
        } catch {}
      }
      return false;
    }

    if (!root.chrome?.downloads?.onChanged?.addListener) return false;
    root.chrome.downloads.onChanged.addListener(function downloadListener(delta) {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === "complete") {
        notifyUser(notify, "Download Complete", `${filename} has been downloaded successfully.`);
        downloadProgress?.delete?.(downloadId);
        root.chrome.downloads.onChanged.removeListener(downloadListener);
        settleDownload(onSettled, { downloadId, ok: true, reason: "download_succeeded" });
      } else if (delta.state.current === "interrupted") {
        notifyUser(notify, "Download Failed", `Failed to download ${filename}`);
        downloadProgress?.delete?.(downloadId);
        root.chrome.downloads.onChanged.removeListener(downloadListener);
        const cancelled = delta.error?.current === "USER_CANCELED";
        settleDownload(onSettled, {
          downloadId,
          ok: false,
          reason: cancelled ? "user_cancelled" : "save_failed",
          error: delta.error?.current || "INTERRUPTED",
        });
      }
    });
    return true;
  }

  function settleDownload(onSettled, outcome) {
    if (typeof onSettled !== "function") return;
    try {
      const result = onSettled(outcome);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {}
  }

  const CHROME_DOWNLOAD_FIND_TIMEOUT_MS = 30000;
  const CHROME_DOWNLOAD_SETTLE_TIMEOUT_MS = 6 * 60 * 60 * 1000;

  function searchDownloads(query) {
    return new Promise((resolve) => {
      try {
        const maybe = root.chrome.downloads.search(query, (items) => resolve(Array.isArray(items) ? items : []));
        if (maybe && typeof maybe.then === "function") {
          maybe.then((items) => resolve(Array.isArray(items) ? items : []), () => resolve([]));
        }
      } catch {
        resolve([]);
      }
    });
  }

  // Resolve only when Chrome reports the saved file as complete or interrupted. Finds the item by
  // id, or by blob URL when the offscreen anchor fallback started it without an id.
  function waitForChromeDownloadOutcome(options = {}) {
    const downloads = root.chrome?.downloads;
    const blobUrl = String(options.blobUrl || "");
    const findTimeoutMs = Number(options.findTimeoutMs) || CHROME_DOWNLOAD_FIND_TIMEOUT_MS;
    const settleTimeoutMs = Number(options.settleTimeoutMs) || CHROME_DOWNLOAD_SETTLE_TIMEOUT_MS;
    let targetId = typeof options.chromeDownloadId === "number" ? options.chromeDownloadId : null;
    if (!downloads?.onChanged?.addListener) return Promise.resolve({ state: "unconfirmed", downloadId: targetId });

    return new Promise((resolve) => {
      let done = false;
      let findTimer = null;
      let settleTimer = null;
      const onChanged = (delta) => {
        if (targetId === null || delta?.id !== targetId || !delta.state) return;
        if (delta.state.current === "complete") finish({ state: "complete" });
        else if (delta.state.current === "interrupted") finish({ state: "interrupted", error: delta.error?.current || "INTERRUPTED" });
      };
      const onCreated = (item) => adopt(item);
      function finish(outcome) {
        if (done) return;
        done = true;
        if (findTimer) clearTimeout(findTimer);
        if (settleTimer) clearTimeout(settleTimer);
        try { downloads.onChanged.removeListener(onChanged); } catch {}
        try { downloads.onCreated?.removeListener?.(onCreated); } catch {}
        resolve({ downloadId: targetId, ...outcome });
      }
      function evaluate(item) {
        if (!item) return;
        if (item.state === "complete") finish({ state: "complete" });
        else if (item.state === "interrupted") finish({ state: "interrupted", error: item.error || "INTERRUPTED" });
      }
      function adopt(item) {
        if (done || targetId !== null || !blobUrl || !item) return false;
        if (item.url !== blobUrl && item.finalUrl !== blobUrl) return false;
        targetId = item.id;
        if (findTimer) {
          clearTimeout(findTimer);
          findTimer = null;
        }
        evaluate(item);
        return true;
      }

      downloads.onChanged.addListener(onChanged);
      settleTimer = setTimeout(() => finish({ state: "timeout", error: "SAVE_TIMEOUT" }), settleTimeoutMs);
      if (targetId === null) {
        if (!blobUrl) {
          finish({ state: "missing", error: "NO_DOWNLOAD_ITEM" });
          return;
        }
        try { downloads.onCreated?.addListener?.(onCreated); } catch {}
        findTimer = setTimeout(() => {
          if (targetId === null) finish({ state: "missing", error: "NO_DOWNLOAD_ITEM" });
        }, findTimeoutMs);
      }
      if (typeof downloads.search !== "function") return;
      searchDownloads(targetId !== null ? { id: targetId } : { url: blobUrl }).then((items) => {
        for (const item of items) {
          if (targetId === null) {
            if (adopt(item)) return;
          } else if (item?.id === targetId) {
            evaluate(item);
            return;
          }
        }
      });
    });
  }

  function requestOffscreenBlobRevoke(blobUrl) {
    if (!blobUrl) return;
    try {
      const maybe = root.chrome?.runtime?.sendMessage?.({ target: "offscreen", type: "OFFSCREEN_REVOKE_BLOB_URL", blobUrl });
      if (maybe && typeof maybe.catch === "function") maybe.catch(() => {});
    } catch {}
  }

  // Offscreen jobs that set awaitChromeConfirmation report "Saving file..." until Chrome confirms
  // the file. Returns the message to report as complete, or null after reporting the failure.
  async function confirmOffscreenSave({ kind, tabId, message, downloadProgress, logger, onSettled, waitOptions }) {
    const strategy = kind === "hls" ? "offscreen-hls" : "offscreen-mp4";
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName,
      status: "Saving file...",
      progress: 99,
      chromeDownloadId: message?.chromeDownloadId,
    });
    if (tabId) {
      await forwardProgressMessages(tabId, {
        action: "downloadProgress",
        data: {
          downloadId: message?.downloadId,
          filename: message?.fileName,
          strategy,
          status: "Saving file...",
          progress: 99,
        },
      }, null, logger);
    }
    const outcome = await waitForChromeDownloadOutcome({
      chromeDownloadId: message?.chromeDownloadId,
      blobUrl: message?.blobUrl,
      ...(waitOptions || {}),
    });
    requestOffscreenBlobRevoke(message?.blobUrl);
    if (outcome.state === "complete" || outcome.state === "unconfirmed") {
      const confirmed = { ...message };
      if (typeof outcome.downloadId === "number") confirmed.chromeDownloadId = outcome.downloadId;
      return confirmed;
    }
    const cancelled = outcome.error === "USER_CANCELED";
    const error = outcome.state === "interrupted"
      ? (cancelled ? "Download cancelled." : `Chrome could not save the file (${outcome.error}).`)
      : outcome.state === "missing"
        ? "Chrome did not start saving the file. Please try again."
        : "Saving the file took too long. Check your Downloads folder.";
    settleDownload(onSettled, {
      downloadId: message?.downloadId,
      ok: false,
      reason: cancelled ? "user_cancelled" : "save_failed",
      error: outcome.error || outcome.state,
    });
    const forwardError = kind === "hls" ? forwardHLSError : forwardMP4Error;
    await forwardError({
      tabId,
      message: { downloadId: message?.downloadId, fileName: message?.fileName, error },
      downloadProgress,
      logger,
    });
    return null;
  }

  function escapeRegex(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  // SERP DNR wire URL BEGIN
  // Chrome matches declarativeNetRequest conditions against the URL it sends: punycode host, percent-encoded
  // path and query, no fragment. A regexFilter built from the raw page URL is rejected when the URL has
  // non-ASCII characters and never matches when it has spaces, so the media request goes without the rule.
  function serpDnrWireUrl(value) {
    const raw = String(value || "");
    try {
      const parsed = new URL(raw);
      parsed.hash = "";
      return parsed.href;
    } catch {
      return raw;
    }
  }
  // SERP DNR wire URL END

  function shouldUseRangeRequest(videoUrl) {
    return /\/(?:get_file|reversebuffer)(?:\/|\?)/i.test(String(videoUrl || "")) &&
      /[?&](?:rnd|v-acctoken|token|expires|cv)=/i.test(String(videoUrl || ""));
  }

  // SERP temporary referer rules (session-scoped) BEGIN
  // Session rules disappear when the browser restarts; dynamic rules persist, so they are only a
  // fallback for browsers without session rules. Older versions installed these rules as dynamic
  // rules and relied on a worker timer to remove them, which left stale rules behind.
  // Session rule ids share one namespace per extension: background-enhanced.js uses 930000+ (up to
  // 1029999), site-adapter.js 840000+, offscreen.js 200000-899999. This bridge uses 1200000-1289999 for
  // these rules and 1290000-1299999 for the offscreen Referer leases below. The ranges are disjoint: the
  // lease cleanup at every worker start removes session rules in its range that are not live leases, which
  // before 4.1.4 also removed live temporary rules that had landed there. Older versions put temporary rules
  // anywhere in 1200000-1299999; the dynamic-rule cleanup still covers that whole range.
  const TEMPORARY_REFERER_RULE_ID_MIN = 1200000;
  const TEMPORARY_REFERER_RULE_ID_MAX = 1290000; // exclusive
  const LEGACY_TEMPORARY_REFERER_RULE_ID_MAX = 1300000; // exclusive
  // Older versions installed these rules as dynamic rules at 900000-999999; startup cleanup removes
  // leftovers in that range too.
  const LEGACY_DYNAMIC_REFERER_RULE_ID_MIN = 900000;
  const LEGACY_DYNAMIC_REFERER_RULE_ID_MAX = 1000000; // exclusive
  const isTemporaryRefererRuleId = (id) =>
    (id >= TEMPORARY_REFERER_RULE_ID_MIN && id < LEGACY_TEMPORARY_REFERER_RULE_ID_MAX) ||
    (id >= LEGACY_DYNAMIC_REFERER_RULE_ID_MIN && id < LEGACY_DYNAMIC_REFERER_RULE_ID_MAX);
  const activeTemporaryRefererRuleIds = new Set();
  const temporaryRefererRuleByDownloadId = new Map();
  // Lifetime: a rule lives TEMPORARY_REFERER_RULE_TTL_MS after install. Once downloadMp4WithOffscreen binds it to
  // its download it lives as long as that download: every MP4_DOWNLOAD_PROGRESS renews it, MP4_DOWNLOAD_COMPLETE
  // and MP4_DOWNLOAD_ERROR remove it, and it expires TEMPORARY_REFERER_RULE_IDLE_MS after the last progress (a
  // cancelled or abandoned download) or TEMPORARY_REFERER_RULE_MAX_MS after install. Before 4.1.4 every rule went
  // after 120 s, so Range requests later in a long download (continuation, parallel ranges) had no Referer.
  const TEMPORARY_REFERER_RULE_TTL_MS = 120000;
  const TEMPORARY_REFERER_RULE_IDLE_MS = 10 * 60 * 1000;
  const TEMPORARY_REFERER_RULE_MAX_MS = 12 * 60 * 60 * 1000;
  const temporaryRefererRuleLifetimes = new Map(); // ruleId -> { timer, installedAt, lastActivity, held }
  let temporaryRefererRuleSequence = 0;

  function clearTemporaryRefererRuleTimer(timer) {
    try {
      if (timer && typeof clearTimeout === "function") clearTimeout(timer);
    } catch {}
  }

  function allocateTemporaryRefererRuleId() {
    const span = TEMPORARY_REFERER_RULE_ID_MAX - TEMPORARY_REFERER_RULE_ID_MIN;
    for (let attempt = 0; attempt < 64; attempt += 1) {
      temporaryRefererRuleSequence = (temporaryRefererRuleSequence + 1) % span;
      const ruleId = TEMPORARY_REFERER_RULE_ID_MIN + ((Date.now() + temporaryRefererRuleSequence) % span);
      if (!activeTemporaryRefererRuleIds.has(ruleId)) return ruleId;
    }
    return TEMPORARY_REFERER_RULE_ID_MIN + (Date.now() % span);
  }

  function temporaryRefererRuleDeadline(entry) {
    return entry.held
      ? Math.min(entry.lastActivity + TEMPORARY_REFERER_RULE_IDLE_MS, entry.installedAt + TEMPORARY_REFERER_RULE_MAX_MS)
      : entry.installedAt + TEMPORARY_REFERER_RULE_TTL_MS;
  }

  function scheduleTemporaryRefererRuleExpiry(ruleId) {
    const entry = temporaryRefererRuleLifetimes.get(ruleId);
    if (!entry) return;
    clearTemporaryRefererRuleTimer(entry.timer);
    entry.timer = setTimeout(() => {
      if (temporaryRefererRuleLifetimes.get(ruleId) !== entry) return;
      entry.timer = null;
      // Progress only moves lastActivity, so a held rule's timer re-arms while its deadline is more than a
      // second away; an unbound rule (fixed 120 s) goes when its timer fires.
      if (entry.held && temporaryRefererRuleDeadline(entry) - Date.now() > 1000) scheduleTemporaryRefererRuleExpiry(ruleId);
      else removeTemporaryRefererRule(ruleId);
    }, Math.max(1000, temporaryRefererRuleDeadline(entry) - Date.now()));
  }

  function trackTemporaryRefererRule(ruleId) {
    const previous = temporaryRefererRuleLifetimes.get(ruleId);
    clearTemporaryRefererRuleTimer(previous?.timer);
    const now = Date.now();
    temporaryRefererRuleLifetimes.set(ruleId, { timer: null, installedAt: now, lastActivity: now, held: false });
    scheduleTemporaryRefererRuleExpiry(ruleId);
  }

  function holdTemporaryRefererRuleForDownload(downloadId, ruleId) {
    if (downloadId === undefined || downloadId === null || typeof ruleId !== "number") return;
    temporaryRefererRuleByDownloadId.set(downloadId, ruleId);
    const entry = temporaryRefererRuleLifetimes.get(ruleId);
    if (!entry) return;
    entry.held = true;
    entry.lastActivity = Date.now();
    scheduleTemporaryRefererRuleExpiry(ruleId);
  }

  function touchTemporaryRefererRuleForDownload(downloadId) {
    if (downloadId === undefined || downloadId === null) return;
    const ruleId = temporaryRefererRuleByDownloadId.get(downloadId);
    const entry = ruleId === undefined ? null : temporaryRefererRuleLifetimes.get(ruleId);
    if (entry) entry.lastActivity = Date.now();
  }

  function getTemporaryRuleUpdater() {
    try {
      const dnr = root.chrome?.declarativeNetRequest;
      if (!dnr) return null;
      if (typeof dnr.updateSessionRules === "function") return (options) => dnr.updateSessionRules(options);
      if (typeof dnr.updateDynamicRules === "function") return (options) => dnr.updateDynamicRules(options);
    } catch {}
    return null;
  }

  function removeTemporaryRefererRule(ruleId) {
    if (typeof ruleId !== "number") return;
    activeTemporaryRefererRuleIds.delete(ruleId);
    const lifetime = temporaryRefererRuleLifetimes.get(ruleId);
    clearTemporaryRefererRuleTimer(lifetime?.timer);
    temporaryRefererRuleLifetimes.delete(ruleId);
    for (const [downloadId, heldRuleId] of temporaryRefererRuleByDownloadId) {
      if (heldRuleId === ruleId) temporaryRefererRuleByDownloadId.delete(downloadId);
    }
    const updateRules = getTemporaryRuleUpdater();
    if (!updateRules) return;
    try {
      Promise.resolve(updateRules({ removeRuleIds: [ruleId] })).catch(() => {});
    } catch {}
  }

  function releaseTemporaryRefererRuleForDownload(downloadId) {
    if (downloadId === undefined || downloadId === null) return;
    const ruleId = temporaryRefererRuleByDownloadId.get(downloadId);
    if (ruleId === undefined) return;
    temporaryRefererRuleByDownloadId.delete(downloadId);
    removeTemporaryRefererRule(ruleId);
  }

  async function cleanupStaleTemporaryRefererRules() {
    const dnr = root.chrome?.declarativeNetRequest;
    if (typeof dnr?.getDynamicRules !== "function" || typeof dnr?.updateDynamicRules !== "function") return [];
    try {
      const rules = await dnr.getDynamicRules();
      const staleIds = (Array.isArray(rules) ? rules : [])
        .filter((rule) => rule &&
          Number.isInteger(rule.id) &&
          isTemporaryRefererRuleId(rule.id) &&
          rule.action?.type === "modifyHeaders" &&
          !activeTemporaryRefererRuleIds.has(rule.id))
        .map((rule) => rule.id);
      if (staleIds.length) await dnr.updateDynamicRules({ removeRuleIds: staleIds });
      return staleIds;
    } catch {
      return [];
    }
  }

  try {
    const runtime = root.chrome?.runtime;
    if (typeof runtime?.onStartup?.addListener === "function") {
      runtime.onStartup.addListener(() => { cleanupStaleTemporaryRefererRules(); });
    }
    if (typeof runtime?.onInstalled?.addListener === "function") {
      runtime.onInstalled.addListener(() => { cleanupStaleTemporaryRefererRules(); });
    }
  } catch {}
  // SERP temporary referer rules (session-scoped) END

  async function installTemporaryRefererRule(videoUrl, refererUrl, logger) {
    const updateRules = getTemporaryRuleUpdater();
    if (!videoUrl || !refererUrl || !updateRules) return null;
    const ruleId = allocateTemporaryRefererRuleId();
    const requestHost = (() => {
      try { return new URL(videoUrl).hostname; } catch { return ""; }
    })();
    const resourceTypes = ["xmlhttprequest", "media", "other", "main_frame", "sub_frame"];
    const buildRule = (condition) => ({
      id: ruleId,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "Referer", operation: "set", value: refererUrl }],
      },
      condition: {
        ...condition,
        resourceTypes,
      },
    });
    const installRule = async (condition) => {
      await updateRules({
        removeRuleIds: [ruleId],
        addRules: [buildRule(condition)],
      });
      activeTemporaryRefererRuleIds.add(ruleId);
      trackTemporaryRefererRule(ruleId);
      return ruleId;
    };
    try {
      const regexFilter = `^${escapeRegex(serpDnrWireUrl(videoUrl))}$`;
      if (regexFilter.length <= 1900) return await installRule({ regexFilter });
    } catch (error) {
      try { getLogger(logger).warn("Failed to install exact temporary referer rule", error); } catch {}
    }
    try {
      if (requestHost) return await installRule({ requestDomains: [requestHost] });
    } catch (error) {
      try { getLogger(logger).warn("Failed to install host temporary referer rule", error); } catch {}
    }
    return null;
  }

  // SERP referer-gated download probe BEGIN
  // chrome.downloads.download() requests never get declarativeNetRequest modifyHeaders rules: in a local
  // probe (Chrome for Testing 147 and 156, headless and headed, with and without Playwright) no condition
  // shape (regexFilter, urlFilter, requestDomains, any resourceTypes, tabIds [-1], initiatorDomains) set
  // the Referer, any other request header or a response header on a download, and the downloads API
  // refuses Referer in its own headers option ("Unsafe request header name"). The extension's own fetch()
  // (worker or offscreen document) does get the rule. So a "header-rule" Chrome download always goes out
  // without the Referer; a server that gates the media on it answers 403/404 or a small decoy file.
  // Before such a download the background asks this function whether the offscreen MP4 path (offscreen
  // fetch + session Referer rule) is needed: one 2-byte Range request the way the Chrome download sends
  // it (cookies, no Referer); only when that answer looks wrong (non-2xx, HTML/JSON, or a total size
  // under 1 MiB) a second one the way the offscreen fetch sends it (Referer from a session rule limited
  // to this extension's non-tab requests to that host). True only when the Referer request gets a 2xx
  // media answer that the plain request did not (or a larger file). Any error answers false, so the
  // Chrome download runs exactly as before. Rule ids 1040000-1049999.
  const REFERER_PROBE_RULE_ID_MIN = 1040000;
  const REFERER_PROBE_RULE_ID_SPAN = 10000;
  const REFERER_PROBE_TIMEOUT_MS = 8000;
  const REFERER_PROBE_MIN_TOTAL_BYTES = 1048576;
  let refererProbeSequence = 0;

  async function refererProbeRequest(url, credentials) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REFERER_PROBE_TIMEOUT_MS) : null;
    try {
      const response = await root.fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-1" },
        credentials,
        cache: "no-store",
        referrerPolicy: "no-referrer",
        ...(controller ? { signal: controller.signal } : {}),
      });
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      const rangeTotal = Number((String(response.headers.get("content-range") || "").match(/\/(\d+)\s*$/) || [])[1] || 0);
      const total = rangeTotal || (response.status === 200 ? Number(response.headers.get("content-length") || 0) : 0);
      try { await response.body?.cancel?.(); } catch {}
      const media = response.status >= 200 && response.status < 300 && !/text\/html|application\/(?:json|xml)/.test(contentType);
      return { ok: media, status: response.status, total, contentType };
    } catch (error) {
      return { ok: false, status: 0, total: 0, contentType: "", error: String(error?.message || error) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function refererGatedDownloadNeedsOffscreen(options = {}) {
    const { url, refererUrl, omitCookies = false, offscreenCredentials, logger } = options;
    const dnr = root.chrome?.declarativeNetRequest;
    let host = "";
    try {
      const parsed = new URL(String(url || ""));
      if (parsed.protocol === "http:" || parsed.protocol === "https:") host = parsed.hostname;
      const referer = new URL(String(refererUrl || ""));
      if (referer.protocol !== "http:" && referer.protocol !== "https:") return false;
    } catch {
      return false;
    }
    if (!host || refererUrl === url || typeof root.fetch !== "function" || typeof dnr?.updateSessionRules !== "function") return false;
    const log = (result, detail) => {
      try { console.log("[download] referer-probe", { host, result, ...detail }); } catch {}
      return result === "offscreen";
    };
    try {
      const plain = await refererProbeRequest(url, omitCookies ? "omit" : "include");
      if (plain.ok && (!plain.total || plain.total >= REFERER_PROBE_MIN_TOTAL_BYTES)) {
        return log("chrome", { plain: plain.status, plainTotal: plain.total });
      }
      refererProbeSequence = (refererProbeSequence + 1) % REFERER_PROBE_RULE_ID_SPAN;
      const ruleId = REFERER_PROBE_RULE_ID_MIN + ((Date.now() + refererProbeSequence) % REFERER_PROBE_RULE_ID_SPAN);
      const condition = { requestDomains: [host], resourceTypes: ["xmlhttprequest", "other"] };
      const extensionId = root.chrome?.runtime?.id;
      if (extensionId) condition.initiatorDomains = [extensionId];
      const rule = (extra) => ({
        id: ruleId,
        priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "Referer", operation: "set", value: String(refererUrl) }] },
        condition: { ...condition, ...extra },
      });
      try {
        await dnr.updateSessionRules({ removeRuleIds: [ruleId], addRules: [rule({ tabIds: [-1] })] });
      } catch {
        await dnr.updateSessionRules({ removeRuleIds: [ruleId], addRules: [rule({})] });
      }
      let withReferer;
      try {
        withReferer = await refererProbeRequest(url, offscreenCredentials || "same-origin");
      } finally {
        try { await dnr.updateSessionRules({ removeRuleIds: [ruleId] }); } catch {}
      }
      const better = withReferer.ok && (!plain.ok || (withReferer.total > plain.total));
      return log(better ? "offscreen" : "chrome", {
        plain: plain.status,
        plainTotal: plain.total,
        referer: withReferer.status,
        refererTotal: withReferer.total,
      });
    } catch (error) {
      try { getLogger(logger).warn("Referer download probe failed", error); } catch {}
      return false;
    }
  }
  // SERP referer-gated download probe END

  async function downloadMp4WithOffscreen(options = {}) {
    const {
      videoUrl,
      filename,
      refererUrl,
      ensureOffscreenDocument,
      downloadProgress,
      logger,
      rangeRequest,
    } = options;

    if (isAdCreativeUrl(videoUrl)) throw new Error(AD_CREATIVE_DOWNLOAD_ERROR);

    try {
      if (typeof logger === "function") {
        try {
          logger("Downloading MP4 with headers via offscreen:", videoUrl, "referer:", refererUrl);
        } catch {}
      }

      if (typeof ensureOffscreenDocument === "function") {
        await ensureOffscreenDocument();
      }

      const dnrRuleId = await installTemporaryRefererRule(videoUrl, refererUrl, logger);
      const downloadId = `mp4-${Date.now()}`;
      const ack = await new Promise((resolve, reject) => {
        try {
          root.chrome.runtime.sendMessage({
            type: "PROCESS_MP4_DOWNLOAD",
            downloadId,
            fileName: filename,
            videoUrl,
            refererUrl,
            dnrRuleId,
            rangeRequest: Boolean(rangeRequest || shouldUseRangeRequest(videoUrl)),
            typeHint: downloadTypeHints.get(String(videoUrl || "")) || "",
          }, (resp) => {
            if (root.chrome.runtime.lastError) {
              reject(new Error(root.chrome.runtime.lastError.message));
            } else {
              resolve(resp);
            }
          });
        } catch (error) {
          reject(error);
        }
      });

      if (!ack || ack.success !== true) {
        removeTemporaryRefererRule(dnrRuleId);
        throw new Error(ack?.error || "Failed to start MP4 download");
      }

      if (typeof dnrRuleId === "number") holdTemporaryRefererRuleForDownload(downloadId, dnrRuleId);
      downloadProgress?.set?.(downloadId, { startTime: Date.now(), videoUrl, filename });
      return downloadId;
    } catch (error) {
      console.error("Error in downloadWithHeaders:", error);
      throw error;
    }
  }

  function handleActionClick(options = {}) {
    const {
      tab,
      isAllowedTab,
      messageAction = "getVideoInfo",
      setCurrentDownloadTabId,
      afterSetCurrentDownloadTabId,
      lastErrorContext,
      expectResponse = true,
      openPopup = true,
      notifyOnNoVideo = true,
      notifyOnWrongSite = true,
      notify,
      noVideoTitle = "No Video Found",
      noVideoMessage = "Could not find a video on this page.",
      wrongSiteTitle = "Wrong Site",
      wrongSiteMessage = `This extension only works on ${root.SiteConfig?.SITE_NAME || "this site"} pages.`,
      logger,
    } = options;

    let allowed = true;
    if (typeof isAllowedTab === "function") {
      try {
        allowed = Boolean(isAllowedTab(tab));
      } catch (error) {
        allowed = false;
        try {
          getLogger(logger).warn("Action click tab predicate failed:", error);
        } catch {}
      }
    }

    if (!allowed) {
      if (notifyOnWrongSite) notifyUser(notify, wrongSiteTitle, wrongSiteMessage);
      return false;
    }

    const tabId = tab?.id || null;
    if (typeof setCurrentDownloadTabId === "function") setCurrentDownloadTabId(tabId);
    if (typeof afterSetCurrentDownloadTabId === "function") {
      try {
        afterSetCurrentDownloadTabId(tabId);
      } catch {}
    }

    try {
      if (!expectResponse) {
        root.chrome.tabs.sendMessage(tabId, { action: messageAction });
        return true;
      }

      root.chrome.tabs.sendMessage(tabId, { action: messageAction }, (response) => {
        const lastError = root.chrome?.runtime?.lastError;
        if (lastError) {
          try {
            getLogger(logger).log(lastErrorContext || "Action click getVideoInfo failed:", lastError.message || lastError);
          } catch {}
          return;
        }
        if (response && response.success) {
          if (openPopup && root.chrome?.action?.openPopup) root.chrome.action.openPopup();
        } else if (notifyOnNoVideo) {
          notifyUser(notify, noVideoTitle, noVideoMessage);
        }
      });
      return true;
    } catch (error) {
      try {
        getLogger(logger).warn("Action click handling failed:", error);
      } catch {}
      return false;
    }
  }

  function getOffscreenDocumentConfig() {
    return getBackgroundConfig().offscreenDocument || {};
  }

  let offscreenDocumentCreationPromise = null;

  async function hasOffscreenDocument(chromeRef, documentUrl) {
    try {
      if (chromeRef.runtime.getContexts) {
        const existingContexts = await chromeRef.runtime.getContexts({
          contextTypes: ["OFFSCREEN_DOCUMENT"],
          documentUrls: [documentUrl],
        });
        return Array.isArray(existingContexts) && existingContexts.length > 0;
      }
      return Boolean(chromeRef.offscreen.hasDocument && await chromeRef.offscreen.hasDocument());
    } catch {
      return false;
    }
  }

  async function ensureOffscreenDocument(options = {}) {
    const configured = getOffscreenDocumentConfig();
    const logger = options.logger;
    const url = options.url || configured.url || "offscreen.html";
    const reasons = Array.isArray(options.reasons) && options.reasons.length
      ? options.reasons
      : Array.isArray(configured.reasons) && configured.reasons.length
        ? configured.reasons
        : ["DOM_SCRAPING"];
    const justification = options.justification || configured.justification || "Process media streams and create downloadable files";
    const logMessage = options.logMessage || configured.logMessage || "Creating offscreen document";

    const chromeRef = root.chrome;
    if (!chromeRef?.offscreen?.createDocument) {
      throw new Error("Chrome offscreen API is not available.");
    }

    const documentUrl = chromeRef.runtime.getURL(url);
    if (await hasOffscreenDocument(chromeRef, documentUrl)) return false;

    if (!offscreenDocumentCreationPromise) {
      offscreenDocumentCreationPromise = (async () => {
        if (await hasOffscreenDocument(chromeRef, documentUrl)) return false;

        try {
          getLogger(logger).log(logMessage);
        } catch {}

        try {
          await chromeRef.offscreen.createDocument({
            url,
            reasons,
            justification,
          });
          return true;
        } catch (error) {
          if (/single offscreen document/i.test(String(error?.message || error)) && await hasOffscreenDocument(chromeRef, documentUrl)) {
            return false;
          }
          throw error;
        }
      })();
    }

    try {
      return await offscreenDocumentCreationPromise;
    } finally {
      offscreenDocumentCreationPromise = null;
    }
  }

  function parseM3U8Attributes(attrString) {
    const attrs = {};
    const regex = /([A-Z-]+)=(?:"([^"]*)"|([^,]*))/g;
    let match;

    while ((match = regex.exec(String(attrString || ""))) !== null) {
      const key = match[1];
      const value = match[2] || match[3];
      attrs[key] = value;
    }

    return attrs;
  }

  function safeSendResponse(sendResponse, payload) {
    try {
      if (typeof sendResponse === "function") sendResponse(payload);
    } catch {}
  }

  function getErrorMessage(error, fallback = "Unknown error") {
    return error?.message || String(error || "") || fallback;
  }

  function withResponseTimeout(promise, timeoutMs, label) {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function respondWithPromise(sendResponse, promise, toSuccessPayload, options = {}) {
    const timeoutMs = Number(options.timeoutMs || 0);
    const label = options.label || "Background request";
    const responsePromise = timeoutMs > 0 ? withResponseTimeout(promise, timeoutMs, label) : Promise.resolve(promise);
    responsePromise
      .then((result) => safeSendResponse(sendResponse, toSuccessPayload(result)))
      .catch((error) => safeSendResponse(sendResponse, { success: false, error: getErrorMessage(error) }));
    return true;
  }

  function handleDownloadVideoMessage(options = {}) {
    const {
      request,
      sender,
      sendResponse,
      downloadVideo,
      setCurrentDownloadTabId,
    } = options;

    const runWithTab = (tabId) => {
      if (tabId && typeof setCurrentDownloadTabId === "function") setCurrentDownloadTabId(tabId);
      rememberFormatDownloadTypes(request?.videoInfo);
      return respondWithPromise(
        sendResponse,
        downloadVideoWithoutAdCreatives(downloadVideo, request?.videoInfo),
        (result) => ({ success: true, result }),
        { timeoutMs: 45000, label: "Download request" },
      );
    };

    const explicitTabId = Number(request?.tabId);
    if (Number.isFinite(explicitTabId) && explicitTabId > 0) return runWithTab(explicitTabId);

    const senderTabId = sender?.tab?.id;
    if (senderTabId) return runWithTab(senderTabId);

    try {
      root.chrome.tabs.query({ active: true, currentWindow: true })
        .then((tabs) => runWithTab(tabs && tabs.length ? tabs[0].id : null))
        .catch(() => runWithTab(null));
    } catch {
      runWithTab(null);
    }
    return true;
  }

  function handleGetVideoFormatsMessage(options = {}) {
    const { request, sendResponse, getVideoFormats } = options;
    return respondWithPromise(
      sendResponse,
      getVideoFormats(request?.videoInfo),
      (result) => {
        const out = filterAdCreativeFormatResult(Array.isArray(result) ? { formats: result } : (result || { formats: [] }));
        return { success: true, ...out };
      },
    );
  }

  function handleGetDownloadProgressMessage(options = {}) {
    const { request, sendResponse, downloadProgress } = options;
    let progress = downloadProgress?.get?.(request?.downloadId);
    // A pending Chrome start reports "starting", then the real download (or its error).
    const pendingStart = pendingChromeDownloads.get(request?.downloadId);
    if (pendingStart) progress = pendingChromeDownloadProgress(pendingStart, progress, downloadProgress);
    safeSendResponse(sendResponse, { progress });
  }

  function handleParseM3U8Message(options = {}) {
    const {
      request,
      sendResponse,
      parseM3U8,
      urlField = "url",
      envelope = false,
    } = options;
    return respondWithPromise(
      sendResponse,
      parseM3U8(request?.[urlField], request?.videoId),
      (result) => envelope ? { success: true, ...result } : result,
    );
  }

  function handleFetchM3U8PlaylistMessage(options = {}) {
    const { request, sendResponse, fetchM3U8Playlist } = options;
    return respondWithPromise(
      sendResponse,
      fetchM3U8Playlist(request?.m3u8Url, request?.videoId),
      (result) => ({ success: true, ...result }),
    );
  }

  function handleForwardAck(options = {}) {
    const { request, sendResponse, forwarder } = options;
    try {
      if (typeof forwarder === "function") forwarder(request);
    } catch {}
    safeSendResponse(sendResponse, { success: true });
    return true;
  }

  function handleLogMirror(options = {}) {
    const { request, sender, sendResponse, logger } = options;
    try {
      const lvl = String(request?.level || "log");
      const pre = request?.prefix || "Mirror";
      const src = sender?.tab?.id ? `tab:${sender.tab.id}` : "ext";
      const payload = Array.isArray(request?.args) ? request.args : [];
      const targetLogger = getLogger(logger);
      if (lvl === "error") targetLogger.error(pre, src, ...payload);
      else if (lvl === "warn") targetLogger.warn(pre, src, ...payload);
      else targetLogger.log(pre, src, ...payload);
    } catch {}
    safeSendResponse(sendResponse, { ok: true });
  }

  // SERP real-type filename BEGIN
  // Callers name every download "<title>.mp4". A Chrome download that is not an MP4 video (an image, an
  // archive, audio, a WebM/Matroska/QuickTime video) is saved with its real extension instead: from the
  // type a site adapter registered for its URL (rememberDownloadType(url, { mime, name, ext }), for
  // example from a file host's own file list), else from the URL's file extension. MP4/M4V media, HLS
  // output, blob: URLs, unknown types and names that do not end in ".mp4" are unchanged. The offscreen
  // MP4 path gets the hint as PROCESS_MP4_DOWNLOAD typeHint and also checks the bytes (offscreen.js).
  const REAL_TYPE_BY_MIME = Object.freeze({
    "image/jpeg": "jpg", "image/jpg": "jpg", "image/pjpeg": "jpg", "image/png": "png", "image/apng": "png",
    "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/bmp": "bmp", "image/heic": "heic",
    "image/heif": "heif", "image/tiff": "tiff", "image/svg+xml": "svg",
    "application/zip": "zip", "application/x-zip-compressed": "zip", "application/vnd.rar": "rar",
    "application/x-rar-compressed": "rar", "application/x-rar": "rar", "application/x-7z-compressed": "7z",
    "application/x-tar": "tar", "application/gzip": "gz", "application/x-gzip": "gz", "application/pdf": "pdf",
    "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a",
    "audio/aac": "aac", "audio/ogg": "ogg", "audio/opus": "opus", "audio/flac": "flac", "audio/x-flac": "flac",
    "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/webm": "webm",
    "video/mp4": "mp4", "video/x-m4v": "mp4", "video/webm": "webm", "video/x-matroska": "mkv",
    "video/quicktime": "mov", "video/x-msvideo": "avi", "video/x-ms-wmv": "wmv", "video/x-flv": "flv",
    "video/3gpp": "3gp",
  });
  const REAL_TYPE_EXTENSIONS = Object.freeze({
    jpg: "jpg", jpeg: "jpg", jpe: "jpg", png: "png", gif: "gif", webp: "webp", avif: "avif", bmp: "bmp",
    heic: "heic", heif: "heif", tif: "tiff", tiff: "tiff", zip: "zip", rar: "rar", "7z": "7z", tar: "tar",
    gz: "gz", pdf: "pdf", mp3: "mp3", m4a: "m4a", aac: "aac", ogg: "ogg", oga: "ogg", opus: "opus",
    flac: "flac", wav: "wav", webm: "webm", mkv: "mkv", mov: "mov", avi: "avi", wmv: "wmv", flv: "flv",
    "3gp": "3gp", svg: "svg", mp4: "mp4", m4v: "mp4",
  });
  const DOWNLOAD_TYPE_HINT_LIMIT = 200;
  const downloadTypeHints = new Map();

  function realTypeFromName(name) {
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(String(name || "").trim());
    return match ? REAL_TYPE_EXTENSIONS[match[1].toLowerCase()] || "" : "";
  }

  function realTypeFromUrl(url) {
    try {
      const parsed = new URL(String(url || ""));
      if (!/^https?:$/i.test(parsed.protocol)) return "";
      let leaf = parsed.pathname.split("/").pop() || "";
      try {
        leaf = decodeURIComponent(leaf);
      } catch {}
      return realTypeFromName(leaf);
    } catch {
      return "";
    }
  }

  // "jpg", "zip", "webm", ... or "mp4" (keep the .mp4 name) or "" (unknown).
  function realDownloadType(info = {}) {
    const mime = String(info?.mime || "").split(";")[0].trim().toLowerCase();
    return REAL_TYPE_BY_MIME[mime] ||
      realTypeFromName(info?.name) ||
      realTypeFromName(info?.ext ? `.${String(info.ext).replace(/^\./, "")}` : "") ||
      realTypeFromUrl(info?.url);
  }

  function filenameWithRealType(filename, type) {
    const name = String(filename || "");
    const ext = String(type || "").toLowerCase();
    if (!ext || ext === "mp4" || !/\.mp4$/i.test(name)) return name;
    const stem = name.slice(0, -4);
    if (realTypeFromName(stem) === ext) return stem;
    return `${stem}.${ext}`;
  }

  function rememberDownloadType(url, info = {}) {
    const key = String(url || "");
    const type = realDownloadType({ mime: info?.mime, name: info?.name, ext: info?.ext });
    if (!key || !type) return "";
    downloadTypeHints.delete(key);
    downloadTypeHints.set(key, type);
    while (downloadTypeHints.size > DOWNLOAD_TYPE_HINT_LIMIT) downloadTypeHints.delete(downloadTypeHints.keys().next().value);
    return type;
  }

  // Type facts a site adapter put on a format: the host's MIME type or original file name (file hosts
  // list both), or an ext other than the generic "mp4" default. Labels and qualities are not used.
  function formatDownloadTypeInfo(format = {}) {
    const file = format?.fileHostFile && typeof format.fileHostFile === "object" ? format.fileHostFile : {};
    const ext = String(format?.ext || "").toLowerCase();
    return {
      mime: format?.mime || format?.mime_type || format?.mimeType || format?.contentType || file.mime || "",
      name: format?.fileName || format?.file_name || format?.original_filename || file.name || "",
      ext: ext && ext !== "mp4" ? ext : "",
    };
  }

  function rememberFormatDownloadTypes(videoInfo = {}) {
    try {
      const formats = [videoInfo?.selectedFormat, ...(Array.isArray(videoInfo?.formats) ? videoInfo.formats : [])];
      for (const format of formats) {
        if (!format || typeof format !== "object" || !format.url || format.format_type === "hls") continue;
        rememberDownloadType(format.url, formatDownloadTypeInfo(format));
      }
    } catch {}
  }

  function downloadTypeFor(url) {
    return downloadTypeHints.get(String(url || "")) || realTypeFromUrl(url);
  }

  function realTypeDownloadOptions(options = {}) {
    const filename = typeof options?.filename === "string" ? options.filename : "";
    if (!/\.mp4$/i.test(filename)) return options;
    const next = filenameWithRealType(filename, downloadTypeFor(options.url));
    return next === filename ? options : { ...options, filename: next };
  }
  // SERP real-type filename END

  // SERP filename ASCII fallback BEGIN
  // Linux Chromium in a C/POSIX (non-UTF-8) locale rejects every non-ASCII chrome.downloads.download
  // filename ("Invalid filename"). When a download with a non-ASCII name fails with a filename error,
  // retry once with the old ASCII-only name (folder kept; "<site>-<time>" if nothing is left).
  function asciiFilenamePart(text) {
    let value = sanitizeFilename(text);
    try {
      value = value.normalize("NFKD");
    } catch {}
    return value
      .replace(/[^A-Za-z0-9 !#$%&'()+,.;=@\[\]^_`{}~-]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function asciiFallbackFilename(filename) {
    const parts = String(filename || "").split("/");
    const leaf = parts.pop() || "";
    const folder = parts.map((part) => (/[^\x00-\x7f]/.test(part) ? asciiFilenamePart(part) : part)).filter(Boolean);
    const extMatch = /\.[A-Za-z0-9]{1,5}$/.exec(leaf);
    const ext = extMatch ? extMatch[0] : ".mp4";
    const stem = asciiFilenamePart(extMatch ? leaf.slice(0, -ext.length) : leaf).replace(/[. ]+$/, "");
    const site = asciiFilenamePart(root.SiteConfig?.SITE_NAME || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "video";
    const name = /[A-Za-z0-9]/.test(stem) ? stem : `${site}-${Date.now().toString(36)}`;
    return [...folder, `${name}${ext}`].join("/");
  }

  function chromeDownloadOnce(options) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error, downloadId) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(downloadId);
      };
      try {
        const maybePromise = root.chrome.downloads.download(options, (downloadId) => {
          const lastError = root.chrome.runtime?.lastError;
          if (lastError) done(new Error(lastError.message || String(lastError)));
          else done(null, downloadId);
        });
        if (maybePromise && typeof maybePromise.then === "function") maybePromise.then((downloadId) => done(null, downloadId), done);
      } catch (error) {
        done(error);
      }
    });
  }

  async function downloadWithFilenameFallback(options = {}) {
    options = realTypeDownloadOptions(options);
    try {
      return await chromeDownloadOnce(options);
    } catch (error) {
      const filename = typeof options?.filename === "string" ? options.filename : "";
      if (!/filename/i.test(getErrorMessage(error, "")) || !/[^\x00-\x7f]/.test(filename)) throw error;
      const asciiName = asciiFallbackFilename(filename);
      try {
        root.console?.warn?.("[SERP] Chrome rejected the download filename; retrying with an ASCII name:", asciiName);
      } catch {}
      return chromeDownloadOnce({ ...options, filename: asciiName });
    }
  }
  // SERP filename ASCII fallback END

  function getDownloadFolder(explicitFolder) {
    return explicitFolder || root.SiteConfig?.OFFSCREEN?.downloadFolder || root.SiteConfig?.SITE_NAME || "Downloads";
  }

  async function handleDownloadBlobMessage(options = {}) {
    const {
      request,
      sendResponse,
      downloadProgress,
      monitorDownload,
      logger,
      downloadFolder,
    } = options;

    try {
      const folder = getDownloadFolder(downloadFolder);
      const chromeDownloadId = await downloadWithFilenameFallback({
        url: request?.blobUrl,
        filename: `${folder}/${request?.filename || "video.mp4"}`,
        saveAs: false,
      });

      const originalProgress = downloadProgress?.get?.(request?.originalDownloadId);
      if (originalProgress) {
        downloadProgress.delete(request.originalDownloadId);
        downloadProgress.set(chromeDownloadId, {
          ...originalProgress,
          chromeDownloadId,
        });

        if (typeof monitorDownload === "function") {
          monitorDownload(chromeDownloadId, request?.filename);
        }
      }

      safeSendResponse(sendResponse, {
        success: true,
        chromeDownloadId,
      });
    } catch (error) {
      try {
        getLogger(logger).error("Error downloading blob:", error);
      } catch {}
      safeSendResponse(sendResponse, {
        success: false,
        error: getErrorMessage(error),
      });
    }
  }

  function getSegmentProgress(message) {
    const segmentMatch = message?.status?.match(/Downloaded segment (\d+)\/(\d+)/);
    const explicitSegmentIndex = Number(message?.segmentIndex) || 0;
    const explicitTotalSegments = Number(message?.totalSegments) || 0;
    if (explicitSegmentIndex || explicitTotalSegments) {
      return {
        segmentIndex: explicitSegmentIndex,
        totalSegments: explicitTotalSegments || 100,
      };
    }
    return {
      segmentIndex: segmentMatch ? parseInt(segmentMatch[1], 10) : 0,
      totalSegments: segmentMatch ? parseInt(segmentMatch[2], 10) : 100,
    };
  }

  async function forwardProgressMessages(tabId, canonicalPayload, legacyPayload, logger) {
    if (!tabId) return false;
    const canonicalOk = await sendMessageToTabSafely(tabId, canonicalPayload, logger);
    const legacyOk = legacyPayload ? await sendMessageToTabSafely(tabId, legacyPayload, logger) : false;
    return canonicalOk || legacyOk;
  }

  function recordDownloadProgress(downloadProgress, payload = {}) {
    if (!downloadProgress || typeof downloadProgress.set !== "function" || !payload.downloadId) return;
    const existing = typeof downloadProgress.get === "function" ? downloadProgress.get(payload.downloadId) : null;
    downloadProgress.set(payload.downloadId, {
      ...(existing || {}),
      status: payload.status || existing?.status || "",
      progress: typeof payload.progress === "number" ? payload.progress : (existing?.progress || 0),
      downloadedBytes: payload.downloadedBytes ?? existing?.downloadedBytes ?? 0,
      totalBytes: payload.totalBytes ?? existing?.totalBytes ?? 0,
      segmentIndex: payload.segmentIndex ?? existing?.segmentIndex ?? 0,
      totalSegments: payload.totalSegments ?? existing?.totalSegments ?? 0,
      fileName: payload.filename || payload.fileName || existing?.fileName || existing?.filename || "",
      filename: payload.filename || payload.fileName || existing?.filename || existing?.fileName || "",
      chromeDownloadId: payload.chromeDownloadId ?? existing?.chromeDownloadId,
      error: payload.error || existing?.error || "",
      updatedAt: Date.now(),
    });
  }

  async function notifyDownloadProgressToContent({
    tabId,
    downloadId,
    filename,
    strategy,
    status,
    progress = 0,
    downloadedBytes = 0,
    totalBytes = 0,
    segmentIndex = 0,
    totalSegments = 0,
    isHLS = false,
    error = "",
    downloadProgress,
    logger,
  } = {}) {
    if (!downloadId) return false;
    recordDownloadProgress(downloadProgress, {
      downloadId,
      filename,
      status: status || (error ? "Failed" : "Downloading..."),
      progress,
      downloadedBytes,
      totalBytes,
      segmentIndex,
      totalSegments,
      error,
    });
    if (!tabId) return false;
    const hls = Boolean(
      isHLS ||
      String(strategy || "").toLowerCase().includes("hls") ||
      String(downloadId).toLowerCase().includes("hls"),
    );
    const legacyPayload = hls
      ? {
          action: error ? "hlsError" : "hlsProgress",
          data: {
            downloadId,
            filename,
            segmentIndex,
            totalSegments,
            progress,
            status: status || (error ? "Failed" : "Processing HLS..."),
            error,
          },
        }
      : {
          action: error ? "mp4Error" : "mp4Progress",
          data: {
            downloadId,
            filename,
            downloaded: downloadedBytes,
            total: totalBytes,
            progress,
            status: status || (error ? "Failed" : "Downloading..."),
            error,
          },
        };
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId,
        filename,
        strategy: strategy || (hls ? "background-hls" : "background-mp4"),
        status: status || (error ? "Failed" : "Downloading..."),
        progress,
        downloadedBytes,
        totalBytes,
        segmentIndex,
        totalSegments,
        isHLS: hls,
        error,
      },
    }, legacyPayload, logger);
  }

  function formatTotalBytes(format) {
    return Number(
      format?.filesize ||
        format?.filesize_approx ||
        format?.contentLength ||
        format?.size ||
        format?.totalBytes ||
        0,
    ) || 0;
  }

  async function notifyContentDownloadStarted({
    tabId,
    downloadId,
    filename,
    selectedFormat,
    format,
    strategy = "chrome",
    isHLS = false,
    downloadProgress,
    logger,
  } = {}) {
    const rawFormat = selectedFormat || format || {};
    // Chrome-path downloads show the name realTypeDownloadOptions saved them under.
    const shownFilename = strategy === "chrome" && !isHLS && typeof filename === "string" && rawFormat.format_type !== "hls"
      ? filenameWithRealType(filename, downloadTypeFor(rawFormat.url))
      : filename;
    return notifyDownloadProgressToContent({
      tabId,
      downloadId,
      filename: shownFilename,
      strategy,
      status: "Download started...",
      progress: 1,
      downloadedBytes: 0,
      totalBytes: formatTotalBytes(rawFormat),
      isHLS,
      downloadProgress,
      logger,
    });
  }

  async function forwardHLSProgress({ tabId, message, downloadProgress, logger }) {
    const { segmentIndex, totalSegments } = getSegmentProgress(message);
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName,
      status: message?.status,
      progress: message?.progress,
      segmentIndex,
      totalSegments,
    });
    if (!tabId) return false;
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        strategy: "offscreen-hls",
        status: message?.status,
        progress: message?.progress,
        segmentIndex,
        totalSegments,
      },
    }, {
      action: "hlsProgress",
      data: {
        downloadId: message?.downloadId,
        segmentIndex,
        totalSegments,
        progress: message?.progress,
        status: message?.status,
      },
    }, logger);
  }

  async function forwardHLSComplete(options = {}) {
    const { tabId, downloadProgress, logger, onSettled } = options;
    let { message } = options;
    if (message?.awaitChromeConfirmation) {
      message = await confirmOffscreenSave({ ...options, kind: "hls" });
      if (!message) return false;
    }
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName,
      status: "Complete",
      progress: 100,
      downloadedBytes: message?.fileSize || 0,
      totalBytes: message?.fileSize || 0,
      chromeDownloadId: message?.chromeDownloadId,
    });
    settleDownload(onSettled, { downloadId: message?.downloadId, ok: true, reason: "download_succeeded" });
    if (!tabId) return false;
    // Stream engine note for a saved-with-gaps or original-format file ("about 8 s missing in 2 places").
    const warning = typeof message?.warning === "string" ? message.warning.slice(0, 200) : "";
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        strategy: "offscreen-hls",
        status: "Complete",
        progress: 100,
        downloadedBytes: message?.fileSize || 0,
        totalBytes: message?.fileSize || 0,
        ...(warning ? { warning } : {}),
      },
    }, {
      action: "hlsComplete",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        fileSize: message?.fileSize || 0,
        ...(warning ? { warning, status: "Downloaded (" + warning + ")" } : {}),
      },
    }, logger);
  }

  async function forwardHLSError({ tabId, message, downloadProgress, logger }) {
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName || "Unknown video.mp4",
      status: "Failed",
      progress: 0,
      error: message?.error,
    });
    if (!tabId) return false;
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName || "Unknown video.mp4",
        strategy: "offscreen-hls",
        status: "Failed",
        progress: 0,
        error: message?.error,
      },
    }, {
      action: "hlsError",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName || "Unknown video.mp4",
        error: message?.error,
      },
    }, logger);
  }

  async function forwardMP4Progress({ tabId, message, downloadProgress, logger }) {
    touchTemporaryRefererRuleForDownload(message?.downloadId);
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName,
      status: message?.status || "Downloading...",
      progress: message?.progress || 0,
      downloadedBytes: message?.downloadedBytes || 0,
      totalBytes: message?.totalBytes || 0,
    });
    if (!tabId) return false;
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        strategy: "offscreen-mp4",
        status: message?.status || "Downloading...",
        downloadedBytes: message?.downloadedBytes || 0,
        totalBytes: message?.totalBytes || 0,
        progress: message?.progress || 0,
      },
    }, {
      action: "mp4Progress",
      data: {
        downloadId: message?.downloadId,
        downloaded: message?.downloadedBytes || 0,
        total: message?.totalBytes || 0,
        progress: message?.progress || 0,
        status: message?.status || "Downloading...",
      },
    }, logger);
  }

  async function forwardMP4Complete(options = {}) {
    const { tabId, downloadProgress, logger, onSettled } = options;
    let { message } = options;
    // The offscreen fetch is finished; the temporary Referer rule is no longer needed for the save.
    releaseTemporaryRefererRuleForDownload(message?.downloadId);
    if (message?.awaitChromeConfirmation) {
      message = await confirmOffscreenSave({ ...options, kind: "mp4" });
      if (!message) return false;
    }
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName,
      status: "Complete",
      progress: 100,
      downloadedBytes: message?.fileSize || message?.totalBytes || 0,
      totalBytes: message?.fileSize || message?.totalBytes || 0,
      chromeDownloadId: message?.chromeDownloadId,
    });
    settleDownload(onSettled, { downloadId: message?.downloadId, ok: true, reason: "download_succeeded" });
    if (!tabId) return false;
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        strategy: "offscreen-mp4",
        status: "Complete",
        progress: 100,
        downloadedBytes: message?.fileSize || message?.totalBytes || 0,
        totalBytes: message?.fileSize || message?.totalBytes || 0,
      },
    }, {
      action: "mp4Complete",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName,
        fileSize: message?.fileSize || 0,
      },
    }, logger);
  }

  async function forwardMP4Error({ tabId, message, downloadProgress, logger }) {
    releaseTemporaryRefererRuleForDownload(message?.downloadId);
    recordDownloadProgress(downloadProgress, {
      downloadId: message?.downloadId,
      filename: message?.fileName || "Unknown video.mp4",
      status: "Failed",
      progress: 0,
      error: message?.error || "Unknown error",
    });
    if (!tabId) return false;
    return forwardProgressMessages(tabId, {
      action: "downloadProgress",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName || "Unknown video.mp4",
        strategy: "offscreen-mp4",
        status: "Failed",
        progress: 0,
        error: message?.error || "Unknown error",
      },
    }, {
      action: "mp4Error",
      data: {
        downloadId: message?.downloadId,
        filename: message?.fileName || "Unknown video.mp4",
        error: message?.error || "Unknown error",
      },
    }, logger);
  }

  // SERP offscreen referer rules via background BEGIN
  // An offscreen document can only use chrome.runtime, so offscreen.js (OFFSCREEN.fetch.useTemporaryRefererRule)
  // asks this worker to set the Referer (and the Origin, for OFFSCREEN.fetch.includeOriginHeader) for the
  // hosts it fetches; fetch() can send neither. The rule is a session rule limited to
  // those hosts and to requests this extension makes outside any tab (initiatorDomains = the extension
  // id, tabIds = [-1]); dynamic rules (without tabIds) are only a fallback. offscreen.js removes it
  // when its fetches settle; it also expires OFFSCREEN_REFERER_RULE_TTL_MS after its last install or
  // renew, and rules a previous worker instance left behind are removed when this worker starts.
  // Only extension pages may ask (no tab), only http(s) referers and origins, at most 8 hosts per rule and 32
  // rules. Without the declarativeNetRequest permission the answer is code "permission-missing" and
  // the offscreen fetches as before. Ids 1290000-1299999 (inside the bridge range 1200000-1299999).
  const OFFSCREEN_REFERER_INSTALL_ACTION = "serpInstallOffscreenRefererRule";
  const OFFSCREEN_REFERER_REMOVE_ACTION = "serpRemoveOffscreenRefererRule";
  const OFFSCREEN_REFERER_RULE_ID_MIN = 1290000;
  const OFFSCREEN_REFERER_RULE_ID_MAX = 1300000; // exclusive
  const OFFSCREEN_REFERER_RULE_TTL_MS = 120000;
  const OFFSCREEN_REFERER_MAX_HOSTS = 8;
  const OFFSCREEN_REFERER_MAX_RULES = 32;
  const OFFSCREEN_REFERER_RESOURCE_TYPES = ["xmlhttprequest", "media", "other"];
  const offscreenRefererRules = new Map(); // leaseKey -> { ruleId, session, timer }
  let offscreenRefererRuleSequence = 0;

  function offscreenRefererHasPermission() {
    try {
      const permissions = root.chrome?.runtime?.getManifest?.()?.permissions;
      return Array.isArray(permissions) &&
        (permissions.includes("declarativeNetRequest") || permissions.includes("declarativeNetRequestWithHostAccess"));
    } catch {
      return false;
    }
  }

  function offscreenRefererValidReferer(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || text.length > 2048 || /[\u0000-\u001f\u007f]/.test(text)) return "";
    try {
      const parsed = new URL(text);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? text : "";
    } catch {
      return "";
    }
  }

  function offscreenRefererValidOrigin(value) {
    if (value === undefined || value === null || value === "") return { ok: true, origin: "" };
    const text = typeof value === "string" ? value.trim() : "";
    try {
      const parsed = new URL(text);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === text) {
        return { ok: true, origin: parsed.origin };
      }
    } catch {}
    return { ok: false, origin: "" };
  }

  function offscreenRefererValidHosts(value) {
    if (!Array.isArray(value) || !value.length || value.length > OFFSCREEN_REFERER_MAX_HOSTS) return null;
    const hosts = [];
    for (const entry of value) {
      const host = typeof entry === "string" ? entry.trim().toLowerCase() : "";
      if (!host || host.length > 253 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) return null;
      if (!hosts.includes(host)) hosts.push(host);
    }
    return hosts;
  }

  function offscreenRefererSenderAllowed(sender) {
    const runtimeId = root.chrome?.runtime?.id;
    if (!sender || sender.tab) return false;
    return !runtimeId || !sender.id || sender.id === runtimeId;
  }

  function allocateOffscreenRefererRuleId() {
    const span = OFFSCREEN_REFERER_RULE_ID_MAX - OFFSCREEN_REFERER_RULE_ID_MIN;
    const used = new Set([...offscreenRefererRules.values()].map((entry) => entry.ruleId));
    for (let attempt = 0; attempt < span; attempt += 1) {
      offscreenRefererRuleSequence = (offscreenRefererRuleSequence + 1) % span;
      const ruleId = OFFSCREEN_REFERER_RULE_ID_MIN + ((Date.now() + offscreenRefererRuleSequence) % span);
      if (!used.has(ruleId)) return ruleId;
    }
    return null;
  }

  async function removeOffscreenRefererRule(leaseKey) {
    const entry = offscreenRefererRules.get(leaseKey);
    if (!entry) return false;
    offscreenRefererRules.delete(leaseKey);
    if (entry.timer && typeof clearTimeout === "function") clearTimeout(entry.timer);
    const dnr = root.chrome?.declarativeNetRequest;
    try {
      if (entry.session) await dnr.updateSessionRules({ removeRuleIds: [entry.ruleId] });
      else await dnr.updateDynamicRules({ removeRuleIds: [entry.ruleId] });
    } catch {}
    return true;
  }

  async function installOffscreenRefererRule(request, sender) {
    if (!offscreenRefererSenderAllowed(sender)) {
      return { success: false, code: "sender-not-allowed", error: "Only extension pages may request an offscreen Referer rule" };
    }
    if (!offscreenRefererHasPermission()) {
      return { success: false, code: "permission-missing", error: "Manifest lacks the declarativeNetRequest permission; offscreen Referer rule not installed" };
    }
    const dnr = root.chrome?.declarativeNetRequest;
    const session = typeof dnr?.updateSessionRules === "function";
    if (!session && typeof dnr?.updateDynamicRules !== "function") {
      return { success: false, code: "unsupported", error: "declarativeNetRequest is unavailable" };
    }
    const leaseKey = typeof request?.leaseKey === "string" ? request.leaseKey : "";
    if (!leaseKey || leaseKey.length > 200) return { success: false, code: "invalid-request", error: "Invalid leaseKey" };
    const referer = offscreenRefererValidReferer(request?.referer);
    if (!referer) return { success: false, code: "invalid-request", error: "Referer must be an http(s) URL" };
    const origin = offscreenRefererValidOrigin(request?.origin);
    if (!origin.ok) return { success: false, code: "invalid-request", error: "Origin must be an http(s) origin" };
    const hosts = offscreenRefererValidHosts(request?.hosts);
    if (!hosts) {
      return { success: false, code: "invalid-request", error: "hosts must be 1-" + OFFSCREEN_REFERER_MAX_HOSTS + " host names" };
    }
    let entry = offscreenRefererRules.get(leaseKey);
    const isNew = !entry;
    if (isNew) {
      if (offscreenRefererRules.size >= OFFSCREEN_REFERER_MAX_RULES) {
        return { success: false, code: "too-many-rules", error: "Too many offscreen Referer rules" };
      }
      const ruleId = allocateOffscreenRefererRuleId();
      if (ruleId === null) return { success: false, code: "too-many-rules", error: "No free rule id" };
      entry = { ruleId, session, timer: null };
      offscreenRefererRules.set(leaseKey, entry);
    }
    const condition = { requestDomains: hosts, resourceTypes: [...OFFSCREEN_REFERER_RESOURCE_TYPES] };
    const extensionId = root.chrome?.runtime?.id;
    if (extensionId) condition.initiatorDomains = [extensionId];
    const requestHeaders = [{ header: "Referer", operation: "set", value: referer }];
    if (origin.origin) requestHeaders.push({ header: "Origin", operation: "set", value: origin.origin });
    const buildRule = (extra) => ({
      id: entry.ruleId,
      priority: 1,
      action: { type: "modifyHeaders", requestHeaders },
      condition: { ...condition, ...extra },
    });
    try {
      if (entry.session) {
        try {
          await dnr.updateSessionRules({ removeRuleIds: [entry.ruleId], addRules: [buildRule({ tabIds: [-1] })] });
        } catch {
          // Browsers without tabIds support for session rules.
          await dnr.updateSessionRules({ removeRuleIds: [entry.ruleId], addRules: [buildRule({})] });
        }
      } else {
        await dnr.updateDynamicRules({ removeRuleIds: [entry.ruleId], addRules: [buildRule({})] });
      }
    } catch (error) {
      if (isNew && offscreenRefererRules.get(leaseKey) === entry) offscreenRefererRules.delete(leaseKey);
      return { success: false, code: "install-failed", error: String(error?.message || error) };
    }
    if (offscreenRefererRules.get(leaseKey) !== entry) {
      // Removed while the install was in flight.
      try {
        if (entry.session) await dnr.updateSessionRules({ removeRuleIds: [entry.ruleId] });
        else await dnr.updateDynamicRules({ removeRuleIds: [entry.ruleId] });
      } catch {}
      return { success: false, code: "removed", error: "Rule was removed while it was being installed" };
    }
    if (entry.timer && typeof clearTimeout === "function") clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { removeOffscreenRefererRule(leaseKey); }, OFFSCREEN_REFERER_RULE_TTL_MS);
    return { success: true, ruleId: entry.ruleId, ttlMs: OFFSCREEN_REFERER_RULE_TTL_MS, scope: entry.session ? "session" : "dynamic" };
  }

  async function cleanupOrphanedOffscreenRefererRules() {
    const dnr = root.chrome?.declarativeNetRequest;
    if (typeof dnr?.getSessionRules !== "function" || typeof dnr?.updateSessionRules !== "function") return [];
    try {
      const rules = await dnr.getSessionRules();
      const active = new Set([...offscreenRefererRules.values()].map((entry) => entry.ruleId));
      const staleIds = (Array.isArray(rules) ? rules : [])
        .filter((rule) => rule &&
          Number.isInteger(rule.id) &&
          rule.id >= OFFSCREEN_REFERER_RULE_ID_MIN &&
          rule.id < OFFSCREEN_REFERER_RULE_ID_MAX &&
          rule.action?.type === "modifyHeaders" &&
          !active.has(rule.id))
        .map((rule) => rule.id);
      if (staleIds.length) await dnr.updateSessionRules({ removeRuleIds: staleIds });
      return staleIds;
    } catch {
      return [];
    }
  }

  function handleOffscreenRefererMessage(message, sender, sendResponse) {
    const action = message?.action;
    if (action !== OFFSCREEN_REFERER_INSTALL_ACTION && action !== OFFSCREEN_REFERER_REMOVE_ACTION) return undefined;
    const work = action === OFFSCREEN_REFERER_INSTALL_ACTION
      ? installOffscreenRefererRule(message, sender)
      : (offscreenRefererSenderAllowed(sender)
        ? removeOffscreenRefererRule(typeof message?.leaseKey === "string" ? message.leaseKey : "").then((removed) => ({ success: true, removed }))
        : Promise.resolve({ success: false, code: "sender-not-allowed", error: "Only extension pages may remove an offscreen Referer rule" }));
    work.then(
      (response) => { try { sendResponse(response); } catch {} },
      (error) => { try { sendResponse({ success: false, code: "error", error: String(error?.message || error) }); } catch {} },
    );
    return true;
  }

  try {
    const onMessage = root.chrome?.runtime?.onMessage;
    if (typeof onMessage?.addListener === "function") onMessage.addListener(handleOffscreenRefererMessage);
  } catch {}
  try {
    Promise.resolve(cleanupOrphanedOffscreenRefererRules()).catch(() => {});
  } catch {}

  root.SerpOffscreenRefererRules = Object.freeze({
    installOffscreenRefererRule,
    removeOffscreenRefererRule,
    cleanupOrphanedOffscreenRefererRules,
    handleOffscreenRefererMessage,
  });
  // SERP offscreen referer rules via background END

  root.SerpBackgroundBridge = Object.freeze({
    version: "1.0.0",
    isNoReceiverError,
    fireAndForget,
    sendMessageToTabSafely,
    getActiveTabId,
    resolveSenderOrActiveTabId,
    getBackgroundConfig,
    getContextMenuConfig,
    createConfiguredContextMenu,
    isConfiguredContextMenuClick,
    handleConfiguredContextMenuClick,
    showNotification,
    sanitizeFilename,
    downloadWithFilenameFallback,
    rememberDownloadType,
    rememberFormatDownloadTypes,
    realDownloadType,
    filenameWithRealType,
    monitorDownloadCompletion,
    waitForChromeDownloadOutcome,
    beginPendingChromeDownload,
    settlePendingChromeDownload,
    findPendingChromeDownload,
    installTemporaryRefererRule,
    refererGatedDownloadNeedsOffscreen,
    downloadMp4WithOffscreen,
    handleActionClick,
    ensureOffscreenDocument,
    parseM3U8Attributes,
    safeSendResponse,
    respondWithPromise,
    handleDownloadVideoMessage,
    handleGetVideoFormatsMessage,
    handleGetDownloadProgressMessage,
    isAdCreativeUrl,
    isAdCreativeFormat,
    filterAdCreativeFormatResult,
    filterAdCreativeVideoInfo,
    handleParseM3U8Message,
    handleFetchM3U8PlaylistMessage,
    handleForwardAck,
    handleLogMirror,
    handleDownloadBlobMessage,
    forwardHLSProgress,
    forwardHLSComplete,
    forwardHLSError,
    forwardMP4Progress,
    forwardMP4Complete,
    forwardMP4Error,
    notifyDownloadProgressToContent,
    notifyContentDownloadStarted,
  });
})(globalThis);
