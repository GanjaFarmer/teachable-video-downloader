// Shared offscreen downloader core for unified legacy direct-video apps.
//
// Site-specific behavior belongs in SiteConfig.OFFSCREEN:
// - download folder and default referer/origin
// - HLS conversion mode: "transmux" (one MP4 built by the stream engine) or "concat" (segments joined)
// - completion ownership: "offscreen" or "background"

const SiteConfigRef = globalThis.SiteConfig || {};
const manifest = (() => {
  try {
    return chrome.runtime.getManifest() || {};
  } catch {
    return {};
  }
})();

function uniq(values) {
  return Array.from(new Set(values.filter(Boolean).map((value) => String(value).trim()).filter(Boolean)));
}

function cleanSiteToken(value) {
  return String(value || "")
    .replace(/^Downloader\s+for\s+/i, "")
    .replace(/[^A-Za-z0-9]+/g, "");
}

function inferSiteName() {
  return SiteConfigRef.SITE_NAME || cleanSiteToken(manifest.name) || "Video";
}

function inferOriginFromHostPermissions() {
  const ignored = [
    "api.github.com",
    "auth.serp.co",
    "workers.dev",
    "serp.ly",
    "gstatic.com",
  ];
  const hosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  for (const pattern of hosts) {
    const value = String(pattern || "");
    if (!/^https?:\/\//i.test(value)) continue;
    let normalized = value.replace(/\*.*$/, "").replace(/\/+$/, "");
    normalized = normalized.replace(/^https:\/\/\*\./i, "https://");
    try {
      const url = new URL(normalized);
      if (ignored.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) continue;
      return url.origin;
    } catch {}
  }
  return "";
}

function safeLogger(siteName) {
  try {
    if (globalThis.Logger && typeof globalThis.Logger.createLogger === "function") {
      return globalThis.Logger.createLogger(`[${siteName} Offscreen]`);
    }
  } catch {}
  const prefix = `[${siteName} Offscreen]`;
  return {
    log: (...args) => console.log(prefix, ...args),
    warn: (...args) => console.warn(prefix, ...args),
    error: (...args) => console.error(prefix, ...args),
  };
}

function buildConfig() {
  const siteName = inferSiteName();
  const offscreenConfig = SiteConfigRef.OFFSCREEN || {};
  const inferredOrigin = inferOriginFromHostPermissions();
  const defaultOrigin = offscreenConfig.defaultOrigin || inferredOrigin;
  const defaultRefererUrl = offscreenConfig.defaultRefererUrl || (defaultOrigin ? `${defaultOrigin}/` : "");
  const readyToken = cleanSiteToken(siteName);

  return {
    siteName,
    downloadFolder: offscreenConfig.downloadFolder || siteName,
    defaultRefererUrl,
    defaultOrigin,
    readyTypes: uniq([
      ...(Array.isArray(offscreenConfig.readyTypes) ? offscreenConfig.readyTypes : []),
      offscreenConfig.readyType,
      readyToken ? `${readyToken}_OFFSCREEN_READY` : "",
      readyToken ? `${readyToken.toUpperCase()}_OFFSCREEN_READY` : "",
      "OFFSCREEN_READY",
    ]),
    fetch: {
      includeOriginHeader: Boolean(offscreenConfig.fetch?.includeOriginHeader),
      useTemporaryRefererRule: Boolean(offscreenConfig.fetch?.useTemporaryRefererRule),
      temporaryRefererRuleResourceTypes: Array.isArray(offscreenConfig.fetch?.temporaryRefererRuleResourceTypes)
        ? offscreenConfig.fetch.temporaryRefererRuleResourceTypes
        : ["xmlhttprequest", "media", "other", "main_frame", "sub_frame"],
      useRefererHeader: offscreenConfig.fetch?.useRefererHeader !== false,
      useReferrerOption: offscreenConfig.fetch?.useReferrerOption !== false,
      useUserAgentHeader: offscreenConfig.fetch?.useUserAgentHeader !== false,
      credentials: offscreenConfig.fetch?.credentials || undefined,
      mode: offscreenConfig.fetch?.mode || undefined,
      cache: offscreenConfig.fetch?.cache || undefined,
      referrerPolicy: offscreenConfig.fetch?.referrerPolicy || "no-referrer-when-downgrade",
    },
    hls: {
      mode: offscreenConfig.hls?.mode || "transmux",
      completion: offscreenConfig.hls?.completion || "offscreen",
      messageStyle: offscreenConfig.hls?.messageStyle || "standard",
      continueOnSegmentError: Boolean(offscreenConfig.hls?.continueOnSegmentError),
      maxSegmentRetries: Number.isFinite(Number(offscreenConfig.hls?.maxSegmentRetries))
        ? Number(offscreenConfig.hls.maxSegmentRetries)
        : 3,
      backoffBaseMs: Number.isFinite(Number(offscreenConfig.hls?.backoffBaseMs))
        ? Number(offscreenConfig.hls.backoffBaseMs)
        : 500,
      stallTimeoutMs: Number.isFinite(Number(offscreenConfig.hls?.stallTimeoutMs))
        ? Number(offscreenConfig.hls.stallTimeoutMs)
        : 30000,
      absoluteTimeoutMs: Number.isFinite(Number(offscreenConfig.hls?.absoluteTimeoutMs))
        ? Number(offscreenConfig.hls.absoluteTimeoutMs)
        : 60000,
      segmentConcurrency: Number.isFinite(Number(offscreenConfig.hls?.segmentConcurrency))
        ? Math.max(1, Math.floor(Number(offscreenConfig.hls.segmentConcurrency)))
        : 1,
      stripMpegTsPrefix: Boolean(offscreenConfig.hls?.stripMpegTsPrefix),
    },
    mp4: {
      completion: offscreenConfig.mp4?.completion || "offscreen",
      revokeDelayMs: Number.isFinite(Number(offscreenConfig.mp4?.revokeDelayMs))
        ? Number(offscreenConfig.mp4.revokeDelayMs)
        : 15000,
    },
  };
}

const config = buildConfig();
const logger = safeLogger(config.siteName);

const hlsCancelled = new Set();
const hlsActive = new Set();
const hlsAttemptControllers = new Map();
const hlsActiveConverters = new Map();
const mp4Active = new Map();
let temporaryRefererRuleSequence = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addHlsAttemptController(downloadId, controller) {
  let controllers = hlsAttemptControllers.get(downloadId);
  if (!controllers) {
    controllers = new Set();
    hlsAttemptControllers.set(downloadId, controllers);
  }
  controllers.add(controller);
}

function removeHlsAttemptController(downloadId, controller) {
  const controllers = hlsAttemptControllers.get(downloadId);
  if (!controllers) return;
  controllers.delete(controller);
  if (!controllers.size) hlsAttemptControllers.delete(downloadId);
}

function abortHlsAttemptControllers(downloadId) {
  const controllers = hlsAttemptControllers.get(downloadId);
  if (!controllers) return;
  for (const controller of controllers) {
    try {
      controller?.abort?.();
    } catch {}
  }
  hlsAttemptControllers.delete(downloadId);
}

// SERP real-type filename BEGIN
// The background names every download "<title>.mp4". A direct (non-HLS) download whose bytes are not
// an MP4 video (an image, an archive, audio, a WebM/Matroska/QuickTime video) is saved with its real
// extension: from the file's first bytes, else the background's type hint (PROCESS_MP4_DOWNLOAD
// typeHint), the response Content-Type, or the URL's file extension. MP4 bytes, MPEG-TS, HLS output
// and unknown types keep ".mp4"; names that do not end in ".mp4" are not changed.
const SERP_REAL_TYPE_BY_MIME = Object.freeze({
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
const SERP_REAL_TYPE_EXTENSIONS = Object.freeze({
  jpg: "jpg", jpeg: "jpg", jpe: "jpg", png: "png", gif: "gif", webp: "webp", avif: "avif", bmp: "bmp",
  heic: "heic", heif: "heif", tif: "tiff", tiff: "tiff", zip: "zip", rar: "rar", "7z": "7z", tar: "tar",
  gz: "gz", pdf: "pdf", mp3: "mp3", m4a: "m4a", aac: "aac", ogg: "ogg", oga: "ogg", opus: "opus",
  flac: "flac", wav: "wav", webm: "webm", mkv: "mkv", mov: "mov", avi: "avi", wmv: "wmv", flv: "flv",
  "3gp": "3gp", svg: "svg", mp4: "mp4", m4v: "mp4",
});
const SERP_REAL_TYPE_MIME_BY_EXT = Object.freeze({
  jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
  heic: "image/heic", heif: "image/heif", tiff: "image/tiff", svg: "image/svg+xml", zip: "application/zip",
  rar: "application/vnd.rar", "7z": "application/x-7z-compressed", tar: "application/x-tar", gz: "application/gzip",
  pdf: "application/pdf", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", opus: "audio/opus",
  flac: "audio/flac", wav: "audio/wav", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
  avi: "video/x-msvideo", wmv: "video/x-ms-wmv", flv: "video/x-flv", "3gp": "video/3gpp", mp4: "video/mp4",
});

function serpRealTypeFromMime(mime) {
  return SERP_REAL_TYPE_BY_MIME[String(mime || "").split(";")[0].trim().toLowerCase()] || "";
}

function serpRealTypeFromName(name) {
  const match = /\.([A-Za-z0-9]{1,5})$/.exec(String(name || "").trim());
  return match ? SERP_REAL_TYPE_EXTENSIONS[match[1].toLowerCase()] || "" : "";
}

function serpRealTypeFromUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    if (!/^https?:$/i.test(parsed.protocol)) return "";
    let leaf = parsed.pathname.split("/").pop() || "";
    try {
      leaf = decodeURIComponent(leaf);
    } catch {}
    return serpRealTypeFromName(leaf);
  } catch {
    return "";
  }
}

// Magic numbers of the first bytes. "mp4" means "keep the .mp4 name" (ISO BMFF video, MPEG-TS).
function serpRealTypeFromBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  const n = bytes.length;
  const at = (offset, text) => {
    if (offset + text.length > n) return false;
    for (let index = 0; index < text.length; index += 1) {
      if (bytes[offset + index] !== text.charCodeAt(index)) return false;
    }
    return true;
  };
  if (at(4, "ftyp") && n >= 12) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === "qt  ") return "mov";
    if (brand === "m4a " || brand === "m4b ") return "m4a";
    if (brand === "avif" || brand === "avis") return "avif";
    if (["heic", "heix", "heim", "heis", "mif1", "msf1"].includes(brand)) return "heic";
    return "mp4";
  }
  if (n > 188 && bytes[0] === 0x47 && bytes[188] === 0x47) return "mp4";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (at(0, "\x89PNG\r\n\x1a\n")) return "png";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  if (at(0, "RIFF") && at(8, "WAVE")) return "wav";
  if (at(0, "RIFF") && at(8, "AVI ")) return "avi";
  if (at(0, "\x1a\x45\xdf\xa3")) {
    const head = String.fromCharCode(...bytes.subarray(0, Math.min(n, 64)));
    return head.includes("webm") ? "webm" : "mkv";
  }
  if (at(0, "PK\x03\x04") || at(0, "PK\x05\x06")) return "zip";
  if (at(0, "Rar!\x1a\x07")) return "rar";
  if (at(0, "7z\xbc\xaf\x27\x1c")) return "7z";
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "gz";
  if (at(0, "%PDF-")) return "pdf";
  if (at(0, "OggS")) return "ogg";
  if (at(0, "fLaC")) return "flac";
  if (at(0, "ID3")) return "mp3";
  if (at(0, "FLV\x01")) return "flv";
  return "";
}

function serpRealTypeFileName(fileName, type) {
  const name = String(fileName || "");
  const ext = String(type || "").toLowerCase();
  if (!ext || ext === "mp4" || !/\.mp4$/i.test(name)) return name;
  const stem = name.slice(0, -4);
  if (serpRealTypeFromName(stem) === ext) return stem;
  return `${stem}.${ext}`;
}

// The real type of a finished offscreen download: bytes first (they are what was saved), then the
// background's hint, the Content-Type and the URL.
async function serpRealTypeForBlob(blob, { hint = "", mime = "", url = "" } = {}) {
  let head = new Uint8Array(0);
  try {
    if (blob && typeof blob.slice === "function") head = new Uint8Array(await blob.slice(0, 256).arrayBuffer());
  } catch {}
  return serpRealTypeFromBytes(head) || serpRealTypeFromName(hint ? `.${hint}` : "") || serpRealTypeFromMime(mime) || serpRealTypeFromUrl(url);
}

// Names this block produced; normalizeFileName keeps them instead of appending ".mp4".
const serpRealTypeNames = new Set();
const serpRealTypeRequests = new Map();

// processMP4Download and completeBlob are wrapped (not edited) so their text stays what the promoted
// patch sets expect. Only kind "mp4" completions of a PROCESS_MP4_DOWNLOAD request are renamed.
const serpProcessMP4DownloadBeforeRealType = processMP4Download;
processMP4Download = async function processMP4DownloadWithRealType(request) {
  const key = String(request?.downloadId || "");
  if (key) serpRealTypeRequests.set(key, { hint: String(request?.typeHint || ""), url: String(request?.videoUrl || request?.url || "") });
  try {
    return await serpProcessMP4DownloadBeforeRealType(request);
  } finally {
    if (key) serpRealTypeRequests.delete(key);
  }
};

const serpCompleteBlobBeforeRealType = completeBlob;
completeBlob = async function completeBlobWithRealType(options = {}) {
  const info = options?.kind === "mp4" ? serpRealTypeRequests.get(String(options?.downloadId || "")) : null;
  if (!info || !/\.mp4$/i.test(String(options?.fileName || ""))) return serpCompleteBlobBeforeRealType(options);
  const type = await serpRealTypeForBlob(options.blob, info);
  const fileName = serpRealTypeFileName(options.fileName, type);
  if (fileName === options.fileName) return serpCompleteBlobBeforeRealType(options);
  logger.log(`Saving ${options.fileName} as ${type} (${fileName})`);
  serpRealTypeNames.add(fileName);
  try {
    const blob = new Blob([options.blob], { type: SERP_REAL_TYPE_MIME_BY_EXT[type] || "application/octet-stream" });
    return await serpCompleteBlobBeforeRealType({ ...options, fileName, blob });
  } finally {
    serpRealTypeNames.delete(fileName);
  }
};
// SERP real-type filename END

function normalizeFileName(fileName, fallback = "video.mp4") {
  const raw = String(fileName || fallback).trim() || fallback;
  if (serpRealTypeNames.has(raw)) return raw;
  return /\.mp4$/i.test(raw) ? raw : `${raw}.mp4`;
}

// SERP MP4 no-media check BEGIN
// Outside the real-type block, whose text the file-naming patch set matches exactly.
// An MP4 download that is only a stream's setup piece (an fMP4 init segment: ftyp + moov and no
// media data, a few hundred bytes) is not a video. QA E1 saved one (826 bytes) as "complete" when a
// site's player had fetched it and it was listed as an MP4. Small files whose top-level boxes read
// cleanly and hold no mdat or moof fail instead; anything that does not parse as boxes is left alone.
const SERP_MP4_NO_MEDIA_CHECK_BYTES = 4 * 1024 * 1024;
function serpSavedFileHasNoMedia(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (!/^[a-z0-9 ]{4}$/i.test(type)) return false;
    if (size === 1) {
      if (offset + 16 > bytes.length) return false;
      size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12);
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < 8 || offset + size > bytes.length) return false;
    types.push(type);
    offset += size;
  }
  if (offset !== bytes.length || !types.length || types[0] !== "ftyp") return false;
  return !types.includes("mdat") && !types.includes("moof");
}

async function serpAssertSavedFileHasMedia(blob) {
  if (!blob || typeof blob.arrayBuffer !== "function" || !(blob.size <= SERP_MP4_NO_MEDIA_CHECK_BYTES)) return;
  let bytes = null;
  try {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } catch {
    return;
  }
  if (serpSavedFileHasNoMedia(bytes)) {
    throw new Error(`This file has no video in it (${bytes.length} bytes, only a stream's setup data). Pick another quality.`);
  }
}

const serpCompleteBlobBeforeMediaCheck = completeBlob;
completeBlob = async function completeBlobWithMediaCheck(options = {}) {
  if (options?.kind === "mp4") await serpAssertSavedFileHasMedia(options.blob);
  return serpCompleteBlobBeforeMediaCheck(options);
};
// SERP MP4 no-media check END

function scopedFileName(fileName) {
  const cleanName = normalizeFileName(fileName);
  const folder = String(config.downloadFolder || "").replace(/^\/+|\/+$/g, "");
  return folder ? `${folder}/${cleanName}` : cleanName;
}

function safeSendMessage(payload) {
  try {
    const maybePromise = chrome.runtime.sendMessage(payload);
    if (maybePromise && typeof maybePromise.catch === "function") {
      maybePromise.catch(() => {});
    }
    return maybePromise;
  } catch {
    return null;
  }
}

function hlsDataPayload(payload) {
  return {
    downloadId: payload.downloadId,
    filename: payload.fileName || payload.filename,
    fileName: payload.fileName || payload.filename,
    segmentIndex: payload.segmentIndex,
    totalSegments: payload.totalSegments,
    progress: payload.progress,
    status: payload.status,
    error: payload.error,
    blobUrl: payload.blobUrl,
    fileSize: payload.fileSize,
    chromeDownloadId: payload.chromeDownloadId,
    missingSegments: payload.missingSegments,
    missingSeconds: payload.missingSeconds,
    warning: payload.warning,
  };
}

function sendCanonicalDownloadProgress(payload) {
  safeSendMessage({
    action: "downloadProgress",
    data: {
      downloadId: payload.downloadId,
      filename: payload.fileName || payload.filename,
      fileName: payload.fileName || payload.filename,
      strategy: payload.strategy || (payload.kind === "hls" ? "offscreen-hls" : "offscreen-mp4"),
      status: payload.status,
      downloadedBytes: payload.downloadedBytes,
      totalBytes: payload.totalBytes,
      progress: payload.progress,
      segmentIndex: payload.segmentIndex,
      totalSegments: payload.totalSegments,
      error: payload.error,
      fileSize: payload.fileSize,
      chromeDownloadId: payload.chromeDownloadId,
      isHLS: payload.kind === "hls",
      warning: payload.warning,
    },
  });
}

function sendHlsProgress(payload) {
  sendCanonicalDownloadProgress({ ...payload, kind: "hls", strategy: "offscreen-hls" });
  if (config.hls.messageStyle === "actionData") {
    safeSendMessage({ action: "hlsProgress", data: hlsDataPayload(payload) });
    return;
  }
  safeSendMessage({
    type: "HLS_PROCESSING_PROGRESS",
    downloadId: payload.downloadId,
    fileName: payload.fileName,
    progress: payload.progress,
    status: payload.status,
    segmentIndex: payload.segmentIndex,
    totalSegments: payload.totalSegments,
  });
}

// Stream engine outcome fields copied into HLS_PROCESSING_COMPLETE when present.
const SERP_HLS_REPORT_FIELDS = ["engine", "converted", "joined", "fallback", "conversionError", "audioDropped", "missingSegments", "missingVideoSegments", "missingAudioSegments", "missingPlaces", "missingSeconds", "warning"];

function sendHlsComplete(payload) {
  // With awaitChromeConfirmation the background reports Complete only after Chrome saves the file.
  const awaiting = Boolean(payload.awaitChromeConfirmation);
  sendCanonicalDownloadProgress({
    ...payload,
    kind: "hls",
    strategy: "offscreen-hls",
    status: awaiting ? "Saving file..." : "Complete",
    progress: awaiting ? 99 : 100,
    downloadedBytes: payload.fileSize || 0,
    totalBytes: payload.fileSize || 0,
  });
  if (config.hls.messageStyle === "actionData") {
    safeSendMessage({ action: "hlsComplete", data: hlsDataPayload(payload) });
    return;
  }
  const message = {
    type: "HLS_PROCESSING_COMPLETE",
    downloadId: payload.downloadId,
    fileName: payload.fileName,
    fileSize: payload.fileSize,
  };
  if (payload.blobUrl) message.blobUrl = payload.blobUrl;
  if (payload.chromeDownloadId !== undefined && payload.chromeDownloadId !== null) {
    message.chromeDownloadId = payload.chromeDownloadId;
  }
  if (payload.awaitChromeConfirmation) {
    message.awaitChromeConfirmation = true;
    message.savedVia = payload.savedVia;
  }
  for (const field of SERP_HLS_REPORT_FIELDS) {
    if (payload[field] !== undefined) message[field] = payload[field];
  }
  safeSendMessage(message);
}

function sendHlsError(payload) {
  sendCanonicalDownloadProgress({
    ...payload,
    kind: "hls",
    strategy: "offscreen-hls",
    status: "Failed",
    progress: 0,
  });
  if (config.hls.messageStyle === "actionData") {
    safeSendMessage({ action: "hlsError", data: hlsDataPayload(payload) });
    return;
  }
  safeSendMessage({
    type: "HLS_PROCESSING_ERROR",
    downloadId: payload.downloadId,
    fileName: payload.fileName,
    error: payload.error,
  });
}

function sendMp4Progress(payload) {
  sendCanonicalDownloadProgress({ ...payload, kind: "mp4", strategy: "offscreen-mp4" });
  safeSendMessage({
    type: "MP4_DOWNLOAD_PROGRESS",
    downloadId: payload.downloadId,
    fileName: payload.fileName,
    downloadedBytes: payload.downloadedBytes,
    totalBytes: payload.totalBytes,
    progress: payload.progress,
    status: payload.status,
  });
}

function sendMp4Complete(payload) {
  const awaiting = Boolean(payload.awaitChromeConfirmation);
  sendCanonicalDownloadProgress({
    ...payload,
    kind: "mp4",
    strategy: "offscreen-mp4",
    status: awaiting ? "Saving file..." : "Complete",
    progress: awaiting ? 99 : 100,
    downloadedBytes: payload.fileSize || payload.totalBytes || 0,
    totalBytes: payload.fileSize || payload.totalBytes || 0,
  });
  safeSendMessage(payload);
}

function sendMp4Error(payload) {
  sendCanonicalDownloadProgress({
    ...payload,
    kind: "mp4",
    strategy: "offscreen-mp4",
    status: "Failed",
    progress: 0,
  });
  safeSendMessage(payload);
}

function sendReady() {
  for (const type of config.readyTypes) {
    safeSendMessage({ type, siteName: config.siteName });
  }
}

function getRequestReferer(request, segment) {
  return (
    segment?.refererUrl ||
    segment?.referer ||
    request?.refererUrl ||
    request?.mediaReferrer ||
    request?.referrer ||
    config.defaultRefererUrl ||
    ""
  );
}

function buildFetchOptions({ signal, referer, kind, rangeRequest }) {
  const headers = {};
  if (config.fetch.useRefererHeader && referer) headers.Referer = referer;
  if (config.fetch.useUserAgentHeader && typeof navigator !== "undefined" && navigator.userAgent) {
    headers["User-Agent"] = navigator.userAgent;
  }
  if (kind === "mp4") {
    headers.Accept = "video/webm,video/ogg,video/*;q=0.9,application/ogg;q=0.7,audio/*;q=0.6,*/*;q=0.5";
    if (rangeRequest) headers.Range = "bytes=0-";
  }
  if (config.fetch.includeOriginHeader) {
    let origin = config.defaultOrigin;
    try {
      if (referer) origin = new URL(referer).origin;
    } catch {}
    if (origin) headers.Origin = origin;
  }

  const options = {
    method: "GET",
    signal,
    headers: Object.keys(headers).length ? headers : undefined,
    referrerPolicy: config.fetch.referrerPolicy,
  };

  if (config.fetch.useReferrerOption && referer) options.referrer = referer;
  if (config.fetch.credentials) options.credentials = config.fetch.credentials;
  if (config.fetch.mode) options.mode = config.fetch.mode;
  if (config.fetch.cache) options.cache = config.fetch.cache;
  return options;
}

function dnrUrlCondition(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const isIpHost = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    const escapedHost = host.replace(/\./g, "\\.");
    return isIpHost
      ? { regexFilter: `^https?://${escapedHost}(?::[0-9]+)?/` }
      : { urlFilter: `||${host}/` };
  } catch {
    return null;
  }
}

// SERP offscreen referer via background BEGIN
// An offscreen document can only use chrome.runtime: chrome.declarativeNetRequest is undefined here
// and fetch() drops a Referer header. With OFFSCREEN.fetch.useTemporaryRefererRule the offscreen asks
// the background (background-bridge.js, "SERP offscreen referer rules via background") to install a
// session rule that sets Referer (and Origin when OFFSCREEN.fetch.includeOriginHeader is set, which
// fetch() cannot send either) for the fetched host. One lease per host + headers is shared by
// concurrent and back-to-back fetches, renewed while in use, and removed shortly after the last
// fetch settles (complete, error or abort). The background also expires the rule on its own. If the
// background refuses (no declarativeNetRequest permission, no DNR support), fetches run as before.
const SERP_REFERER_LEASE_IDLE_MS = 3000;
const SERP_REFERER_LEASE_RENEW_MS = 30000;
const SERP_REFERER_MESSAGE_TIMEOUT_MS = 5000;
const serpRefererLeases = new Map();
let serpRefererLeaseSequence = 0;
let serpRefererBackgroundDisabled = "";

function serpRefererLeaseHost(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.hostname.toLowerCase();
  } catch {
    return "";
  }
}

function serpRefererLeaseOrigin(referer) {
  if (!config.fetch.includeOriginHeader) return "";
  let origin = config.defaultOrigin || "";
  try {
    if (referer) origin = new URL(referer).origin;
  } catch {}
  return /^https?:\/\/[^/]+$/i.test(origin) ? origin : "";
}

function serpSendRefererRuleMessage(message) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (response) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(response && typeof response === "object" ? response : { success: false, error: "no response" });
    };
    timer = setTimeout(() => done({ success: false, error: "background did not answer" }), SERP_REFERER_MESSAGE_TIMEOUT_MS);
    try {
      const pending = chrome.runtime.sendMessage(message, (response) => {
        const lastError = chrome.runtime.lastError;
        done(lastError ? { success: false, error: String(lastError.message || lastError) } : response);
      });
      if (pending && typeof pending.then === "function") {
        pending.then(done, (error) => done({ success: false, error: String(error?.message || error) }));
      }
    } catch (error) {
      done({ success: false, error: String(error?.message || error) });
    }
  });
}

async function serpInstallRefererLease(lease) {
  lease.attemptedAt = Date.now();
  const message = {
    action: "serpInstallOffscreenRefererRule",
    leaseKey: lease.leaseKey,
    referer: lease.referer,
    hosts: [lease.host],
  };
  if (lease.origin) message.origin = lease.origin;
  const response = await serpSendRefererRuleMessage(message);
  if (response?.success === true) {
    lease.installed = true;
    logger.log("background referer rule installed", { host: lease.host, ruleId: response.ruleId, scope: response.scope, origin: Boolean(lease.origin) });
    return;
  }
  if (response?.code === "permission-missing" || response?.code === "unsupported") {
    serpRefererBackgroundDisabled = String(response.code);
  }
  logger.warn("background referer rule not installed", { host: lease.host, error: String(response?.error || "unknown") });
}

async function serpAcquireRefererLease(url, referer) {
  if (serpRefererBackgroundDisabled) return null;
  const host = serpRefererLeaseHost(url);
  if (!host || typeof chrome?.runtime?.sendMessage !== "function") return null;
  const origin = serpRefererLeaseOrigin(referer);
  const key = host + "\n" + referer + "\n" + origin;
  let lease = serpRefererLeases.get(key);
  if (!lease) {
    serpRefererLeaseSequence = (serpRefererLeaseSequence + 1) % 1000000000;
    lease = {
      key,
      leaseKey: "offscreen-" + Date.now().toString(36) + "-" + serpRefererLeaseSequence,
      host,
      referer,
      origin,
      refs: 0,
      installed: false,
      attemptedAt: 0,
      pending: null,
      releaseTimer: null,
    };
    serpRefererLeases.set(key, lease);
  }
  lease.refs += 1;
  if (lease.releaseTimer) {
    clearTimeout(lease.releaseTimer);
    lease.releaseTimer = null;
  }
  if (!lease.pending && (!lease.attemptedAt || Date.now() - lease.attemptedAt >= SERP_REFERER_LEASE_RENEW_MS)) {
    lease.pending = serpInstallRefererLease(lease).finally(() => {
      lease.pending = null;
    });
  }
  if (lease.pending) await lease.pending;
  return lease;
}

function serpReleaseRefererLease(lease) {
  if (!lease) return;
  lease.refs = Math.max(0, lease.refs - 1);
  if (lease.refs > 0 || lease.releaseTimer) return;
  lease.releaseTimer = setTimeout(() => {
    lease.releaseTimer = null;
    if (lease.refs > 0) return;
    if (serpRefererLeases.get(lease.key) === lease) serpRefererLeases.delete(lease.key);
    Promise.resolve(lease.pending).then(() => {
      if (!lease.installed) return;
      lease.installed = false;
      return serpSendRefererRuleMessage({ action: "serpRemoveOffscreenRefererRule", leaseKey: lease.leaseKey });
    }).catch(() => {});
  }, SERP_REFERER_LEASE_IDLE_MS);
}

async function serpWithBackgroundRefererRule(url, referer, fn) {
  let lease = null;
  try {
    lease = await serpAcquireRefererLease(url, referer);
  } catch (error) {
    logger.warn("background referer rule request failed", { url, error: String(error?.message || error) });
  }
  try {
    return await fn();
  } finally {
    serpReleaseRefererLease(lease);
  }
}
// SERP offscreen referer via background END

async function withTemporaryRefererRule(url, referer, fn) {
  if (!config.fetch.useTemporaryRefererRule || !url || !referer) {
    return fn();
  }
  if (!chrome?.declarativeNetRequest?.updateSessionRules) {
    return serpWithBackgroundRefererRule(url, referer, fn);
  }
  const condition = dnrUrlCondition(url);
  if (!condition) return fn();

  temporaryRefererRuleSequence = (temporaryRefererRuleSequence + 1) % 700000;
  const ruleId = 200000 + ((Date.now() + temporaryRefererRuleSequence) % 700000);
  let installed = false;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [{
        id: ruleId,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "referer", operation: "set", value: referer }],
        },
        condition: {
          ...condition,
          resourceTypes: config.fetch.temporaryRefererRuleResourceTypes,
        },
      }],
    });
    installed = true;
  } catch (error) {
    logger.warn("temporary referer DNR install failed", { url, referer, error: String(error?.message || error) });
  }

  try {
    return await fn();
  } finally {
    if (installed) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
      } catch {}
    }
  }
}

async function fetchBlobWithRetry({
  url,
  referer,
  downloadId,
  segmentIndex = 0,
  totalSegments = 0,
  fileName = "",
  progressCap = 94,
  kind = "hls",
  signal = null,
}) {
  // signal: the caller's stop signal (the stream engine's read-ahead). Once it aborts, the running
  // attempt is aborted, nothing retries and no progress is sent.
  const stopped = () => Boolean(signal?.aborted) || (kind === "hls" && hlsCancelled.has(downloadId));
  let attempt = 0;
  while (true) {
    if (stopped()) throw new Error("Download cancelled by user");
    attempt += 1;
    const attemptController = new AbortController();
    if (kind === "hls") addHlsAttemptController(downloadId, attemptController);
    const onStop = () => {
      try {
        attemptController.abort();
      } catch {}
    };
    signal?.addEventListener?.("abort", onStop, { once: true });

    const absoluteTimer =
      typeof config.hls.absoluteTimeoutMs === "number" && config.hls.absoluteTimeoutMs > 0
        ? setTimeout(() => attemptController.abort(), config.hls.absoluteTimeoutMs)
        : null;
    let stallTimer = null;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (typeof config.hls.stallTimeoutMs === "number" && config.hls.stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          try {
            attemptController.abort();
          } catch {}
        }, config.hls.stallTimeoutMs);
      }
    };

    try {
      const response = await withTemporaryRefererRule(
        url,
        referer,
        () => fetch(url, buildFetchOptions({ signal: attemptController.signal, referer, kind })),
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      const contentLength = parseInt(response.headers?.get?.("Content-Length") || "0", 10) || 0;
      const reader = response.body?.getReader?.();
      if (!reader) return await response.blob();

      const chunks = [];
      let receivedBytes = 0;
      let lastProgressAt = 0;
      resetStallTimer();
      while (true) {
        if (stopped()) {
          try {
            attemptController.abort();
          } catch {}
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          receivedBytes += Number(value.byteLength || value.length || 0);
          if (kind === "hls" && totalSegments > 0 && !stopped()) {
            const now = Date.now();
            if (!lastProgressAt || now - lastProgressAt >= 1000) {
              const segmentFraction = contentLength > 0 ? Math.min(1, receivedBytes / contentLength) : 0;
              const progress = Math.max(
                5,
                Math.min(progressCap, Math.round(((segmentIndex + segmentFraction) / totalSegments) * progressCap)),
              );
              sendHlsProgress({
                downloadId,
                fileName,
                progress,
                status: `Downloading segment ${segmentIndex + 1}/${totalSegments}`,
                segmentIndex: Math.min(totalSegments, segmentIndex + 1),
                totalSegments,
              });
              lastProgressAt = now;
            }
          }
        }
        resetStallTimer();
      }
      return new Blob(chunks, { type: kind === "mp4" ? "video/mp4" : "video/mp2t" });
    } catch (error) {
      if (stopped()) throw new Error("Download cancelled by user");
      const maxAttempts = config.hls.maxSegmentRetries + 1;
      if (kind !== "hls" || attempt >= maxAttempts) {
        logger.error(`Fetch failed after ${attempt} attempt(s):`, error);
        throw error;
      }
      const backoff = config.hls.backoffBaseMs * Math.pow(2, attempt - 1);
      const jitter = Math.floor(Math.random() * config.hls.backoffBaseMs);
      const delay = backoff + jitter;
      logger.warn(`Retry ${attempt}/${maxAttempts - 1} for segment ${segmentIndex + 1} in ${delay}ms.`);
      if (signal) {
        // The wait before a retry ends early when the caller stops.
        await new Promise((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener?.("abort", onAbort);
            resolve();
          }, delay);
          signal.addEventListener?.("abort", onAbort, { once: true });
        });
      } else {
        await sleep(delay);
      }
    } finally {
      signal?.removeEventListener?.("abort", onStop);
      if (stallTimer) clearTimeout(stallTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
      if (kind === "hls") removeHlsAttemptController(downloadId, attemptController);
    }
  }
}

function stripToMpegTsSync(buffer) {
  const bytes = new Uint8Array(buffer);
  for (let offset = 0; offset + 376 < bytes.length; offset += 1) {
    if (bytes[offset] === 0x47 && bytes[offset + 188] === 0x47 && bytes[offset + 376] === 0x47) {
      return offset > 0 ? bytes.slice(offset).buffer : buffer;
    }
  }
  return buffer;
}

function chromeDownload(options) {
  return new Promise((resolve, reject) => {
    try {
      if (!chrome?.downloads || typeof chrome.downloads.download !== "function") {
        reject(new Error("chrome.downloads.download is unavailable"));
        return;
      }
      const maybePromise = chrome.downloads.download(options, (downloadId) => {
        const lastError = chrome.runtime?.lastError;
        if (lastError) reject(new Error(lastError.message));
        else resolve(downloadId);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

function anchorDownload(blobUrl, fileName) {
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

const pendingBlobRevocations = new Map();

function scheduleBlobRevoke(blobUrl, delayMs) {
  const timer = setTimeout(() => revokePendingBlob(blobUrl), delayMs);
  if (timer && typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  pendingBlobRevocations.set(blobUrl, timer);
}

function revokePendingBlob(blobUrl) {
  if (!pendingBlobRevocations.has(blobUrl)) return false;
  clearTimeout(pendingBlobRevocations.get(blobUrl));
  pendingBlobRevocations.delete(blobUrl);
  try {
    URL.revokeObjectURL(blobUrl);
  } catch {}
  return true;
}

// Safety net only: the background asks for OFFSCREEN_REVOKE_BLOB_URL once Chrome has finished
// (or failed) saving, so a slow save never loses its blob after a fixed 15 s.
const CONFIRMED_BLOB_REVOKE_SAFETY_MS = 10 * 60 * 1000;

async function completeBlob({ kind, downloadId, fileName, blob, completion, report }) {
  const finalFileName = normalizeFileName(fileName);
  const blobUrl = URL.createObjectURL(blob);
  const type = kind === "hls" ? "HLS_PROCESSING_COMPLETE" : "MP4_DOWNLOAD_COMPLETE";
  const isBackgroundOwned = completion === "background";
  // The legacy actionData HLS style has no background confirmation handler; keep its old contract.
  const awaitChromeConfirmation = !isBackgroundOwned && !(kind === "hls" && config.hls.messageStyle === "actionData");
  let chromeDownloadId = null;

  if (!isBackgroundOwned) {
    try {
      chromeDownloadId = await chromeDownload({
        url: blobUrl,
        filename: scopedFileName(finalFileName),
        saveAs: false,
      });
      logger.log(`Chrome download started for ${finalFileName}`, chromeDownloadId);
    } catch (downloadError) {
      // An offscreen document only gets chrome.runtime, so in Chrome this is the normal save path
      // (QA E1: every save). Only a real chrome.downloads failure is worth a warning.
      if (!(chrome?.downloads && typeof chrome.downloads.download === "function")) logger.log(`Saving ${finalFileName} with a download link (no chrome.downloads in an offscreen document)`);
      else logger.warn("chrome.downloads.download failed, falling back to anchor", downloadError);
      try {
        anchorDownload(blobUrl, finalFileName);
      } catch (anchorError) {
        logger.error("Anchor download fallback failed", anchorError);
        throw anchorError;
      }
    }
  }

  const payload = {
    type,
    downloadId,
    fileName: finalFileName,
    fileSize: blob.size,
  };
  if (chromeDownloadId !== null) payload.chromeDownloadId = chromeDownloadId;
  if (isBackgroundOwned || awaitChromeConfirmation) payload.blobUrl = blobUrl;
  if (awaitChromeConfirmation) {
    payload.awaitChromeConfirmation = true;
    payload.savedVia = chromeDownloadId !== null ? "chrome" : "anchor";
  }
  // HLS stream engine outcome (missing segments, fallback format) travels with the completion.
  if (kind === "hls" && report && typeof report === "object") Object.assign(payload, report);
  if (kind === "hls") {
    sendHlsComplete(payload);
  } else {
    sendMp4Complete(payload);
  }

  const revokeDelayMs = isBackgroundOwned
    ? 120000
    : awaitChromeConfirmation
      ? Math.max(config.mp4.revokeDelayMs, CONFIRMED_BLOB_REVOKE_SAFETY_MS)
      : config.mp4.revokeDelayMs;
  scheduleBlobRevoke(blobUrl, revokeDelayMs);
}

// Note (2026-11-01, sample-aes-2026-11-01): "DRM" in the block below means licence DRM. METHOD=SAMPLE-AES
// with an identity key (KEYFORMAT "identity" or none, http(s)/data key URI) on MPEG-TS is ordinary
// encryption, not DRM: the SAMPLE-AES decrypt block near the end of this file turns those segments into
// clear MPEG-TS before this block sees them. Still refused here as DRM: SAMPLE-AES with any other KEYFORMAT
// or an skd:// key (FairPlay, Widevine, PlayReady), SAMPLE-AES-CTR and ISO-23001-7. The block's own text
// is left as is because promoted patch sets match it byte for byte.
// SERP HLS AES-128 + demuxed audio BEGIN
// Standard HLS clear-key encryption (#EXT-X-KEY METHOD=AES-128, KEYFORMAT "identity") and master
// playlists whose video variants take their audio from a separate #EXT-X-MEDIA TYPE=AUDIO rendition.
// The background adds the hls* request fields only when the media playlist carries #EXT-X-KEY or the
// master carries a TYPE=AUDIO rendition (serpHlsAdvancedRequested). The stream engine block below
// (serpStreamPlan) uses these helpers to build the streams it downloads.
// DRM is never handled: METHOD=SAMPLE-AES, SAMPLE-AES-CTR, ISO-23001-7, any KEYFORMAT other than
// "identity" (FairPlay, Widevine, PlayReady) and key URIs that are not http(s)/data (skd://) are
// refused with an error that starts with SERP_HLS_DRM_ERROR.
// See docs/reference/hls-capabilities.md.
const SERP_HLS_DRM_ERROR = "DRM-protected HLS stream is not supported";

function serpHlsLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function serpHlsParseAttributes(source) {
  const attrs = {};
  const text = String(source || "");
  const pattern = /\s*([A-Za-z0-9-]+)\s*=\s*("[^"]*"|[^,]*)\s*(?:,|$)/g;
  let match;
  while ((match = pattern.exec(text)) && match[0]) {
    let value = match[2];
    if (value.length >= 2 && value.charAt(0) === "\"" && value.charAt(value.length - 1) === "\"") {
      value = value.slice(1, -1);
    }
    attrs[match[1].toUpperCase()] = value.trim();
    if (pattern.lastIndex >= text.length) break;
  }
  return attrs;
}

function serpHlsResolveUrl(uri, baseUrl) {
  try {
    return new URL(String(uri || ""), baseUrl || undefined).href;
  } catch {
    return String(uri || "");
  }
}

// Same join the background uses (extractM3U8Formats), so a variant can be matched to the media
// playlist URL the background picked even when the two joins differ.
function serpHlsNaiveJoin(uri, baseUrl) {
  const value = String(uri || "");
  if (/^https?:\/\//i.test(value)) return value;
  const baseParts = String(baseUrl || "").split("/");
  baseParts.pop();
  return baseParts.join("/") + "/" + value;
}

function serpHlsParseHexIv(value) {
  const match = /^0x([0-9a-f]{1,32})$/i.exec(String(value || "").trim());
  if (!match) throw new Error("Invalid EXT-X-KEY IV: " + String(value));
  const hex = match[1].padStart(32, "0");
  const iv = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) iv[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return iv;
}

// RFC 8216 5.2: without an IV attribute the IV is the media sequence number as a 128-bit
// big-endian integer.
function serpHlsSequenceIv(sequence) {
  const iv = new Uint8Array(16);
  let value = BigInt(Math.max(0, Math.floor(Number(sequence) || 0)));
  for (let index = 15; index >= 0 && value > 0n; index -= 1) {
    iv[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return iv;
}

// One #EXT-X-KEY / #EXT-X-SESSION-KEY tag. Returns null for METHOD=NONE, a clear-key description for
// AES-128 + identity, and throws for anything else (never circumvents DRM).
function serpHlsKeyFromAttributes(attrs, baseUrl) {
  const method = String(attrs?.METHOD || "").trim().toUpperCase();
  if (method === "NONE") return null;
  if (method !== "AES-128") throw new Error(SERP_HLS_DRM_ERROR + " (EXT-X-KEY METHOD=" + (method || "missing") + ")");
  const keyFormat = String(attrs?.KEYFORMAT || "identity").trim();
  if (keyFormat.toLowerCase() !== "identity") throw new Error(SERP_HLS_DRM_ERROR + " (EXT-X-KEY KEYFORMAT=" + keyFormat + ")");
  if (!attrs?.URI) throw new Error("HLS AES-128 EXT-X-KEY has no URI");
  const url = serpHlsResolveUrl(attrs.URI, baseUrl);
  if (!/^(?:https?|data):/i.test(url)) throw new Error(SERP_HLS_DRM_ERROR + " (key URI scheme " + url.split(":")[0] + ")");
  return {
    method: "AES-128",
    url,
    iv: attrs.IV ? serpHlsParseHexIv(attrs.IV) : null,
    keyFormat: "identity",
  };
}

function serpHlsParseMediaPlaylist(text, baseUrl) {
  const lines = serpHlsLines(text);
  let mediaSequence = 0;
  let discontinuity = 0;
  let key = null;
  let duration = null;
  let hasKey = false;
  let hasMap = false;
  let hasByteRange = false;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      key = serpHlsKeyFromAttributes(serpHlsParseAttributes(line.slice("#EXT-X-KEY:".length)), baseUrl);
      if (key) hasKey = true;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      hasMap = true;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      hasByteRange = true;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const value = parseFloat(line.slice("#EXTINF:".length));
      duration = Number.isFinite(value) ? value : null;
      continue;
    }
    if (line === "#EXT-X-DISCONTINUITY") {
      discontinuity += 1;
      continue;
    }
    if (line.startsWith("#")) continue;
    segments.push({
      url: serpHlsResolveUrl(line, baseUrl),
      duration,
      sequence: mediaSequence + segments.length,
      discontinuity,
      key,
    });
    duration = null;
  }
  return {
    mediaSequence,
    segments,
    hasKey,
    hasMap,
    hasByteRange,
    isMaster: lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:")),
  };
}

function serpHlsParseMasterPlaylist(text, baseUrl) {
  const variants = [];
  const audioGroups = {};
  let pending = null;
  for (const line of serpHlsLines(text)) {
    if (line.startsWith("#EXT-X-SESSION-KEY:")) {
      serpHlsKeyFromAttributes(serpHlsParseAttributes(line.slice("#EXT-X-SESSION-KEY:".length)), baseUrl);
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = serpHlsParseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (String(attrs.TYPE || "").toUpperCase() !== "AUDIO") continue;
      const groupId = String(attrs["GROUP-ID"] || "");
      if (!audioGroups[groupId]) audioGroups[groupId] = [];
      audioGroups[groupId].push({
        groupId,
        name: attrs.NAME || "",
        language: attrs.LANGUAGE || "",
        isDefault: String(attrs.DEFAULT || "").toUpperCase() === "YES",
        autoselect: String(attrs.AUTOSELECT || "").toUpperCase() === "YES",
        url: attrs.URI ? serpHlsResolveUrl(attrs.URI, baseUrl) : "",
        naiveUrl: attrs.URI ? serpHlsNaiveJoin(attrs.URI, baseUrl) : "",
      });
      continue;
    }
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = serpHlsParseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const height = parseInt(String(attrs.RESOLUTION || "").split("x")[1], 10) || 0;
      pending = {
        bandwidth: parseInt(attrs.BANDWIDTH, 10) || 0,
        height,
        codecs: attrs.CODECS || "",
        audioGroup: attrs.AUDIO || "",
      };
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pending) {
      variants.push({ ...pending, url: serpHlsResolveUrl(line, baseUrl), naiveUrl: serpHlsNaiveJoin(line, baseUrl) });
      pending = null;
    }
  }
  return { variants, audioGroups };
}

// The audio rendition for the video variant the background chose (matched by its media playlist
// URL; otherwise the best variant that names an audio group). DEFAULT=YES first, then AUTOSELECT,
// then the first rendition with a URI. A group without URIs means the audio is muxed into the video.
function serpHlsPickAudioRendition(master, mediaPlaylistUrl) {
  const variants = Array.isArray(master?.variants) ? master.variants : [];
  const wanted = String(mediaPlaylistUrl || "");
  let variant = wanted ? variants.find((item) => item.url === wanted || item.naiveUrl === wanted) : null;
  if (!variant) {
    variant = variants
      .filter((item) => item.audioGroup)
      .sort((left, right) => (right.height - left.height) || (right.bandwidth - left.bandwidth))[0] || null;
  }
  if (!variant || !variant.audioGroup) return null;
  const group = (master.audioGroups && master.audioGroups[variant.audioGroup]) || [];
  const withUri = group.filter((item) => item.url);
  if (!withUri.length) return null;
  return withUri.find((item) => item.isDefault) || withUri.find((item) => item.autoselect) || withUri[0];
}

function serpHlsAdvancedRequested(request) {
  const media = typeof request?.hlsMediaPlaylistText === "string" ? request.hlsMediaPlaylistText : "";
  const master = typeof request?.hlsMasterText === "string" ? request.hlsMasterText : "";
  return /^\s*#EXT-X-KEY:/m.test(media) || /^\s*#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO/im.test(master);
}

function serpHlsCryptoSubtle() {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error("WebCrypto is unavailable; cannot decrypt AES-128 HLS");
  return subtle;
}

function serpHlsDecodeDataUri(url) {
  const match = /^data:([^,]*),(.*)$/is.exec(String(url || ""));
  if (!match) throw new Error("Invalid data: key URI");
  if (/;base64$/i.test(match[1])) {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  return new TextEncoder().encode(decodeURIComponent(match[2]));
}

async function serpHlsImportAesKey(keyBytes) {
  const bytes = keyBytes instanceof Uint8Array ? keyBytes : new Uint8Array(keyBytes);
  if (bytes.byteLength !== 16) throw new Error("HLS AES-128 key must be 16 bytes (got " + bytes.byteLength + ")");
  return serpHlsCryptoSubtle().importKey("raw", bytes, { name: "AES-CBC" }, false, ["decrypt"]);
}

// AES-128-CBC with PKCS#7 padding (removed by WebCrypto). Returns an ArrayBuffer.
async function serpHlsAes128Decrypt(data, cryptoKey, iv) {
  return serpHlsCryptoSubtle().decrypt({ name: "AES-CBC", iv }, cryptoKey, data);
}

async function serpHlsFetchText(url, referer, downloadId, fileName) {
  const blob = await fetchBlobWithRetry({ url, referer, downloadId, segmentIndex: 0, totalSegments: 0, fileName, kind: "hls" });
  return blob.text();
}

function serpHlsAssertSupported(playlist, label) {
  if (playlist.isMaster) throw new Error("HLS " + label + " playlist is a master playlist, expected a media playlist");
  if (playlist.hasMap) throw new Error("HLS " + label + " playlist uses fMP4 (EXT-X-MAP), which the extension downloader does not support");
  if (playlist.hasByteRange) throw new Error("HLS " + label + " playlist uses EXT-X-BYTERANGE, which the extension downloader does not support");
  if (!playlist.segments.length) throw new Error("HLS " + label + " playlist has no segments");
}

// SERP HLS AES-128 + demuxed audio END

// Note (2026-11-01, sample-aes-2026-11-01): the block below lists SAMPLE-AES under "DRM". Identity-key
// SAMPLE-AES is ordinary encryption, not DRM; on MPEG-TS it is decrypted by the SAMPLE-AES decrypt block.
// On fMP4 (cbcs) it is still refused, as unsupported rather than as DRM. Licence DRM (non-identity
// KEYFORMAT, skd://, SAMPLE-AES-CTR, CENC) stays refused. The block's own text is left as is because
// promoted patch sets match it byte for byte.
// SERP HLS fMP4 BEGIN
// fMP4 HLS (#EXT-X-MAP init segment + .m4s/.mp4 media fragments): playlist parsing and the ISO BMFF
// check used by the stream engine block below. Converting is the stream engine's job.

function serpHlsFmp4Requested(request) {
  const media = typeof request?.hlsFmp4MediaPlaylistText === "string" ? request.hlsFmp4MediaPlaylistText : "";
  if (/^\s*#EXT-X-MAP:/m.test(media)) return true;
  return Array.isArray(request?.segments) && request.segments.some((segment) => Boolean(segment && segment.init));
}

// True when the buffer starts with a top-level ISO BMFF box (ftyp/styp/moov/moof/sidx/...).
function serpHlsFmp4IsIsoBmff(buffer) {
  const bytes = new Uint8Array(buffer || new ArrayBuffer(0));
  if (bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return ["ftyp", "styp", "moov", "moof", "sidx", "mdat", "free", "emsg", "prft", "uuid"].indexOf(type) !== -1;
}

// Media playlist with its EXT-X-MAP (init) segment. Keys apply to the map tag that follows them.
function serpHlsFmp4ParseMediaPlaylist(text, baseUrl) {
  const playlist = serpHlsParseMediaPlaylist(text, baseUrl);
  const maps = [];
  let key = null;
  for (const line of serpHlsLines(text)) {
    if (line.startsWith("#EXT-X-KEY:")) {
      key = serpHlsKeyFromAttributes(serpHlsParseAttributes(line.slice("#EXT-X-KEY:".length)), baseUrl);
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = serpHlsParseAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.BYTERANGE) playlist.hasByteRange = true;
      const url = attrs.URI ? serpHlsResolveUrl(attrs.URI, baseUrl) : "";
      if (url && !maps.some((map) => map.url === url)) maps.push({ url, key, init: true, sequence: playlist.mediaSequence });
    }
  }
  playlist.maps = maps;
  playlist.init = maps[0] || null;
  return playlist;
}

function serpHlsFmp4AssertSupported(playlist, label) {
  if (playlist.isMaster) throw new Error("HLS " + label + " playlist is a master playlist, expected a media playlist");
  if (playlist.hasByteRange) throw new Error("HLS " + label + " playlist uses EXT-X-BYTERANGE, which the extension downloader does not support");
  if (!playlist.init) throw new Error("HLS " + label + " playlist has no EXT-X-MAP init segment");
  if (playlist.maps.length > 1) throw new Error("HLS " + label + " playlist switches EXT-X-MAP init segments, which the extension downloader does not support");
  if (!playlist.segments.length) throw new Error("HLS " + label + " playlist has no segments");
}

// SERP HLS fMP4 END

async function processMP4Download(request) {
  const downloadId = String(request?.downloadId || `mp4-${Date.now()}`);
  const fileName = normalizeFileName(request?.fileName);
  const videoUrl = request?.videoUrl || request?.url;
  const referer = getRequestReferer(request, null);

  if (!videoUrl) {
    sendMp4Error({
      type: "MP4_DOWNLOAD_ERROR",
      downloadId,
      fileName,
      error: "Invalid request",
    });
    return;
  }

  const controller = new AbortController();
  mp4Active.set(downloadId, { controller });
  let serpMp4Sink = null;
  try {
    const response = await withTemporaryRefererRule(
      videoUrl,
      referer,
      () => fetch(videoUrl, buildFetchOptions({
        signal: controller.signal,
        referer,
        kind: "mp4",
        rangeRequest: Boolean(request?.rangeRequest || request?.requiresRangeRequest),
      })),
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    const totalBytes = Math.max(parseInt(response.headers.get("Content-Length") || "0", 10) || 0, serpMp4FullSize(response));
    const reader = response.body?.getReader?.();
    if (!reader) throw new Error("Failed to get response reader");
    serpMp4Sink = await serpMp4DiskOpen(downloadId);

    let downloadedBytes = 0;
    const chunks = [];
    // Fold every 32 MiB of chunks into a Blob: Chrome keeps blob data in the browser process (paging large
    // blobs to disk), so the offscreen JS heap stays bounded even for a multi-GB MP4.
    const SERP_MP4_BLOB_FOLD_BYTES = 33554432;
    const blobParts = [];
    let chunkBytes = 0;
    sendMp4Progress({
      downloadId,
      fileName,
      downloadedBytes,
      totalBytes,
      progress: 0,
      status: "Starting",
    });
    const serpMp4Parallel = await serpMp4ParallelRanges({
      response,
      reader,
      fetchRange: (options) => withTemporaryRefererRule(videoUrl, referer, () => fetch(videoUrl, options)),
      referer,
      signal: controller.signal,
      sink: serpMp4Sink,
      onProgress: (bytes, total) => sendMp4Progress({
        downloadId,
        fileName,
        downloadedBytes: bytes,
        totalBytes: total,
        progress: Math.min(100, Math.round((bytes / total) * 100)),
        status: "Downloading",
      }),
    });

    while (!serpMp4Parallel.handled) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && serpMp4Sink) {
        await serpMp4DiskWrite(serpMp4Sink, value);
        downloadedBytes += value.byteLength || value.length || 0;
      } else if (value) {
        chunks.push(value);
        downloadedBytes += value.byteLength || value.length || 0;
        chunkBytes += value.byteLength || value.length || 0;
        if (chunkBytes >= SERP_MP4_BLOB_FOLD_BYTES) {
          blobParts.push(new Blob(chunks.splice(0, chunks.length)));
          chunkBytes = 0;
        }
      }
      const progress = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
      sendMp4Progress({
        downloadId,
        fileName,
        downloadedBytes,
        totalBytes,
        progress,
        status: "Downloading",
      });
    }

    const serpMp4Tail = await serpMp4ContinueRanges({
      response,
      fetchRange: (options) => withTemporaryRefererRule(videoUrl, referer, () => fetch(videoUrl, options)),
      referer,
      signal: controller.signal,
      receivedBytes: downloadedBytes,
      sink: serpMp4Sink,
      onProgress: (bytes, total) => sendMp4Progress({
        downloadId,
        fileName,
        downloadedBytes: bytes,
        totalBytes: total,
        progress: Math.min(100, Math.round((bytes / total) * 100)),
        status: "Downloading",
      }),
    });
    for (const part of serpMp4Tail.parts) chunks.push(part);
    if (serpMp4Sink) chunks.push(await serpMp4DiskFinish(serpMp4Sink));
    const blob = new Blob([...blobParts, ...chunks], { type: "video/mp4" });
    await completeBlob({
      kind: "mp4",
      downloadId,
      fileName,
      blob,
      completion: config.mp4.completion,
    });
  } catch (error) {
    if (error?.name !== "AbortError") {
      logger.error("MP4 download failed:", error);
      sendMp4Error({
        type: "MP4_DOWNLOAD_ERROR",
        downloadId,
        fileName,
        error: error?.message || String(error),
      });
    }
  } finally {
    mp4Active.delete(downloadId);
    serpMp4DiskRelease(serpMp4Sink);
  }
}

// SERP MP4 disk buffer BEGIN
// The offscreen MP4 path streams the response into a file in this extension's origin-private file
// system (OPFS) and saves that file, so memory stays flat whatever the size. Keeping the bytes as
// Blobs grew memory with the file: Chrome holds blob data in browser-process RAM up to 2 GiB before it
// pages to disk, and the unfolded chunk array doubled it in the offscreen process (1.5 GiB file: 3.0 GiB
// offscreen + 1.6 GiB browser; 3 GiB file: 6.4 GiB offscreen). A 3 GiB save measured flat with the
// disk buffer (docs/reference/hls-capabilities.md, "Offscreen MP4 memory"). Range-continued pieces
// (SERP MP4 RANGE CONTINUATION) go into the same file.
// The saved file is a disk-backed File, so the Chrome download copies it disk to disk. The OPFS copy
// is deleted SERP_MP4_DISK_KEEP_MS after the save started (Chrome reads it in seconds) or by the sweep
// at the next load/download. Without OPFS (or OFFSCREEN.mp4.diskBuffer === false) the old in-memory
// path runs unchanged.
const SERP_MP4_DISK_DIR = "serp-mp4-downloads";
const SERP_MP4_DISK_KEEP_MS = 10 * 60 * 1000;
const SERP_MP4_DISK_FLUSH_BYTES = 8 * 1024 * 1024;
const serpMp4DiskLive = new Set();

async function serpMp4DiskDirectory() {
  if (globalThis.SiteConfig?.OFFSCREEN?.mp4?.diskBuffer === false) return null;
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(SERP_MP4_DISK_DIR, { create: true });
}

async function serpMp4DiskSweep() {
  try {
    const dir = await serpMp4DiskDirectory();
    if (!dir || typeof dir.entries !== "function") return;
    for await (const [name, handle] of dir.entries()) {
      if (serpMp4DiskLive.has(name)) continue;
      try {
        const file = handle.kind === "file" ? await handle.getFile() : null;
        if (file && Date.now() - file.lastModified < SERP_MP4_DISK_KEEP_MS) continue;
        await dir.removeEntry(name, { recursive: true });
      } catch {}
    }
  } catch {}
}

async function serpMp4DiskOpen(downloadId) {
  let dir = null;
  let name = "";
  try {
    dir = await serpMp4DiskDirectory();
    if (!dir) return null;
    void serpMp4DiskSweep();
    name = "mp4-" + String(downloadId).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60) + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + ".part";
    serpMp4DiskLive.add(name);
    const handle = await dir.getFileHandle(name, { create: true });
    if (typeof handle.createWritable !== "function") throw new Error("createWritable unavailable");
    const writable = await handle.createWritable();
    return { dir, name, handle, writable, pending: [], pendingBytes: 0, finished: false };
  } catch (error) {
    logger.warn("MP4 disk buffer unavailable, keeping the download in memory", String(error?.message || error));
    if (dir && name) dir.removeEntry(name).catch(() => {});
    serpMp4DiskLive.delete(name);
    return null;
  }
}

async function serpMp4DiskFlush(sink) {
  if (!sink.pendingBytes) return;
  // One 8 MiB buffer per write: faster than a Blob per write and keeps the bytes out of blob storage.
  const parts = sink.pending.splice(0, sink.pending.length);
  const data = new Uint8Array(sink.pendingBytes);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.byteLength;
  }
  sink.pendingBytes = 0;
  await sink.writable.write(data);
}

async function serpMp4DiskWrite(sink, value) {
  sink.pending.push(value);
  sink.pendingBytes += value.byteLength || value.length || 0;
  if (sink.pendingBytes >= SERP_MP4_DISK_FLUSH_BYTES) await serpMp4DiskFlush(sink);
}

async function serpMp4DiskFinish(sink) {
  await serpMp4DiskFlush(sink);
  await sink.writable.close();
  sink.finished = true;
  return sink.handle.getFile();
}

// finally: a finished file stays for the save to read; an aborted or failed one goes now.
function serpMp4DiskRelease(sink) {
  if (!sink) return;
  const remove = () => {
    serpMp4DiskLive.delete(sink.name);
    sink.dir.removeEntry(sink.name).catch(() => {});
  };
  if (sink.finished) {
    setTimeout(remove, SERP_MP4_DISK_KEEP_MS);
    return;
  }
  Promise.resolve()
    .then(() => sink.writable.abort())
    .catch(() => {})
    .then(remove);
}

void serpMp4DiskSweep();
// SERP MP4 disk buffer END

// SERP MP4 RANGE CONTINUATION START
// Some servers cap every response at a fixed size, whatever the Range asks for (one host answers 206 with
// "Content-Range: bytes 0-3145729/2644745346", 3 MiB per request). The first response then holds only
// the first piece. When its Content-Range starts at 0 and shows a larger total, the rest is fetched with
// one "Range: bytes=<offset>-" request at a time until the total is reached. With the disk buffer every
// piece is written to the same OPFS file; without it each piece is folded into 32 MiB Blobs. A failed,
// cut or empty piece is retried from the byte reached with backoff (bytes already read are kept); a disk
// write failure is not retried. A full 200 (no Content-Range) or a range that already covers the whole
// file takes no extra request.
const SERP_MP4_RANGE_RETRIES = 4;
const SERP_MP4_RANGE_BACKOFF_MS = 500;
const SERP_MP4_RANGE_MAX_REQUESTS = 200000;
const SERP_MP4_RANGE_FOLD_BYTES = 33554432;

function serpMp4ParseContentRange(response) {
  let header = "";
  try {
    header = String(response?.headers?.get?.("Content-Range") || "");
  } catch {}
  const match = /^\s*bytes\s+(\d+)\s*-\s*(\d+)\s*\/\s*(\d+)\s*$/i.exec(header);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || end < start || total <= end) return null;
  return { start, end, total };
}

// The full file size a first MP4 response announces through Content-Range (0 when it does not).
function serpMp4FullSize(response) {
  const range = serpMp4ParseContentRange(response);
  return range && range.start === 0 ? range.total : 0;
}

function serpMp4DropBody(response) {
  try {
    const cancelled = response?.body?.cancel?.();
    if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
  } catch {}
}

async function serpMp4ReadBody(response, sink, parts, onBytes) {
  const reader = response?.body?.getReader?.();
  if (!reader) throw new Error("Failed to get response reader");
  const chunks = [];
  let chunkBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const size = value.byteLength || value.length || 0;
      if (sink) {
        try {
          await serpMp4DiskWrite(sink, value);
        } catch (error) {
          throw Object.assign(new Error("MP4 disk buffer write failed: " + (error?.message || error)), { serpMp4Fatal: true });
        }
      } else {
        chunks.push(value);
        chunkBytes += size;
        if (chunkBytes >= SERP_MP4_RANGE_FOLD_BYTES) {
          parts.push(new Blob(chunks.splice(0, chunks.length)));
          chunkBytes = 0;
        }
      }
      onBytes(size);
    }
  } finally {
    if (chunks.length) parts.push(new Blob(chunks.splice(0, chunks.length)));
  }
}

async function serpMp4ContinueRanges({ response, fetchRange, referer, signal, receivedBytes, sink, onProgress }) {
  const parts = [];
  const totalBytes = serpMp4FullSize(response);
  let offset = Number(receivedBytes) || 0;
  if (!(offset > 0) || !(totalBytes > offset)) return { parts, downloadedBytes: offset, totalBytes };
  let failures = 0;
  let requests = 0;
  while (offset < totalBytes) {
    if (signal?.aborted) throw Object.assign(new Error("MP4 download cancelled"), { name: "AbortError" });
    requests += 1;
    if (requests > SERP_MP4_RANGE_MAX_REQUESTS) {
      throw new Error(`MP4 range continuation gave up after ${requests - 1} requests at byte ${offset}/${totalBytes}`);
    }
    const before = offset;
    try {
      const options = buildFetchOptions({ signal, referer, kind: "mp4" });
      options.headers = { ...(options.headers || {}), Range: `bytes=${offset}-` };
      const next = await fetchRange(options);
      if (next.status !== 206) {
        serpMp4DropBody(next);
        throw new Error(`HTTP ${next.status}: Range bytes=${offset}- not served as 206`);
      }
      const range = serpMp4ParseContentRange(next);
      if (!range || range.start !== offset || range.total !== totalBytes) {
        serpMp4DropBody(next);
        throw new Error(`Unexpected Content-Range for bytes=${offset}-: ${next.headers?.get?.("Content-Range") || "none"}`);
      }
      await serpMp4ReadBody(next, sink, parts, (size) => {
        offset += size;
        onProgress?.(Math.min(offset, totalBytes), totalBytes);
      });
      if (offset === before) throw new Error(`Empty response for bytes=${offset}-`);
      failures = 0;
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted || error?.serpMp4Fatal) throw error;
      if (offset > before) {
        failures = 0;
        continue;
      }
      failures += 1;
      if (failures > SERP_MP4_RANGE_RETRIES) {
        throw new Error(`MP4 range continuation failed at byte ${offset}/${totalBytes}: ${error?.message || error}`);
      }
      logger.warn("MP4 range request failed, retrying", { offset, totalBytes, attempt: failures, error: String(error?.message || error) });
      await sleep(Math.min(8000, SERP_MP4_RANGE_BACKOFF_MS * 2 ** (failures - 1)));
    }
  }
  if (offset !== totalBytes) throw new Error(`MP4 range continuation size mismatch: ${offset}/${totalBytes} bytes`);
  return { parts, downloadedBytes: offset, totalBytes };
}
// SERP MP4 RANGE CONTINUATION END

// SERP MP4 PARALLEL RANGES START
// Some hosts throttle each connection (one file host: 86-160 KB/s per connection, about
// 570 KB/s over four), so one stream cannot fetch a large file in time. When the first response shows that the
// server serves byte ranges (206 from byte 0, or 200 with "Accept-Ranges: bytes" and no Content-Encoding), the
// size is at least SERP_MP4_PARALLEL_MIN_BYTES and the disk buffer is open, the file is split into
// SERP_MP4_PARALLEL_CONNECTIONS parts: the first response reads part 1 and one Range request per other part runs
// at the same time. Before any byte is read every extra part's first answer must be a 206 with the expected
// Content-Range start and total; otherwise the extra responses are dropped and the single-stream code runs as
// before. Each part writes at its own offset of the same OPFS file (sized to the total first, writes queued one
// at a time), keeps at most one SERP_MP4_DISK_FLUSH_BYTES batch in memory, continues with
// "Range: bytes=<reached>-<part end>" when a response ends early (3 MiB-capped servers, drops) and retries with
// the continuation's backoff. A part that gets a wrong answer later hands its unfinished bytes back; they are
// fetched one request at a time after the other parts finish. OFFSCREEN.mp4.parallelRanges === false turns it off.
const SERP_MP4_PARALLEL_CONNECTIONS = 4;
const SERP_MP4_PARALLEL_MIN_BYTES = 64 * 1024 * 1024;
const SERP_MP4_PARALLEL_PROGRESS_MS = 250;

function serpMp4ParallelHeader(response, name) {
  try {
    return String(response?.headers?.get?.(name) || "").trim();
  } catch {
    return "";
  }
}

function serpMp4ParallelPlan(response, sink) {
  if (!sink || globalThis.SiteConfig?.OFFSCREEN?.mp4?.parallelRanges === false) return null;
  if (typeof sink.writable?.write !== "function" || typeof sink.writable?.truncate !== "function") return null;
  const encoding = serpMp4ParallelHeader(response, "Content-Encoding").toLowerCase();
  if (encoding && encoding !== "identity") return null;
  let totalBytes = 0;
  if (response?.status === 206) {
    const range = serpMp4ParseContentRange(response);
    if (!range || range.start !== 0) return null;
    totalBytes = range.total;
  } else if (response?.status === 200) {
    if (!/\bbytes\b/i.test(serpMp4ParallelHeader(response, "Accept-Ranges"))) return null;
    totalBytes = Number(serpMp4ParallelHeader(response, "Content-Length"));
  } else {
    return null;
  }
  if (!Number.isSafeInteger(totalBytes) || totalBytes < SERP_MP4_PARALLEL_MIN_BYTES) return null;
  const partBytes = Math.ceil(totalBytes / SERP_MP4_PARALLEL_CONNECTIONS);
  const parts = [];
  for (let start = 0; start < totalBytes; start += partBytes) {
    parts.push({ start, end: Math.min(totalBytes, start + partBytes), pos: start, requests: 0 });
  }
  return parts.length > 1 ? { totalBytes, parts } : null;
}

function serpMp4ParallelAnswerOk(response, part, totalBytes) {
  if (response?.status !== 206) return false;
  const range = serpMp4ParseContentRange(response);
  return Boolean(range && range.start === part.pos && range.total === totalBytes);
}

function serpMp4ParallelFetch(state, part) {
  part.requests += 1;
  if (part.requests > SERP_MP4_RANGE_MAX_REQUESTS) {
    throw new Error("MP4 parallel range gave up after " + (part.requests - 1) + " requests at byte " + part.pos + "/" + state.totalBytes);
  }
  const options = buildFetchOptions({ signal: state.controller.signal, referer: state.referer, kind: "mp4" });
  options.headers = { ...(options.headers || {}), Range: "bytes=" + part.pos + "-" + (part.end - 1) };
  return state.fetchRange(options);
}

function serpMp4ParallelProgress(state, force) {
  const now = Date.now();
  if (!force && now - state.progressAt < SERP_MP4_PARALLEL_PROGRESS_MS) return;
  state.progressAt = now;
  try {
    state.onProgress?.(Math.min(state.receivedBytes, state.totalBytes), state.totalBytes);
  } catch {}
}

function serpMp4ParallelWrite(state, position, data) {
  const job = state.writeChain.then(() => state.sink.writable.write({ type: "write", position, data }));
  state.writeChain = job.catch(() => {});
  return job;
}

// Reads one response into the part's byte range; stops (and cancels the rest of the stream) at the part end.
async function serpMp4ParallelReadPart(state, part, reader) {
  const pending = [];
  let pendingBytes = 0;
  let writeAt = part.pos;
  const flush = async () => {
    if (!pendingBytes) return;
    const data = new Uint8Array(pendingBytes);
    let offset = 0;
    for (const piece of pending.splice(0, pending.length)) {
      data.set(piece, offset);
      offset += piece.byteLength;
    }
    const position = writeAt;
    writeAt += pendingBytes;
    pendingBytes = 0;
    try {
      await serpMp4ParallelWrite(state, position, data);
    } catch (error) {
      throw Object.assign(new Error("MP4 disk buffer write failed: " + (error?.message || error)), { serpMp4Fatal: true });
    }
  };
  try {
    while (part.pos < part.end) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      let piece = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (piece.byteLength > part.end - part.pos) piece = piece.subarray(0, part.end - part.pos);
      if (!piece.byteLength) continue;
      pending.push(piece);
      pendingBytes += piece.byteLength;
      part.pos += piece.byteLength;
      state.receivedBytes += piece.byteLength;
      serpMp4ParallelProgress(state, false);
      if (pendingBytes >= SERP_MP4_DISK_FLUSH_BYTES) await flush();
    }
  } finally {
    // Bytes already counted in part.pos must reach the file before anyone continues from part.pos.
    await flush();
  }
  if (part.pos >= part.end) {
    try {
      await reader.cancel();
    } catch {}
  }
}

// Fetches one part to its end. first: { reader } (the first response) or { response } (an opened Range answer).
async function serpMp4ParallelPart(state, part, first) {
  let current = first || null;
  let failures = 0;
  while (part.pos < part.end) {
    if (state.controller.signal.aborted) throw Object.assign(new Error("MP4 download cancelled"), { name: "AbortError" });
    const before = part.pos;
    try {
      let reader = current?.reader || null;
      if (!reader) {
        const answer = current?.response || await serpMp4ParallelFetch(state, part);
        current = null;
        if (!serpMp4ParallelAnswerOk(answer, part, state.totalBytes)) {
          serpMp4DropBody(answer);
          throw Object.assign(new Error("Range bytes=" + part.pos + "-" + (part.end - 1) + " answered HTTP " + answer?.status +
            " " + (serpMp4ParallelHeader(answer, "Content-Range") || "without Content-Range")), { serpMp4RangeAnswer: true });
        }
        reader = answer.body?.getReader?.();
        if (!reader) throw new Error("Failed to get response reader");
      }
      current = null;
      await serpMp4ParallelReadPart(state, part, reader);
      if (part.pos === before) throw new Error("Empty response for bytes=" + part.pos + "-" + (part.end - 1));
      failures = 0;
    } catch (error) {
      current = null;
      if (error?.name === "AbortError" || state.controller.signal.aborted || error?.serpMp4Fatal) throw error;
      if (error?.serpMp4RangeAnswer && !state.sequential) return false;
      if (part.pos > before) {
        failures = 0;
        continue;
      }
      failures += 1;
      if (failures > SERP_MP4_RANGE_RETRIES) {
        throw new Error("MP4 parallel range failed at byte " + part.pos + "/" + state.totalBytes + ": " + (error?.message || error));
      }
      logger.warn("MP4 parallel range request failed, retrying", { pos: part.pos, end: part.end, attempt: failures, error: String(error?.message || error) });
      await sleep(Math.min(8000, SERP_MP4_RANGE_BACKOFF_MS * 2 ** (failures - 1)));
    }
  }
  return true;
}

async function serpMp4ParallelRanges({ response, reader, fetchRange, referer, signal, sink, onProgress }) {
  const plan = serpMp4ParallelPlan(response, sink);
  if (!plan || typeof fetchRange !== "function" || !reader) return { handled: false };
  const { totalBytes, parts } = plan;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) throw Object.assign(new Error("MP4 download cancelled"), { name: "AbortError" });
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const state = {
    controller, fetchRange, referer, sink, onProgress, totalBytes,
    receivedBytes: 0, progressAt: 0, writeChain: Promise.resolve(), sequential: false,
  };
  const startedAt = Date.now();
  try {
    // Open every extra part before reading a byte, so a server that does not serve ranges costs nothing.
    const opened = await Promise.all(parts.slice(1).map((part) => serpMp4ParallelFetch(state, part).then(
      (answer) => ({ part, answer, ok: serpMp4ParallelAnswerOk(answer, part, totalBytes) }),
      (error) => ({ part, answer: null, ok: false, error }),
    )));
    if (signal?.aborted) {
      for (const item of opened) serpMp4DropBody(item.answer);
      throw Object.assign(new Error("MP4 download cancelled"), { name: "AbortError" });
    }
    const refused = opened.find((item) => !item.ok);
    if (refused) {
      for (const item of opened) serpMp4DropBody(item.answer);
      logger.warn("MP4 parallel ranges not served, using one stream", {
        totalBytes,
        status: refused.answer?.status || 0,
        contentRange: serpMp4ParallelHeader(refused.answer, "Content-Range"),
        error: refused.error ? String(refused.error?.message || refused.error) : "",
      });
      return { handled: false };
    }
    await sink.writable.truncate(totalBytes);
    logger.log("MP4 parallel ranges", { totalBytes, parts: parts.length, firstStatus: response?.status });
    serpMp4ParallelProgress(state, true);
    const workers = parts.map((part, index) => serpMp4ParallelPart(state, part, index === 0 ? { reader } : { response: opened[index - 1].answer }));
    const settled = await Promise.allSettled(workers.map((worker) => worker.catch((error) => {
      controller.abort();
      throw error;
    })));
    const failed = settled.find((item) => item.status === "rejected" && item.reason?.name !== "AbortError") ||
      settled.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
    // Parts handed back after a wrong answer: one request at a time from where each stopped.
    const leftover = parts.filter((part) => part.pos < part.end);
    if (leftover.length) {
      logger.warn("MP4 parallel ranges: finishing " + leftover.length + " part(s) one request at a time", { totalBytes });
      state.sequential = true;
      for (const part of leftover) await serpMp4ParallelPart(state, part, null);
    }
    await state.writeChain;
    const missing = parts.find((part) => part.pos !== part.end);
    if (missing || state.receivedBytes !== totalBytes) {
      throw new Error("MP4 parallel ranges size mismatch: " + state.receivedBytes + "/" + totalBytes + " bytes");
    }
    serpMp4ParallelProgress(state, true);
    logger.log("MP4 parallel ranges done", { totalBytes, ms: Date.now() - startedAt, requests: parts.map((part) => part.requests) });
    return { handled: true, downloadedBytes: totalBytes, totalBytes };
  } catch (error) {
    controller.abort();
    try {
      await reader.cancel();
    } catch {}
    await state.writeChain;
    throw error;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
  }
}
// SERP MP4 PARALLEL RANGES END

function cancelHls(downloadId) {
  if (!downloadId) return;
  hlsCancelled.add(String(downloadId));
  hlsActive.delete(String(downloadId));
  abortHlsAttemptControllers(String(downloadId));
  try {
    hlsActiveConverters.get(String(downloadId))?.cancel?.();
  } catch {}
  hlsActiveConverters.delete(String(downloadId));
}

function cancelMp4(downloadId) {
  const active = mp4Active.get(String(downloadId));
  try {
    active?.controller?.abort();
  } catch {}
  mp4Active.delete(String(downloadId));
}

function scheduleRevoke(message) {
  const delayMs = Math.max(0, Number(message?.delayMs) || 0);
  const blobUrl = message?.blobUrl;
  if (!blobUrl) return;
  setTimeout(() => {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {}
  }, delayMs);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const messageType = message?.type || message?.action || "";
  logger.log("Received message:", messageType || "(unknown)");

  if (message?.target === "offscreen" && messageType === "processHLS") {
    const data = message?.data || {};
    try {
      sendResponse?.({ success: true, message: "HLS processing started" });
    } catch {}
    void processHLSSegments({
      ...data,
      fileName: data.fileName || data.filename,
      totalSegments: data.totalSegments || (Array.isArray(data.segments) ? data.segments.length : 0),
    });
    return true;
  }

  if (message?.target === "offscreen" && messageType === "OFFSCREEN_REVOKE_BLOB_URL") {
    const revoked = revokePendingBlob(String(message?.blobUrl || ""));
    // Chrome has finished (or failed) saving: a stream engine output file behind this URL goes too.
    serpStreamDiskBlobRevoked(String(message?.blobUrl || ""));
    try {
      sendResponse?.({ success: true, revoked });
    } catch {}
    return false;
  }

  if (message?.target === "offscreen" && messageType === "cancelHLS") {
    cancelHls(message?.data?.downloadId || message?.downloadId);
    try {
      sendResponse?.({ success: true, message: "HLS processing cancelled" });
    } catch {}
    return false;
  }

  if (messageType === "PROCESS_HLS_SEGMENTS") {
    try {
      sendResponse?.({ success: true, message: "HLS processing started" });
    } catch {}
    void processHLSSegments(message);
    return true;
  }

  // The download panel's x (download-manager.js cancelDownload) sends {action: "cancelDownload",
  // downloadId} with chrome.runtime.sendMessage, which every extension page receives, this one
  // included. A stream or MP4 download running here is cancelled here (fetching stops, the partial
  // file is deleted, nothing is saved); any other id (a chrome.downloads id) is the background's.
  if (messageType === "cancelDownload" && !message?.target) {
    const id = String(message?.downloadId ?? message?.data?.downloadId ?? "");
    if (id && (hlsActive.has(id) || hlsActiveConverters.has(id))) cancelHls(id);
    else if (id && mp4Active.has(id)) cancelMp4(id);
    return false;
  }

  if (messageType === "CANCEL_HLS_PROCESSING") {
    cancelHls(message?.downloadId);
    try {
      sendResponse?.({ success: true, message: "HLS processing cancelled" });
    } catch {}
    return false;
  }

  if (messageType === "PROCESS_MP4_DOWNLOAD") {
    try {
      sendResponse?.({ success: true, message: "MP4 download started" });
    } catch {}
    void processMP4Download(message);
    return true;
  }

  if (messageType === "CANCEL_MP4_DOWNLOAD") {
    cancelMp4(message?.downloadId);
    try {
      sendResponse?.({ success: true, message: "MP4 download cancelled" });
    } catch {}
    return false;
  }

  if (/OFFSCREEN_REVOKE_URL$/.test(messageType)) {
    scheduleRevoke(message);
    try {
      sendResponse?.({ success: true });
    } catch {}
    return false;
  }

  return false;
});

// SERP STREAM ENGINE BEGIN
// Every HLS request (PROCESS_HLS_SEGMENTS / processHLS, request shape unchanged) runs through SERP's
// stream engine (modules/serp-stream-engine/stream-engine.mjs: SERP code plus vendored Mediabunny,
// MPL-2.0). It replaced the third-party converter modules this file used to load (2026-11-16); the
// promoted patch sets that edit older copies of this file match a frozen copy in
// factory/tools/tests/fixtures/shared-offscreen-af2a6d8fe/.
// - This file still owns the network: playlist and key fetches, Referer rules, retries
//   (fetchBlobWithRetry, wrapped by the SAMPLE-AES block), AES-128 decryption, SAMPLE-AES on TS and the
//   MPEG-TS prefix strip. The engine gets clear segment bytes and never fetches.
// - Segments are fetched config.hls.segmentConcurrency at a time, at most twice that many held ahead,
//   and used in playlist order; the MP4 is written chunk by chunk to a file in this extension's
//   origin-private file system (folder serp-hls-downloads), then saved by chrome.downloads.
// - A segment that arrives cut short (container framing check, or an AES-128 segment that does not
//   decrypt) is fetched again, then treated as failed. With hls.continueOnSegmentError a failed
//   segment is skipped and the completion message says about how many seconds are missing in how
//   many places; without it the download stops, and fetches still running are aborted (no retry).
// - If the MP4 cannot be built, the segments are saved joined in their own format (.ts) instead and
//   the completion message says so. Join-only apps (hls.mode "concat") keep saving joined segments.
// - Failure or cancel deletes the partial file. See docs/reference/stream-engine.md.
const SERP_STREAM_ENGINE_MODULE = "modules/serp-stream-engine/stream-engine.mjs";
let SerpStreamEngine = null;

async function serpStreamLoadEngine() {
  if (SerpStreamEngine) return SerpStreamEngine;
  const module = await import(chrome.runtime.getURL(SERP_STREAM_ENGINE_MODULE));
  if (typeof module?.convertToMp4 !== "function" || typeof module?.joinSegments !== "function") throw new Error("Stream engine exports missing");
  SerpStreamEngine = module;
  return module;
}

// Output file: positioned writes into a file in this extension's origin-private file system (the
// MP4 muxer patches a size field behind the write head), else memory. A finished file is kept
// while Chrome copies it: it is deleted when the background sends OFFSCREEN_REVOKE_BLOB_URL for its
// blob URL (Chrome finished or failed the save). SERP_STREAM_DISK_KEEP_MS is only the safety net
// for when that message never comes; the sweep at load and at each new download deletes leftovers
// older than the same age (a crash, a closed document). OFFSCREEN.hls.diskBuffer === false keeps
// HLS output in memory.
const SERP_STREAM_DISK_DIR = "serp-hls-downloads";
const SERP_STREAM_DISK_KEEP_MS = 6 * 60 * 60 * 1000;
const serpStreamDiskLive = new Set();
const serpStreamDiskSaving = new Map(); // downloadId -> disk, while completeBlob runs
const serpStreamDiskByBlobUrl = new Map(); // blob URL -> finished disk file Chrome is copying

// The completion message carries the blob URL Chrome is saving from (when the background confirms
// saves); remember which output file it reads.
const serpSendHlsCompleteBeforeStreamEngine = sendHlsComplete;
sendHlsComplete = function sendHlsCompleteWithStreamDisk(payload) {
  const disk = serpStreamDiskSaving.get(String(payload?.downloadId || ""));
  if (disk && payload?.blobUrl) {
    disk.blobUrl = payload.blobUrl;
    serpStreamDiskByBlobUrl.set(payload.blobUrl, disk);
  }
  return serpSendHlsCompleteBeforeStreamEngine(payload);
};

function serpStreamDiskBlobRevoked(blobUrl) {
  const disk = blobUrl ? serpStreamDiskByBlobUrl.get(blobUrl) : null;
  if (!disk) return false;
  serpStreamDiskByBlobUrl.delete(blobUrl);
  disk.released = true;
  if (disk.removeTimer) clearTimeout(disk.removeTimer);
  disk.removeTimer = null;
  if (disk.removed) return false;
  disk.removed = true;
  serpStreamDiskLive.delete(disk.name);
  disk.dir.removeEntry(disk.name).catch(() => {});
  return true;
}

async function serpStreamDiskDirectory() {
  if (globalThis.SiteConfig?.OFFSCREEN?.hls?.diskBuffer === false) return null;
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(SERP_STREAM_DISK_DIR, { create: true });
}

async function serpStreamDiskSweep() {
  try {
    const dir = await serpStreamDiskDirectory();
    if (!dir || typeof dir.entries !== "function") return;
    for await (const [name, handle] of dir.entries()) {
      if (serpStreamDiskLive.has(name)) continue;
      try {
        const file = handle.kind === "file" ? await handle.getFile() : null;
        if (file && Date.now() - file.lastModified < SERP_STREAM_DISK_KEEP_MS) continue;
        await dir.removeEntry(name, { recursive: true });
      } catch {}
    }
  } catch {}
}

function serpStreamDiskRemove(disk, delayMs) {
  if (!disk || disk.released) return;
  disk.released = true;
  const remove = () => {
    disk.removeTimer = null;
    if (disk.removed) return;
    disk.removed = true;
    if (disk.blobUrl) serpStreamDiskByBlobUrl.delete(disk.blobUrl);
    serpStreamDiskLive.delete(disk.name);
    disk.dir.removeEntry(disk.name).catch(() => {});
  };
  if (delayMs > 0) {
    const timer = setTimeout(remove, delayMs);
    if (timer && typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    disk.removeTimer = timer;
    return;
  }
  Promise.resolve()
    .then(() => (disk.finished ? null : disk.writable.abort()))
    .catch(() => {})
    .then(remove);
}

async function serpStreamOpenSink(engine, downloadId) {
  let dir = null;
  let name = "";
  try {
    dir = await serpStreamDiskDirectory();
    if (dir) {
      void serpStreamDiskSweep();
      name = "hls-" + String(downloadId).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60) + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + ".part";
      serpStreamDiskLive.add(name);
      const handle = await dir.getFileHandle(name, { create: true });
      if (typeof handle.createWritable !== "function") throw new Error("createWritable unavailable");
      const writable = await handle.createWritable();
      const disk = { dir, name, handle, writable, finished: false, released: false };
      return {
        disk,
        async write(position, data) {
          await writable.write({ type: "write", position, data });
        },
        async close() {
          await writable.close();
          disk.finished = true;
        },
        async abort() {
          serpStreamDiskRemove(disk, 0);
        },
        async result(type) {
          const file = await handle.getFile();
          return type && file.type !== type ? new Blob([file], { type }) : file;
        },
      };
    }
  } catch (error) {
    logger.warn("HLS disk buffer unavailable, keeping the download in memory", String(error?.message || error));
    if (dir && name) dir.removeEntry(name).catch(() => {});
    serpStreamDiskLive.delete(name);
  }
  const memory = engine.createMemorySink();
  memory.result = async (type) => memory.toBlob(type || "video/mp4");
  return memory;
}

// After the save started: keep the finished file for Chrome to copy (until the background's
// OFFSCREEN_REVOKE_BLOB_URL, or the safety net). Unfinished: delete now.
function serpStreamReleaseSink(sink) {
  if (!sink?.disk) return;
  serpStreamDiskRemove(sink.disk, sink.disk.finished ? SERP_STREAM_DISK_KEEP_MS : 0);
}

// The original-format fallback saves "<name>.ts"; normalizeFileName (which appends ".mp4" to other
// names) is wrapped to keep exactly the names this block is saving.
const serpStreamKeepNames = new Set();
const serpNormalizeFileNameBeforeStreamEngine = normalizeFileName;
normalizeFileName = function normalizeFileNameWithStreamEngine(fileName, fallback) {
  const raw = String(fileName || "").trim();
  if (raw && serpStreamKeepNames.has(raw)) return raw;
  return serpNormalizeFileNameBeforeStreamEngine(fileName, fallback);
};

// Missing parts by time: "about 6 s missing in 1 place". One gap in both the video and a separate
// audio rendition is one place (the per-track segment counts travel as their own fields).
function serpStreamMissingText(places, seconds) {
  if (!places) return "";
  const amount = seconds >= 60 ? Math.round(seconds / 60) + " min" : Math.max(1, Math.round(seconds)) + " s";
  return "about " + amount + " missing in " + places + " place" + (places === 1 ? "" : "s");
}

// The streams to download for one request, from the same request fields and with the same refusals
// as the AES-128 + demuxed audio and fMP4 blocks above (nothing is fetched before a refusal).
async function serpStreamPlan(request, { downloadId, fileName, referer }) {
  if (serpHlsAdvancedRequested(request)) {
    let videoSegments;
    if (typeof request?.hlsMediaPlaylistText === "string" && request.hlsMediaPlaylistText) {
      const playlist = serpHlsParseMediaPlaylist(request.hlsMediaPlaylistText, request.hlsMediaPlaylistUrl || "");
      serpHlsAssertSupported(playlist, "video");
      videoSegments = playlist.segments;
    } else {
      videoSegments = (Array.isArray(request?.segments) ? request.segments : []).map((segment, index) => ({
        url: segment.url,
        duration: Number(segment.duration) || null,
        sequence: index,
        discontinuity: 0,
        key: null,
        referer: segment.refererUrl || segment.referer || "",
      }));
    }
    if (!videoSegments.length) throw new Error("No HLS segments provided");
    let audioSegments = [];
    let plainFallback = false;
    if (typeof request?.hlsMasterText === "string" && request.hlsMasterText) {
      const master = serpHlsParseMasterPlaylist(request.hlsMasterText, request.hlsMasterUrl || "");
      const rendition = serpHlsPickAudioRendition(master, request.hlsMediaPlaylistUrl || "");
      if (rendition) {
        const audioText = await serpHlsFetchText(rendition.url, referer, downloadId, fileName);
        const audioPlaylist = serpHlsParseMediaPlaylist(audioText, rendition.url);
        if ((audioPlaylist.hasMap || audioPlaylist.hasByteRange) && !videoSegments.some((segment) => segment.key)) {
          logger.warn("HLS audio rendition uses " + (audioPlaylist.hasMap ? "fMP4 (EXT-X-MAP)" : "EXT-X-BYTERANGE") + "; downloading the video variant without the separate audio track");
          plainFallback = true;
        } else {
          serpHlsAssertSupported(audioPlaylist, "audio");
          audioSegments = audioPlaylist.segments;
          logger.log("HLS audio rendition " + (rendition.name || rendition.groupId) + ": " + audioSegments.length + " segments");
        }
      }
    }
    if (!plainFallback) {
      const streams = [{ role: "main", init: null, segments: videoSegments }];
      if (audioSegments.length) streams.push({ role: "audio", init: null, segments: audioSegments });
      return { kind: "ts", streams, request };
    }
    // Same as the AES-128 block's plain fallback: continue without the master playlist.
    request = Object.assign({}, request, { hlsMasterText: "", hlsMasterUrl: "" });
  }

  if (serpHlsFmp4Requested(request)) {
    let videoInit;
    let videoSegments;
    if (typeof request?.hlsFmp4MediaPlaylistText === "string" && request.hlsFmp4MediaPlaylistText) {
      const playlist = serpHlsFmp4ParseMediaPlaylist(request.hlsFmp4MediaPlaylistText, request.hlsFmp4MediaPlaylistUrl || "");
      serpHlsFmp4AssertSupported(playlist, "video");
      videoInit = playlist.init;
      videoSegments = playlist.segments;
    } else {
      const list = Array.isArray(request?.segments) ? request.segments : [];
      const inits = list.filter((segment) => segment && segment.init);
      if (new Set(inits.map((segment) => segment.url)).size > 1) {
        throw new Error("HLS video playlist switches EXT-X-MAP init segments, which the extension downloader does not support");
      }
      videoInit = inits[0] ? { url: inits[0].url, key: null, init: true, referer: getRequestReferer(request, inits[0]) } : null;
      videoSegments = list.filter((segment) => segment && !segment.init).map((segment, index) => ({
        url: segment.url,
        duration: Number(segment.duration) || null,
        sequence: index,
        key: null,
        referer: getRequestReferer(request, segment),
      }));
    }
    if (!videoInit) throw new Error("HLS fMP4 video has no init segment");
    if (!videoSegments.length) throw new Error("No HLS segments provided");
    const streams = [{ role: "main", init: videoInit, segments: videoSegments }];
    if (typeof request?.hlsFmp4MasterText === "string" && request.hlsFmp4MasterText) {
      const master = serpHlsParseMasterPlaylist(request.hlsFmp4MasterText, request.hlsFmp4MasterUrl || "");
      const rendition = serpHlsPickAudioRendition(master, request.hlsFmp4MediaPlaylistUrl || "");
      if (rendition) {
        const audioText = await serpHlsFetchText(rendition.url, referer, downloadId, fileName);
        const audioPlaylist = serpHlsFmp4ParseMediaPlaylist(audioText, rendition.url);
        if (!audioPlaylist.isMaster && audioPlaylist.init && audioPlaylist.maps.length === 1 && !audioPlaylist.hasByteRange && audioPlaylist.segments.length) {
          streams.push({ role: "audio", init: audioPlaylist.init, segments: audioPlaylist.segments });
          logger.log("HLS fMP4 audio rendition " + (rendition.name || rendition.groupId) + ": " + audioPlaylist.segments.length + " segments");
        } else {
          logger.warn("HLS audio rendition is not a single-init fMP4 playlist; downloading the fMP4 video variant without it");
        }
      }
    }
    return { kind: "fmp4", streams, request };
  }

  const segments = (Array.isArray(request?.segments) ? request.segments : []).map((segment, index) => ({
    url: segment?.url,
    duration: Number(segment?.duration) || null,
    sequence: index,
    discontinuity: 0,
    key: null,
    referer: getRequestReferer(request, segment),
  }));
  if (!segments.length) throw new Error("No HLS segments provided");
  return { kind: "ts", streams: [{ role: "main", init: null, segments }], request, plain: true };
}

async function serpStreamProcessHls(request) {
  const downloadId = String(request?.downloadId || ("hls-" + Date.now()));
  const fileName = normalizeFileName(request?.fileName || request?.filename);
  const referer = getRequestReferer(request, null);
  const controller = new AbortController();
  const cancelled = () => controller.signal.aborted || hlsCancelled.has(downloadId);
  hlsActive.add(downloadId);
  hlsCancelled.delete(downloadId);
  hlsActiveConverters.set(downloadId, { cancel: () => controller.abort() });
  const keyCache = new Map();
  const loadKey = (key) => {
    if (!keyCache.has(key.url)) {
      keyCache.set(key.url, (async () => {
        if (/^data:/i.test(key.url)) return serpHlsImportAesKey(serpHlsDecodeDataUri(key.url));
        const blob = await fetchBlobWithRetry({ url: key.url, referer, downloadId, segmentIndex: 0, totalSegments: 0, fileName, kind: "hls" });
        return serpHlsImportAesKey(new Uint8Array(await blob.arrayBuffer()));
      })());
    }
    return keyCache.get(key.url);
  };
  let sink = null;
  try {
    const plan = await serpStreamPlan(request, { downloadId, fileName, referer });
    const engine = await serpStreamLoadEngine();
    const streams = plan.streams;
    const hasAudio = streams.length > 1;
    // Join only for join-only apps (hls.mode "concat") with a single stream. A single-rendition fMP4
    // stream is converted too: joined fragments kept the playlist's edit lists and timestamps, so QA
    // E1 measured 60.07 s and 45 ms A/V offset for a 60 s source; the engine's copy is exact.
    const join = config.hls.mode === "concat" && !hasAudio;
    const totalSegments = streams.reduce((sum, stream) => sum + stream.segments.length + (stream.init ? 1 : 0), 0);
    const downloadPhaseCap = join && plan.plain ? 94 : 90;
    let completed = 0;
    const segmentCount = streams.reduce((sum, stream) => sum + stream.segments.length, 0);
    const jobIndexOffset = streams.map((stream, index) => streams.slice(0, index).reduce((sum, item) => sum + item.segments.length, 0));
    const reportLoaded = () => {
      completed += 1;
      sendHlsProgress({
        downloadId,
        fileName,
        progress: totalSegments > 0 ? Math.round((completed / totalSegments) * downloadPhaseCap) : 0,
        status: "Downloaded segment " + completed + "/" + totalSegments,
        segmentIndex: completed,
        totalSegments,
      });
    };
    if (totalSegments > 0) {
      sendHlsProgress({ downloadId, fileName, progress: Math.min(5, downloadPhaseCap), status: "Downloading segment 1/" + totalSegments, segmentIndex: 1, totalSegments });
    }

    // signal: the engine's read-ahead signal; it aborts when the download stops, so a fetch still
    // running then is aborted and not retried.
    const fetchBytes = async (segment, segmentIndex, signal) => {
      if (cancelled() || signal?.aborted) throw new Error("Download cancelled by user");
      const blob = await fetchBlobWithRetry({
        url: segment.url,
        referer: segment.referer || referer,
        downloadId,
        segmentIndex,
        totalSegments,
        fileName,
        progressCap: downloadPhaseCap,
        kind: "hls",
        signal: signal || controller.signal,
      });
      return blob.arrayBuffer();
    };
    const loadInit = async (stream, signal) => {
      const init = stream.init;
      let data = await fetchBytes(init, 0, signal);
      if (init.key && !(init.init && serpHlsFmp4IsIsoBmff(data))) {
        if (!init.key.iv) throw new Error("HLS fMP4 EXT-X-MAP is AES-128 encrypted but its EXT-X-KEY has no IV");
        data = await serpHlsAes128Decrypt(data, await loadKey(init.key), init.key.iv);
      }
      if (!serpHlsFmp4IsIsoBmff(data)) throw new Error("HLS fMP4 init segment is not an MP4 box");
      reportLoaded();
      return data;
    };
    const loadSegment = (forJoin) => async (job, more = {}) => {
      const segment = job.segment;
      let data = await fetchBytes(segment, jobIndexOffset[job.stream] + job.index, more.signal);
      if (segment.key) {
        const cryptoKey = await loadKey(segment.key);
        try {
          data = await serpHlsAes128Decrypt(data, cryptoKey, segment.key.iv || serpHlsSequenceIv(segment.sequence));
        } catch (error) {
          if (cancelled() || more.signal?.aborted) throw error;
          // A segment cut short fails here (bad padding or not whole blocks) before any framing check:
          // "incomplete", so the engine fetches it again like any other cut segment.
          throw Object.assign(new Error("Segment " + (job.index + 1) + " could not be decrypted (" + String(error?.message || error) + ")"), { incomplete: true });
        }
      }
      if (plan.kind === "ts") {
        // Join-only keeps today's rule (strip only with the flag). Conversion also strips a junk prefix
        // when the bytes are not otherwise recognisable media.
        if (config.hls.stripMpegTsPrefix) data = stripToMpegTsSync(data);
        else if (!forJoin && engine.detectContainer(data) === "unknown") data = stripToMpegTsSync(data);
      }
      return data;
    };
    const common = {
      concurrency: Math.max(1, Math.min(Number(config.hls.segmentConcurrency) || 1, segmentCount)),
      continueOnSegmentError: config.hls.continueOnSegmentError,
      isFatalLoadError: (error) => String(error?.message || "").startsWith(SERP_HLS_DRM_ERROR),
      signal: controller.signal,
      onSegmentLoaded: reportLoaded,
      onSegmentSkipped: (job, error) => {
        logger.error("Failed to download " + (job.stream ? "audio " : "") + "segment " + (job.index + 1) + ", skipping it:", error);
        sendHlsProgress({
          downloadId,
          fileName,
          progress: totalSegments > 0 ? Math.round((completed / totalSegments) * downloadPhaseCap) : 0,
          status: "Skipped segment " + (jobIndexOffset[job.stream] + job.index + 1) + "/" + totalSegments + " (could not be downloaded)",
          segmentIndex: completed,
          totalSegments,
        });
      },
    };

    let outputName = fileName;
    let outputType = "video/mp4";
    let report = { engine: "serp-stream-engine" };
    const runJoin = async () => {
      sink = await serpStreamOpenSink(engine, downloadId);
      completed = 0;
      const summary = await engine.joinSegments({
        ...common,
        stream: streams[0],
        sink,
        loadSegment: loadSegment(true),
        loadInit: (stream, index, more) => loadInit(stream, more?.signal),
      });
      sendHlsProgress({ downloadId, fileName, progress: 95, status: "Combining segments..." });
      return summary;
    };

    let summary;
    if (join) {
      summary = await runJoin();
      report = { ...report, converted: false, joined: true };
    } else {
      sink = await serpStreamOpenSink(engine, downloadId);
      try {
        summary = await engine.convertToMp4({
          ...common,
          streams,
          sink,
          loadSegment: loadSegment(false),
          loadInit: (stream, index, more) => loadInit(stream, more?.signal),
          onProgress: ({ phase }) => {
            if (phase === "finalizing") sendHlsProgress({ downloadId, fileName, progress: 92, status: hasAudio ? "Muxing video and audio..." : "Preparing MP4 container..." });
          },
        });
        report = { ...report, converted: true };
      } catch (error) {
        if (cancelled() || !(error?.code === "convert" || error?.demux)) throw error;
        // Our fallback: the stream in its own format, never the old converter.
        logger.warn("MP4 conversion failed; saving the segments joined in their own format instead:", error);
        serpStreamReleaseSink(sink);
        sink = null;
        sendHlsProgress({ downloadId, fileName, progress: 5, status: "Could not build an MP4; saving the original stream instead" });
        summary = await runJoin();
        if (plan.kind === "ts") {
          outputName = fileName.replace(/\.mp4$/i, "") + ".ts";
          outputType = "video/mp2t";
        }
        report = {
          ...report,
          converted: false,
          fallback: "original-format",
          conversionError: String(error?.message || error),
          ...(hasAudio ? { audioDropped: true } : {}),
        };
      }
    }

    if (cancelled()) throw new Error("Download cancelled by user");
    const missingSegments = Number(summary?.missingSegments) || 0;
    const missingSeconds = Number(summary?.missingSeconds) || 0;
    const missingPlaces = Number(summary?.missingPlaces) || (missingSegments ? 1 : 0);
    const notes = [];
    if (missingSegments) {
      notes.push(serpStreamMissingText(missingPlaces, missingSeconds));
      logger.warn("Downloaded " + (summary.totalSegments - missingSegments) + "/" + summary.totalSegments + " HLS segments (" + missingSeconds + " s missing in " + missingPlaces + " place(s))");
    }
    if (report.fallback) notes.push("saved as " + (plan.kind === "ts" ? ".ts" : "the original stream") + " because it could not be converted to MP4" + (report.audioDropped ? " (separate audio not included)" : ""));
    report = {
      ...report,
      missingSegments,
      missingVideoSegments: Number(summary?.missingVideoSegments) || 0,
      missingAudioSegments: Number(summary?.missingAudioSegments) || 0,
      missingPlaces: missingSegments ? missingPlaces : 0,
      missingSeconds,
    };
    if (notes.length) report.warning = notes.join("; ");

    const blob = await sink.result(outputType);
    if (!(blob instanceof Blob)) throw new Error("HLS processing did not produce a Blob");
    const keepName = outputName !== fileName;
    if (keepName) serpStreamKeepNames.add(outputName);
    if (sink?.disk) serpStreamDiskSaving.set(downloadId, sink.disk);
    try {
      await completeBlob({ kind: "hls", downloadId, fileName: outputName, blob, completion: config.hls.completion, report });
    } finally {
      if (keepName) serpStreamKeepNames.delete(outputName);
      serpStreamDiskSaving.delete(downloadId);
    }
    serpStreamReleaseSink(sink);
    sink = null;
    logger.log("HLS processing complete for " + outputName + " (" + (report.converted ? "converted" : report.fallback ? "fallback" : "joined") + ", missing segments " + missingSegments + ")");
  } catch (error) {
    // Failure or cancel: the partial (or unsaved) output file is deleted now.
    if (sink?.disk) serpStreamDiskRemove(sink.disk, 0);
    sink = null;
    const message = cancelled() ? "Download cancelled by user" : error?.message || String(error);
    logger.error("HLS processing failed:", error);
    sendHlsError({ downloadId, fileName, error: message });
  } finally {
    controller.abort();
    hlsActive.delete(downloadId);
    hlsCancelled.delete(downloadId);
    try {
      abortHlsAttemptControllers(downloadId);
    } catch {}
    hlsActiveConverters.delete(downloadId);
  }
}

async function processHLSSegments(request) {
  return serpStreamProcessHls(request);
}

void serpStreamDiskSweep();
// SERP STREAM ENGINE END

// SERP HLS SAMPLE-AES BEGIN
// Ordinary HLS sample encryption: #EXT-X-KEY METHOD=SAMPLE-AES with KEYFORMAT "identity" (or none) and a
// key fetched from an http(s)/data URI, on MPEG-TS segments. H.264 slice NAL units (types 1 and 5, longer
// than 48 bytes: 32-byte clear leader, then one 16-byte AES-128-CBC block in every 160 bytes, emulation
// prevention removed first) and ADTS AAC frames (16-byte clear leader, then every whole block) are decrypted;
// each segment comes out as clear MPEG-TS (PMT stream types 0xDB/0xCF become 0x1B/0x0F) and continues
// through the normal HLS path (the stream engine block).
// Licence DRM is never handled: SAMPLE-AES with any other KEYFORMAT (com.apple.streamingkeydelivery =
// FairPlay, Widevine, PlayReady), skd:// key URIs, SAMPLE-AES-CTR and ISO-23001-7 are left in the playlist
// and refused there with SERP_HLS_DRM_ERROR. SAMPLE-AES fMP4 (EXT-X-MAP, cbcs) and AC-3/E-AC-3 audio are
// refused as unsupported. processHLSSegments and fetchBlobWithRetry are wrapped, not edited, so their text
// stays what the promoted patch sets expect. See docs/reference/hls-capabilities.md.
const SERP_SAMPLE_AES_MENTION = /^\s*#EXT-X-(?:SESSION-)?KEY:[^\r\n]*METHOD=SAMPLE-AES(?![-\w])/im;
const serpSampleAesDownloads = new Map();

function serpSampleAesIdentityKey(attrs, baseUrl) {
  if (String(attrs?.METHOD || "").trim().toUpperCase() !== "SAMPLE-AES") return null;
  if (String(attrs?.KEYFORMAT || "identity").trim().toLowerCase() !== "identity" || !attrs?.URI) return null;
  const url = serpHlsResolveUrl(attrs.URI, baseUrl);
  if (!/^(?:https?|data):/i.test(url)) return null;
  return { url, iv: attrs.IV ? serpHlsParseHexIv(attrs.IV) : null };
}

// Identity SAMPLE-AES key tags become METHOD=NONE (session keys are dropped); every segment under such a
// key is remembered by URL (resolved and naive joins) with its key URL and IV. Other key tags stay.
function serpSampleAesRewritePlaylist(text, baseUrl) {
  const segments = new Map();
  const out = [];
  let mediaSequence = 0;
  let count = 0;
  let key = null;
  let hasMap = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) mediaSequence = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10) || 0;
    if (line.startsWith("#EXT-X-MAP:")) hasMap = true;
    const session = line.startsWith("#EXT-X-SESSION-KEY:");
    if (session || line.startsWith("#EXT-X-KEY:")) {
      const sample = serpSampleAesIdentityKey(serpHlsParseAttributes(line.slice(line.indexOf(":") + 1)), baseUrl);
      if (!session) key = sample;
      if (sample) {
        if (!session) out.push("#EXT-X-KEY:METHOD=NONE");
        continue;
      }
    } else if (line && !line.startsWith("#")) {
      const sequence = mediaSequence + count;
      count += 1;
      if (key) {
        const entry = { keyUrl: key.url, iv: key.iv || serpHlsSequenceIv(sequence) };
        segments.set(serpHlsResolveUrl(line, baseUrl), entry);
        segments.set(serpHlsNaiveJoin(line, baseUrl), entry);
      }
    }
    out.push(raw);
  }
  if (hasMap && segments.size) throw new Error("HLS SAMPLE-AES fMP4 (EXT-X-MAP, cbcs) is not supported by the extension downloader");
  return { text: out.join("\n"), segments };
}

async function serpSampleAesImportKey(keyBytes) {
  const bytes = keyBytes instanceof Uint8Array ? keyBytes : new Uint8Array(keyBytes);
  if (bytes.byteLength !== 16) throw new Error("HLS SAMPLE-AES key must be 16 bytes (got " + bytes.byteLength + ")");
  return serpHlsCryptoSubtle().importKey("raw", bytes, { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
}

// AES-128-CBC without padding (WebCrypto always strips PKCS#7, so one valid padding block is appended).
async function serpSampleAesCbc(cryptoKey, iv, data) {
  const subtle = serpHlsCryptoSubtle();
  const pad = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv: data.slice(data.length - 16) }, cryptoKey, new Uint8Array(0)));
  const joined = new Uint8Array(data.length + 16);
  joined.set(data);
  joined.set(pad.subarray(0, 16), data.length);
  return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, joined));
}

function serpSampleAesUnescape(nal) {
  const out = new Uint8Array(nal.length);
  let length = 0;
  let zeros = 0;
  for (const byte of nal) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    out[length] = byte;
    length += 1;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.slice(0, length);
}

async function serpSampleAesDecryptNal(nal, cryptoKey, iv) {
  const data = serpSampleAesUnescape(nal);
  const offsets = [];
  for (let offset = 32; data.length - offset > 16; offset += 160) offsets.push(offset);
  if (!offsets.length) return data;
  const encrypted = new Uint8Array(offsets.length * 16);
  offsets.forEach((offset, index) => encrypted.set(data.subarray(offset, offset + 16), index * 16));
  const clear = await serpSampleAesCbc(cryptoKey, iv, encrypted);
  offsets.forEach((offset, index) => data.set(clear.subarray(index * 16, index * 16 + 16), offset));
  return data;
}

function serpSampleAesConcat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// Annex B H.264 elementary stream of one PES.
async function serpSampleAesDecryptH264(es, cryptoKey, iv) {
  const starts = [];
  for (let index = 0; index + 2 < es.length; ) {
    if (es[index] === 0 && es[index + 1] === 0 && es[index + 2] === 1) {
      starts.push(index + 3);
      index += 3;
    } else {
      index += 1;
    }
  }
  if (!starts.length) return es;
  const parts = [es.subarray(0, starts[0])];
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index];
    const next = index + 1 < starts.length ? starts[index + 1] - 3 : es.length;
    let end = next;
    // Zero bytes before the next start code belong to it (4-byte start codes, trailing_zero_8bits).
    if (index + 1 < starts.length) while (end > begin && es[end - 1] === 0) end -= 1;
    const nal = es.subarray(begin, end);
    const type = nal.length ? nal[0] & 0x1f : 0;
    parts.push((type === 1 || type === 5) && nal.length > 48 ? await serpSampleAesDecryptNal(nal, cryptoKey, iv) : nal);
    parts.push(es.subarray(end, index + 1 < starts.length ? starts[index + 1] : es.length));
  }
  return serpSampleAesConcat(parts);
}

// ADTS AAC elementary stream of one PES (same length out).
async function serpSampleAesDecryptAdts(es, cryptoKey, iv) {
  const out = new Uint8Array(es);
  let offset = 0;
  while (offset + 7 <= out.length) {
    if (out[offset] !== 0xff || (out[offset + 1] & 0xf6) !== 0xf0) {
      offset += 1;
      continue;
    }
    const headerLength = out[offset + 1] & 0x01 ? 7 : 9;
    const frameLength = ((out[offset + 3] & 0x03) << 11) | (out[offset + 4] << 3) | (out[offset + 5] >> 5);
    if (frameLength < headerLength || offset + frameLength > out.length) break;
    const start = offset + headerLength + 16;
    const length = Math.floor((frameLength - headerLength - 16) / 16) * 16;
    if (length > 0) out.set(await serpSampleAesCbc(cryptoKey, iv, out.slice(start, start + length)), start);
    offset += frameLength;
  }
  return out;
}

function serpSampleAesCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

function serpSampleAesPayloadStart(packet) {
  const control = (packet[3] >> 4) & 0x03;
  if (control === 0 || control === 2) return -1;
  return control === 3 ? 5 + packet[4] : 4;
}

// The PSI section that starts in this packet (pointer field), or null.
function serpSampleAesSection(packet) {
  const payload = serpSampleAesPayloadStart(packet);
  if (payload < 0 || !(packet[1] & 0x40)) return null;
  const start = payload + 1 + packet[payload];
  if (start + 3 > 188) return null;
  const length = ((packet[start + 1] & 0x0f) << 8) | packet[start + 2];
  if (start + 3 + length > 188 || length < 9) return null;
  return { start, end: start + 3 + length };
}

// One PES re-cut into 188-byte packets: the first keeps the original first packet's adaptation field (PCR,
// random access), the last is padded with adaptation-field stuffing.
function serpSampleAesPackets(firstPacket, payload, ccStart) {
  const pid = ((firstPacket[1] & 0x1f) << 8) | firstPacket[2];
  const control = (firstPacket[3] >> 4) & 0x03;
  const firstAdaptation = control === 2 || control === 3 ? firstPacket.subarray(5, 5 + firstPacket[4]) : null;
  const packets = [];
  let offset = 0;
  let cc = ccStart;
  while (offset < payload.length || !packets.length) {
    const first = !packets.length;
    let adaptation = first && firstAdaptation ? Array.from(firstAdaptation) : null;
    const available = 184 - (adaptation ? 1 + adaptation.length : 0);
    const chunk = payload.subarray(offset, offset + available);
    let stuffing = available - chunk.length;
    if (stuffing > 0) {
      if (adaptation) {
        if (!adaptation.length) {
          adaptation.push(0x00);
          stuffing -= 1;
        }
        for (let index = 0; index < stuffing; index += 1) adaptation.push(0xff);
      } else {
        adaptation = stuffing === 1 ? [] : [0x00, ...new Array(stuffing - 2).fill(0xff)];
      }
    }
    const packet = new Uint8Array(188);
    packet[0] = 0x47;
    packet[1] = (first ? 0x40 : 0) | (firstPacket[1] & 0x20) | ((pid >> 8) & 0x1f);
    packet[2] = pid & 0xff;
    packet[3] = (adaptation ? 0x30 : 0x10) | (cc & 0x0f);
    let position = 4;
    if (adaptation) {
      packet[4] = adaptation.length;
      packet.set(adaptation, 5);
      position = 5 + adaptation.length;
    }
    packet.set(chunk, position);
    packets.push(packet);
    offset += chunk.length;
    cc = (cc + 1) & 0x0f;
  }
  return packets;
}

// One SAMPLE-AES MPEG-TS segment in, the clear MPEG-TS segment out.
async function serpSampleAesDecryptTs(buffer, cryptoKey, iv) {
  const input = new Uint8Array(buffer);
  let begin = 0;
  while (begin + 188 < input.length && !(input[begin] === 0x47 && input[begin + 188] === 0x47)) begin += 1;
  if (input[begin] !== 0x47) throw new Error("HLS SAMPLE-AES segment is not MPEG-TS (packed audio and fMP4 are not supported)");
  const packets = [];
  for (let offset = begin; offset + 188 <= input.length; offset += 188) packets.push(input.slice(offset, offset + 188));
  const pidOf = (packet) => ((packet[1] & 0x1f) << 8) | packet[2];

  let pmtPid = -1;
  const codecs = new Map();
  for (const packet of packets) {
    const pid = pidOf(packet);
    if (pid === 0 && pmtPid < 0) {
      const section = serpSampleAesSection(packet);
      for (let at = section ? section.start + 8 : 0; section && at + 4 <= section.end - 4; at += 4) {
        if (((packet[at] << 8) | packet[at + 1]) !== 0) {
          pmtPid = ((packet[at + 2] & 0x1f) << 8) | packet[at + 3];
          break;
        }
      }
    } else if (pid === pmtPid) {
      const section = serpSampleAesSection(packet);
      if (!section) continue;
      let at = section.start + 12 + (((packet[section.start + 10] & 0x0f) << 8) | packet[section.start + 11]);
      while (at + 5 <= section.end - 4) {
        const type = packet[at];
        const esPid = ((packet[at + 1] & 0x1f) << 8) | packet[at + 2];
        if (type === 0x1b || type === 0xdb) {
          codecs.set(esPid, "h264");
          packet[at] = 0x1b;
        } else if (type === 0x0f || type === 0xcf) {
          codecs.set(esPid, "aac");
          packet[at] = 0x0f;
        } else if ([0x81, 0x87, 0xc1, 0xc2].includes(type)) {
          throw new Error("HLS SAMPLE-AES AC-3/E-AC-3 audio is not supported by the extension downloader");
        }
        at += 5 + (((packet[at + 3] & 0x0f) << 8) | packet[at + 4]);
      }
      const crc = serpSampleAesCrc32(packet.subarray(section.start, section.end - 4));
      packet[section.end - 4] = crc >>> 24;
      packet[section.end - 3] = (crc >>> 16) & 0xff;
      packet[section.end - 2] = (crc >>> 8) & 0xff;
      packet[section.end - 1] = crc & 0xff;
    }
  }
  if (pmtPid < 0 || !codecs.size) throw new Error("HLS SAMPLE-AES segment has no PAT/PMT with H.264 or AAC streams");

  // Group each elementary stream's packets into PES packets (a PES continued from the previous segment
  // cannot be decrypted alone and is passed through).
  const items = [];
  const open = new Map();
  packets.forEach((packet, index) => {
    const pid = pidOf(packet);
    if (!codecs.has(pid)) {
      items.push({ index });
    } else if (packet[1] & 0x40) {
      const pes = { pid, indices: [index] };
      open.set(pid, pes);
      items.push({ pes });
    } else if (open.has(pid)) {
      open.get(pid).indices.push(index);
    } else {
      items.push({ index });
    }
  });

  const output = [];
  for (const item of items) {
    if (!item.pes) {
      output.push(packets[item.index]);
      continue;
    }
    const own = item.pes.indices.map((index) => packets[index]);
    const payload = serpSampleAesConcat(own.map((packet) => {
      const start = serpSampleAesPayloadStart(packet);
      return start < 0 || start >= 188 ? new Uint8Array(0) : packet.subarray(start);
    }));
    if (payload.length < 9 || payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) {
      output.push(...own);
      continue;
    }
    const headerLength = 9 + payload[8];
    const es = payload.subarray(headerLength);
    const clear = codecs.get(item.pes.pid) === "h264"
      ? await serpSampleAesDecryptH264(es, cryptoKey, iv)
      : await serpSampleAesDecryptAdts(es, cryptoKey, iv);
    const next = serpSampleAesConcat([payload.subarray(0, headerLength), clear]);
    if ((payload[4] << 8) | payload[5]) {
      const length = next.length - 6 > 0xffff ? 0 : next.length - 6;
      next[4] = length >> 8;
      next[5] = length & 0xff;
    }
    if (next.length === payload.length) {
      // Same size (AAC, or H.264 without emulation prevention bytes): written back in place.
      let offset = 0;
      for (const packet of own) {
        const start = serpSampleAesPayloadStart(packet);
        if (start < 0 || start >= 188) continue;
        packet.set(next.subarray(offset, offset + 188 - start), start);
        offset += 188 - start;
      }
      output.push(...own);
    } else {
      output.push(...serpSampleAesPackets(own[0], next, own[0][3] & 0x0f));
    }
  }
  return serpSampleAesConcat(output).buffer;
}

function serpSampleAesLoadKey(state, keyUrl, options) {
  if (!state.keys.has(keyUrl)) {
    state.keys.set(keyUrl, (async () => {
      if (/^data:/i.test(keyUrl)) return serpSampleAesImportKey(serpHlsDecodeDataUri(keyUrl));
      const blob = await serpFetchBlobBeforeSampleAes({ url: keyUrl, referer: state.referer || options?.referer, downloadId: options?.downloadId, segmentIndex: 0, totalSegments: 0, fileName: state.fileName, kind: "hls" });
      return serpSampleAesImportKey(new Uint8Array(await blob.arrayBuffer()));
    })());
  }
  return state.keys.get(keyUrl);
}

const serpFetchBlobBeforeSampleAes = fetchBlobWithRetry;
fetchBlobWithRetry = async function fetchBlobWithSampleAes(options = {}) {
  const blob = await serpFetchBlobBeforeSampleAes(options);
  const state = serpSampleAesDownloads.get(String(options?.downloadId || ""));
  if (!state) return blob;
  const url = String(options?.url || "");
  const segment = state.segments.get(url);
  if (segment) {
    const cryptoKey = await serpSampleAesLoadKey(state, segment.keyUrl, options);
    return new Blob([await serpSampleAesDecryptTs(await blob.arrayBuffer(), cryptoKey, segment.iv)], { type: "video/mp2t" });
  }
  // A rendition playlist fetched during this download (demuxed audio) gets the same treatment.
  if (blob.size < 8388608 && (await blob.slice(0, 7).text()) === "#EXTM3U") {
    const text = await blob.text();
    if (!SERP_SAMPLE_AES_MENTION.test(text)) return blob;
    const plan = serpSampleAesRewritePlaylist(text, url);
    for (const [segmentUrl, entry] of plan.segments) state.segments.set(segmentUrl, entry);
    return new Blob([plan.text], { type: blob.type || "application/vnd.apple.mpegurl" });
  }
  return blob;
};

const serpProcessHLSSegmentsBeforeSampleAes = processHLSSegments;
processHLSSegments = async function processHLSSegmentsWithSampleAes(request) {
  const media = typeof request?.hlsMediaPlaylistText === "string" ? request.hlsMediaPlaylistText : "";
  const master = typeof request?.hlsMasterText === "string" ? request.hlsMasterText : "";
  if (!SERP_SAMPLE_AES_MENTION.test(media) && !SERP_SAMPLE_AES_MENTION.test(master)) return serpProcessHLSSegmentsBeforeSampleAes(request);
  const downloadId = String(request?.downloadId || ("hls-" + Date.now()));
  const fileName = normalizeFileName(request?.fileName || request?.filename);
  try {
    const mediaPlan = serpSampleAesRewritePlaylist(media, request?.hlsMediaPlaylistUrl || "");
    const masterPlan = serpSampleAesRewritePlaylist(master, request?.hlsMasterUrl || "");
    serpSampleAesDownloads.set(downloadId, { segments: mediaPlan.segments, keys: new Map(), referer: getRequestReferer(request, null), fileName });
    logger.log("HLS SAMPLE-AES: decrypting " + (mediaPlan.segments.size ? "media playlist segments" : "rendition segments") + " for " + fileName);
    return await serpProcessHLSSegmentsBeforeSampleAes({
      ...request,
      downloadId,
      ...(media ? { hlsMediaPlaylistText: mediaPlan.text } : {}),
      ...(master ? { hlsMasterText: masterPlan.text } : {}),
    });
  } catch (error) {
    logger.error("HLS SAMPLE-AES processing failed:", error);
    sendHlsError({ downloadId, fileName, error: error?.message || String(error) });
  } finally {
    serpSampleAesDownloads.delete(downloadId);
  }
};
// SERP HLS SAMPLE-AES END

sendReady();
logger.log("Offscreen script loaded and ready", {
  hlsMode: config.hls.mode,
  hlsCompletion: config.hls.completion,
  mp4Completion: config.mp4.completion,
});
