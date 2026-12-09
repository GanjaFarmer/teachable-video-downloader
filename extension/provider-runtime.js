// provider-runtime.js
// Shared media-provider profile runtime (opt-in). Contract: docs/reference/media-provider-profile-contract.md
//
// Copied into a generated app ONLY when its seed names at least one profile in
// siteAdapter.providerProfiles. Loaded as a classic content script (before site-adapter.js) and
// imported by the background module (before site-adapter.js). Profiles register themselves with
// SerpProviderRuntime.register(); the generated provider site adapter calls detect() in the content
// script and resolveFormats() in the background.
//
// Profiles never decide course/creator context, never decrypt DRM and never persist signed URLs:
// toPersistable() drops the URL and keeps only a redacted origin+path plus a signed/expiry flag.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  if (root.SerpProviderRuntime && root.SerpProviderRuntime.runtimeVersion) return;

  const RUNTIME_VERSION = 1;
  const DELIVERIES = ["progressive", "hls", "dash", "unsupported-drm"];
  const KINDS = ["video+audio", "video", "audio"];
  const REASONS = Object.freeze({
    ok: "ok",
    drm: "drm-protected",
    login: "login-required",
    private: "private-or-password",
    notFound: "not-found",
    expired: "expired-signature",
    geo: "geo-blocked",
    rateLimited: "rate-limited",
    blocked: "site-blocked",
    siteError: "site-error",
    malformed: "malformed-response",
    unsupportedDelivery: "unsupported-delivery",
    unsupportedEncryption: "unsupported-encryption",
    live: "live-stream",
    network: "network-error",
    noMedia: "no-media",
    unknown: "unknown-error",
  });
  const REASON_CODES = Object.freeze(Object.values(REASONS));

  // Key systems. ClearKey is ordinary encryption (the key is delivered in the clear), not DRM.
  const KEY_SYSTEMS = Object.freeze({
    "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed": "widevine",
    "9a04f079-9840-4286-ab92-e65be0885f95": "playready",
    "94ce86fb-07ff-4f43-adb8-93d2fa968ca2": "fairplay",
    "e2719d58-a985-b3c9-781a-b030af78d30e": "clearkey",
    "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b": "clearkey",
  });
  const DRM_SYSTEMS = ["widevine", "playready", "fairplay"];

  const profiles = [];

  function str(value) {
    return value === undefined || value === null ? "" : String(value);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function safeUrl(value, base) {
    try {
      const text = str(value).replace(/\\\//g, "/").trim();
      if (!text) return "";
      return new URL(text, base || undefined).href;
    } catch {
      return "";
    }
  }

  function hostOf(value) {
    try {
      return new URL(str(value)).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  function redactUrl(value) {
    try {
      const parsed = new URL(str(value));
      if (parsed.protocol === "data:") return "data:";
      return parsed.origin + parsed.pathname;
    } catch {
      return "";
    }
  }

  function decodeBase64Url(value) {
    try {
      const normalized = str(value).replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized + "===".slice((normalized.length + 3) % 4);
      if (typeof atob === "function") return atob(padded);
      return Buffer.from(padded, "base64").toString("binary");
    } catch {
      return "";
    }
  }

  function decodeJwt(token) {
    const parts = str(token).split(".");
    if (parts.length !== 3) return null;
    try {
      return JSON.parse(decodeBase64Url(parts[1]));
    } catch {
      return null;
    }
  }

  const SIGNED_QUERY_KEYS = [
    "token", "signature", "sig", "policy", "key-pair-id", "expires", "exp", "hdnts", "hdnea",
    "x-amz-signature", "x-amz-credential", "verify", "auth", "st", "e", "md5", "s", "h", "jwt",
  ];

  // Signed/expiring indicator. Never returns the token itself.
  function signedInfo(value) {
    let parsed;
    try {
      parsed = new URL(str(value));
    } catch {
      return { signed: false, expiresAt: null };
    }
    let signed = false;
    let expiresAt = null;
    for (const [key, raw] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (SIGNED_QUERY_KEYS.includes(lower)) {
        if (["h", "s", "e", "st"].includes(lower) && raw.length < 6) continue;
        signed = true;
      }
      if (["expires", "exp", "e"].includes(lower) && /^\d{9,11}$/.test(raw)) expiresAt = Number(raw);
    }
    // Akamai-style path tokens (exp=...~acl=...~hmac=...).
    const pathToken = parsed.pathname.match(/(?:^|[/~])exp=(\d{9,11})(?:~|\/|$)/);
    if (pathToken || /[/~]hmac=[0-9a-f]{16,}/i.test(parsed.pathname)) {
      signed = true;
      if (pathToken) expiresAt = Number(pathToken[1]);
    }
    for (const segment of parsed.pathname.split("/")) {
      const payload = segment.length > 40 ? decodeJwt(segment) : null;
      if (payload) {
        signed = true;
        if (Number.isFinite(Number(payload.exp))) expiresAt = Number(payload.exp);
      }
    }
    return { signed, expiresAt };
  }

  // Short stable id for URL-only references (native profiles). Not a security hash.
  function hashString(value) {
    let hash = 5381;
    const text = str(value);
    for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
    return hash.toString(16).padStart(8, "0");
  }

  // Rewrites every URI in an HLS playlist to an absolute URL, appending a query where a provider
  // signs each request class separately (segments vs keys vs playlists).
  function rewritePlaylistUris(text, baseUrl, options = {}) {
    const withQuery = (uri, query) => {
      const absolute = safeUrl(uri, baseUrl) || uri;
      if (!query) return absolute;
      return absolute + (absolute.includes("?") ? "&" : "?") + String(query).replace(/^\?/, "");
    };
    return str(text).split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        if (/^#EXT-X-(?:KEY|SESSION-KEY):/.test(trimmed)) {
          return trimmed.replace(/URI="([^"]+)"/, (match, uri) => `URI="${/^(?:skd|data):/i.test(uri) ? uri : withQuery(uri, options.keyQuery)}"`);
        }
        if (/^#EXT-X-(?:MAP|MEDIA|I-FRAME-STREAM-INF):/.test(trimmed)) {
          return trimmed.replace(/URI="([^"]+)"/, (match, uri) => `URI="${withQuery(uri, trimmed.startsWith("#EXT-X-MAP") ? options.segmentQuery : options.playlistQuery)}"`);
        }
        return trimmed;
      }
      return withQuery(trimmed, /\.m3u8(?:[?#]|$)/i.test(trimmed) ? options.playlistQuery : options.segmentQuery);
    }).join("\n");
  }

  // EXT-X-BYTERANGE -> "#serp-br=<first>-<last>" URL fragments (inclusive byte offsets, as in a Range
  // header). The provider offscreen shim turns the fragment into a Range request. A playlist without
  // byte ranges is returned unchanged.
  const BYTE_RANGE_FRAGMENT = "serp-br";

  function byteRangeFragment(url, length, offset) {
    const clean = str(url).replace(/#.*$/, "");
    return `${clean}#${BYTE_RANGE_FRAGMENT}=${offset}-${offset + length - 1}`;
  }

  function parseByteRange(value) {
    const match = str(value).match(/^(\d+)(?:@(\d+))?$/);
    if (!match) return null;
    return { length: Number(match[1]), offset: match[2] === undefined ? null : Number(match[2]) };
  }

  function inlineByteRanges(text, baseUrl) {
    const lines = str(text).split(/\r?\n/);
    if (!lines.some((line) => /^#EXT-X-BYTERANGE:|^#EXT-X-MAP:.*BYTERANGE=/.test(line.trim()))) return str(text);
    const nextOffset = new Map();
    const output = [];
    let pending = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-MAP:")) {
        const attrs = attrList(line.slice(11));
        const range = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE) : null;
        if (attrs.URI && range) {
          const uri = safeUrl(attrs.URI, baseUrl) || attrs.URI;
          output.push(`#EXT-X-MAP:URI="${byteRangeFragment(uri, range.length, range.offset || 0)}"`);
          continue;
        }
        output.push(line);
        continue;
      }
      if (line.startsWith("#EXT-X-BYTERANGE:")) {
        pending = parseByteRange(line.slice(17));
        continue;
      }
      if (line.startsWith("#")) {
        output.push(line);
        continue;
      }
      const uri = safeUrl(line, baseUrl) || line;
      if (pending) {
        const key = uri.replace(/#.*$/, "");
        const offset = pending.offset === null ? nextOffset.get(key) || 0 : pending.offset;
        nextOffset.set(key, offset + pending.length);
        output.push(byteRangeFragment(uri, pending.length, offset));
        pending = null;
      } else {
        output.push(uri);
      }
    }
    return output.join("\n") + "\n";
  }

  // A self-contained playlist URL (all URIs absolute). Used when segment/key requests need a
  // per-request signature that the playlist itself does not carry.
  function playlistDataUrl(text) {
    const body = str(text);
    let encoded = "";
    if (typeof btoa === "function") {
      encoded = btoa(unescape(encodeURIComponent(body)));
    } else {
      encoded = Buffer.from(body, "utf8").toString("base64");
    }
    return `data:application/vnd.apple.mpegurl;base64,${encoded}`;
  }

  function attrList(text) {
    const attrs = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let match;
    while ((match = re.exec(str(text))) !== null) {
      attrs[match[1]] = match[2].replace(/^"|"$/g, "");
    }
    return attrs;
  }

  function keySystemFromKeyFormat(keyFormat, uri) {
    const format = str(keyFormat).toLowerCase();
    if (!format || format === "identity") {
      return /^skd:/i.test(str(uri)) ? "fairplay" : "";
    }
    if (format.includes("streamingkeydelivery")) return "fairplay";
    if (format.includes("playready")) return "playready";
    if (format.includes("widevine")) return "widevine";
    const uuid = format.replace(/^urn:uuid:/, "");
    return KEY_SYSTEMS[uuid] || "unknown-drm";
  }

  // HLS playlist inspection: variants, audio renditions, encryption and DRM signalling.
  function inspectHls(text, baseUrl) {
    const lines = str(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const result = {
      valid: lines[0] === "#EXTM3U",
      isMaster: false,
      variants: [],
      audioRenditions: [],
      encryption: "none",
      keySystems: [],
      drm: false,
      hasMap: false,
      hasByteRange: false,
      live: false,
      segmentCount: 0,
      durationSec: null,
    };
    let duration = 0;
    let ended = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        result.isMaster = true;
        const attrs = attrList(line.slice(18));
        const uri = lines.slice(index + 1).find((item) => !item.startsWith("#")) || "";
        const resolution = str(attrs.RESOLUTION).match(/(\d+)x(\d+)/);
        result.variants.push({
          url: safeUrl(uri, baseUrl) || uri,
          bandwidth: num(attrs["AVERAGE-BANDWIDTH"]) || num(attrs.BANDWIDTH),
          width: resolution ? Number(resolution[1]) : null,
          height: resolution ? Number(resolution[2]) : null,
          codecs: str(attrs.CODECS),
          audioGroup: str(attrs.AUDIO),
        });
      } else if (line.startsWith("#EXT-X-MEDIA:")) {
        const attrs = attrList(line.slice(13));
        if (str(attrs.TYPE).toUpperCase() === "AUDIO") {
          result.audioRenditions.push({
            groupId: str(attrs["GROUP-ID"]),
            name: str(attrs.NAME),
            language: str(attrs.LANGUAGE),
            url: attrs.URI ? safeUrl(attrs.URI, baseUrl) || attrs.URI : "",
            isDefault: str(attrs.DEFAULT).toUpperCase() === "YES",
          });
        }
      } else if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
        const attrs = attrList(line.slice(line.indexOf(":") + 1));
        const method = str(attrs.METHOD).toUpperCase();
        if (method === "NONE") continue;
        const system = keySystemFromKeyFormat(attrs.KEYFORMAT, attrs.URI);
        if (system && system !== "clearkey") {
          if (!result.keySystems.includes(system)) result.keySystems.push(system);
          result.drm = true;
          result.encryption = "drm";
        } else if (!result.drm) {
          result.encryption = method === "AES-128" ? "aes-128" : (method.startsWith("SAMPLE-AES") ? "sample-aes" : (method ? method.toLowerCase() : "unknown"));
        }
      } else if (line.startsWith("#EXT-X-MAP:")) {
        result.hasMap = true;
        if (/BYTERANGE=/.test(line)) result.hasByteRange = true;
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        result.hasByteRange = true;
      } else if (line.startsWith("#EXTINF:")) {
        result.segmentCount += 1;
        duration += Number(line.slice(8).split(",")[0]) || 0;
      } else if (line === "#EXT-X-ENDLIST") {
        ended = true;
      }
    }
    if (!result.isMaster && result.segmentCount) {
      result.live = !ended;
      result.durationSec = Math.round(duration * 1000) / 1000;
    }
    result.variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
    return result;
  }

  // DASH MPD inspection: ContentProtection signalling.
  function inspectDash(text) {
    const body = str(text);
    const result = { valid: /<MPD[\s>]/.test(body), keySystems: [], drm: false, encryption: "none" };
    const re = /<(?:[a-z]+:)?ContentProtection\b[^>]*schemeIdUri\s*=\s*"([^"]+)"/gi;
    let match;
    while ((match = re.exec(body)) !== null) {
      const uri = match[1].toLowerCase();
      if (uri === "urn:mpeg:dash:mp4protection:2011") {
        if (result.encryption === "none") result.encryption = "cenc";
        continue;
      }
      const system = KEY_SYSTEMS[uri.replace(/^urn:uuid:/, "")] || "unknown-drm";
      if (!result.keySystems.includes(system)) result.keySystems.push(system);
      if (system === "clearkey") {
        if (!result.drm) result.encryption = "clear-key";
      } else {
        result.drm = true;
        result.encryption = "drm";
      }
    }
    return result;
  }

  const LICENCE_URL_PATTERNS = [
    /widevine/i,
    /playready/i,
    /fairplay/i,
    /\/(?:drm|license|licence)(?:[/?#]|$)/i,
    /\blicen[sc]e[-_]?(?:server|proxy|url)?\b/i,
    /drmtoday\.com/i,
    /\.ezdrm\.com/i,
    /axprod\.net/i,
    /buydrm\.com/i,
    /keyos\.com/i,
    /\/eme\//i,
  ];

  // An EME licence request observed on the page (performance/webRequest URL) means real DRM.
  function isLicenceRequestUrl(value) {
    const url = str(value);
    if (!/^https?:/i.test(url)) return false;
    if (/\.(?:js|css|png|jpe?g|svg|woff2?|html?)(?:[?#]|$)/i.test(url)) return false;
    return LICENCE_URL_PATTERNS.some((pattern) => pattern.test(url));
  }

  function classifyDrmEvidence(evidence = {}) {
    const systems = [];
    const add = (system) => {
      if (system && DRM_SYSTEMS.includes(system) && !systems.includes(system)) systems.push(system);
    };
    for (const system of evidence.keySystems || []) {
      const lower = str(system).toLowerCase();
      if (lower.includes("widevine")) add("widevine");
      else if (lower.includes("playready")) add("playready");
      else if (lower.includes("fairplay") || lower.includes("streamingkeydelivery")) add("fairplay");
    }
    if (evidence.hlsText) for (const system of inspectHls(evidence.hlsText).keySystems) add(system === "unknown-drm" ? "widevine" : system);
    if (evidence.dashText) for (const system of inspectDash(evidence.dashText).keySystems) add(system === "unknown-drm" ? "widevine" : system);
    const licenceRequests = (evidence.requestUrls || []).filter(isLicenceRequestUrl);
    if (licenceRequests.length && !systems.length) systems.push("eme-licence-request");
    return { drm: systems.length > 0, systems, licenceRequestCount: licenceRequests.length };
  }

  // HTTP refusals: a sign-in request is only reported when the site says so (401, a login page or a
  // redirect to one). Bot-protection challenges (Cloudflare "Just a moment...", Akamai, DataDome,
  // PerimeterX, Incapsula), a bare 403, 5xx and network failures are not a missing login.
  const CHALLENGE_PAGE = /just a moment\.\.\.|cf-chl|cf_chl|challenge-platform|attention required! \| cloudflare|enable javascript and cookies to continue|checking (?:your browser|if the site connection is secure)|captcha|you have been blocked|datadome|perimeterx|px-captcha|incapsula|_incap_|sucuri website firewall|errors\.edgesuite\.net|unusual traffic|automated (?:queries|requests)|bot (?:detection|protection)/;
  const BLOCK_WORDS = /access denied|request (?:was )?blocked|forbidden by (?:waf|firewall)|cloudflare/;
  // The platform's own access answers: login walls, and subscriber/member-only refusals (Twitch usher
  // "vod_manifest_restricted").
  const LOGIN_SIGNAL = /log ?in|sign ?in|unauthori[sz]ed|not (?:logged|signed) in|authentication required|session (?:has )?expired|subscri(?:ber|ption)s?[ -]only|subscription required|members?[ -]only|manifest_restricted|not entitled/;
  const LOGIN_URL = /\/(?:log-?in|sign-?in|signin|sign_in|login|auth|authenticate|sso|oauth2?|account\/login|users\/sign_in)(?:[/?#.]|$)/;

  function isBlockPage(evidence = {}) {
    const headers = evidence.headers || {};
    const mitigated = str(typeof headers.get === "function" ? headers.get("cf-mitigated") : headers["cf-mitigated"]).toLowerCase();
    if (evidence.challenge || mitigated === "challenge") return true;
    return CHALLENGE_PAGE.test(`${str(evidence.message)} ${str(evidence.body).slice(0, 4000)}`.toLowerCase());
  }

  function isLoginUrl(url) {
    const href = safeUrl(url);
    if (!href) return false;
    try {
      return LOGIN_URL.test(new URL(href).pathname.toLowerCase());
    } catch {
      return false;
    }
  }

  // evidence: { status, message, body (response text), url (final response URL), headers, challenge,
  // forbiddenMeansLogin (the caller knows a bare 403 on this endpoint means no access for this account) }
  function classifyHttpFailure(evidence = {}) {
    const status = Number(evidence.status || evidence.httpStatus || 0);
    if (!status) return "";
    const text = `${str(evidence.message)} ${str(evidence.body).slice(0, 4000)}`.toLowerCase();
    if (status === 429) return REASONS.rateLimited;
    if ((status === 401 || status === 403 || status >= 500) && isBlockPage(evidence)) return REASONS.blocked;
    if (status === 401) return REASONS.login;
    if (status === 403) {
      if (isLoginUrl(evidence.url) || LOGIN_SIGNAL.test(text)) return REASONS.login;
      if (/referr?er|domain/.test(text)) return REASONS.private;
      if (/password|private/.test(text)) return REASONS.private;
      if (BLOCK_WORDS.test(text)) return REASONS.blocked;
      return evidence.forbiddenMeansLogin ? REASONS.login : REASONS.blocked;
    }
    if (status >= 500) return REASONS.siteError;
    return "";
  }

  function classifyFailure(evidence = {}) {
    if (evidence && evidence.reason && REASON_CODES.includes(evidence.reason)) return evidence.reason;
    const status = Number(evidence.status || evidence.httpStatus || 0);
    const message = str(evidence.message || (evidence instanceof Error ? evidence.message : "") || evidence.error).toLowerCase();
    if (evidence.drm || /\bdrm\b|widevine|playready|fairplay|key ?system/.test(message)) return REASONS.drm;
    if (status === 429 || status === 401 || status === 403 || status >= 500) return classifyHttpFailure(evidence);
    if (/login|sign ?in|unauthori[sz]ed/.test(message)) return REASONS.login;
    if (/password|private/.test(message)) return REASONS.private;
    if (status === 404 || status === 410 || /not found|does not exist|deleted/.test(message)) return REASONS.notFound;
    if (/expired|signature/.test(message)) return REASONS.expired;
    if (status === 451 || /geo|region|country/.test(message)) return REASONS.geo;
    if (/rate ?limit|too many/.test(message)) return REASONS.rateLimited;
    if (/json|parse|unexpected token|malformed|invalid response/.test(message)) return REASONS.malformed;
    if (/live/.test(message)) return REASONS.live;
    if (/network|failed to fetch|timeout|abort/.test(message)) return REASONS.network;
    if (/no media|no formats|no playable/.test(message)) return REASONS.noMedia;
    return REASONS.unknown;
  }

  function providerError(reason, message, extra = {}) {
    const error = new Error(message || reason);
    error.reason = reason;
    Object.assign(error, extra);
    return error;
  }

  // One normalized provider asset. Fixed key order keeps results deterministic.
  function normalizeAsset(profile, ref = {}, raw = {}) {
    const url = str(raw.url);
    const delivery = DELIVERIES.includes(raw.delivery) ? raw.delivery : (/\.m3u8(?:[?#]|$)/i.test(url) ? "hls" : (/\.mpd(?:[?#]|$)/i.test(url) ? "dash" : "progressive"));
    const signed = raw.signed !== undefined ? { signed: Boolean(raw.signed), expiresAt: num(raw.expiresAt) } : signedInfo(url);
    const drm = delivery === "unsupported-drm" || raw.encryption === "drm";
    let downloadable = raw.downloadable !== undefined ? Boolean(raw.downloadable) : Boolean(url) && !drm;
    let reason = str(raw.reason) || (drm ? REASONS.drm : (downloadable ? REASONS.ok : REASONS.unknown));
    if (drm) {
      downloadable = false;
      reason = REASONS.drm;
    }
    const requirements = raw.requirements || {};
    return {
      profile: profile.id,
      provider: profile.provider,
      profileVersion: profile.version,
      pageUrl: redactUrl(ref.pageUrl),
      embedUrl: redactUrl(raw.embedUrl || ref.embedUrl),
      mediaId: str(raw.mediaId || ref.mediaId),
      title: str(raw.title || ref.title),
      kind: KINDS.includes(raw.kind) ? raw.kind : "video+audio",
      delivery: drm ? "unsupported-drm" : delivery,
      quality: str(raw.quality) || (num(raw.height) ? `${num(raw.height)}p` : "auto"),
      width: num(raw.width),
      height: num(raw.height),
      bitrate: num(raw.bitrate),
      durationSec: num(raw.durationSec),
      mimeType: str(raw.mimeType) || (delivery === "hls" ? "application/vnd.apple.mpegurl" : (delivery === "dash" ? "application/dash+xml" : "video/mp4")),
      componentGroup: str(raw.componentGroup),
      audioGroup: str(raw.audioGroup),
      encryption: drm ? "drm" : (str(raw.encryption) || "none"),
      requirements: {
        cookies: Boolean(requirements.cookies),
        referer: Boolean(requirements.referer),
        origin: Boolean(requirements.origin),
        range: Boolean(requirements.range),
        pageContext: Boolean(requirements.pageContext),
      },
      signed: signed.signed,
      expiresAt: signed.expiresAt,
      downloadable,
      reason,
      url: downloadable || delivery !== "unsupported-drm" ? url : "",
      refererUrl: str(raw.refererUrl),
    };
  }

  // Asset without its URL (never persist signed URLs): safe for reports, fixtures and logs.
  function toPersistable(asset = {}) {
    const output = { ...asset, urlRedacted: redactUrl(asset.url) };
    delete output.url;
    delete output.refererUrl;
    return output;
  }

  const DELIVERY_RANK = { progressive: 0, hls: 1, dash: 2, "unsupported-drm": 3 };

  function sortAssets(assets = []) {
    return assets.slice().sort((a, b) =>
      Number(b.downloadable) - Number(a.downloadable) ||
      (DELIVERY_RANK[a.delivery] ?? 9) - (DELIVERY_RANK[b.delivery] ?? 9) ||
      (b.height || 0) - (a.height || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0) ||
      str(a.quality).localeCompare(str(b.quality)) ||
      str(a.url).localeCompare(str(b.url)));
  }

  // Normalized asset -> background format consumed by the generated background/popup.
  function assetToFormat(asset = {}) {
    if (!asset.downloadable || !asset.url) return null;
    if (asset.delivery !== "progressive" && asset.delivery !== "hls") return null;
    const isHls = asset.delivery === "hls";
    const ext = isHls ? "m3u8" : (/webm/i.test(asset.mimeType) ? "webm" : "mp4");
    const height = asset.height || null;
    const label = height ? `${height}p` : (isHls ? "Best (HLS)" : asset.quality || "Original");
    return {
      url: asset.url,
      ext,
      format_type: isHls ? "hls" : "mp4",
      protocol: isHls ? "m3u8_native" : "https",
      format_id: `${asset.provider}-${isHls ? "hls" : "mp4"}-${height || asset.quality || "auto"}`,
      quality: label,
      height,
      width: asset.width || null,
      tbr: asset.bitrate ? Math.round(asset.bitrate / 1000) : null,
      duration: asset.durationSec || null,
      source: asset.profile,
      providerProfile: asset.profile,
      providerMediaId: asset.mediaId,
      heightFromUrl: false,
      ...(asset.refererUrl ? { refererUrl: asset.refererUrl, requiresReferer: true } : {}),
      ...(!isHls && asset.requirements && (asset.requirements.referer || asset.requirements.origin) ? { useDownloadHeaderRules: true } : {}),
      ...(isHls ? { forceOffscreenHls: true } : {}),
      ...(asset.requirements && asset.requirements.range ? { requiresRangeRequest: true } : {}),
    };
  }

  function validateProfile(profile) {
    if (!profile || typeof profile !== "object") throw new Error("Provider profile must be an object");
    if (!/^[a-z0-9][a-z0-9-]*-v\d+$/.test(str(profile.id))) throw new Error(`Invalid provider profile id: ${profile.id}`);
    if (!str(profile.provider)) throw new Error(`Provider profile ${profile.id} needs a provider name`);
    if (!Number.isInteger(profile.version) || profile.version < 1) throw new Error(`Provider profile ${profile.id} needs an integer version`);
    if (typeof profile.detect !== "function") throw new Error(`Provider profile ${profile.id} needs detect()`);
    if (typeof profile.resolve !== "function") throw new Error(`Provider profile ${profile.id} needs resolve()`);
  }

  function register(profile) {
    validateProfile(profile);
    if (profiles.some((item) => item.id === profile.id)) throw new Error(`Duplicate provider profile: ${profile.id}`);
    profiles.push(profile);
    return profile;
  }

  function list() {
    return profiles.map((profile) => ({ id: profile.id, provider: profile.provider, version: profile.version }));
  }

  function get(id) {
    return profiles.find((profile) => profile.id === id) || null;
  }

  // URLs visible to the page: location, frames, media elements, links, provider URLs in scripts and
  // performance entries. Content-script safe (no main-world access).
  function collectPageUrls(context = {}) {
    const urls = [];
    const add = (value, base) => {
      const absolute = safeUrl(value, base);
      if (absolute && /^https?:/i.test(absolute) && !urls.includes(absolute)) urls.push(absolute);
    };
    const doc = context.document;
    const loc = context.location;
    const base = loc && loc.href;
    if (base) add(base);
    for (const value of context.urls || []) add(value, base);
    if (doc && doc.querySelectorAll) {
      try {
        doc.querySelectorAll("iframe[src], iframe[data-src], embed[src], video[src], source[src], a[href], link[href][rel~='alternate'], meta[content], [data-src], [data-video-id], [data-uuid]").forEach((node) => {
          for (const attr of ["src", "data-src", "href", "content"]) {
            const value = node.getAttribute && node.getAttribute(attr);
            if (value && /^(?:https?:)?\/\/|^\//.test(value)) add(value, base);
          }
        });
      } catch {}
      try {
        const html = (doc.documentElement && doc.documentElement.innerHTML) || "";
        const re = /https?:\\?\/\\?\/[^"'\s<>]+/g;
        let match;
        let count = 0;
        while ((match = re.exec(html)) !== null && count < 4000) {
          count += 1;
          add(match[0].replace(/\\\//g, "/").replace(/&amp;/g, "&"), base);
        }
      } catch {}
    }
    const perf = context.performance || (typeof performance !== "undefined" ? performance : null);
    if (perf && perf.getEntriesByType) {
      try {
        for (const entry of perf.getEntriesByType("resource")) add(entry.name, base);
      } catch {}
    }
    return urls;
  }

  function requestedUrls(perfSource) {
    const perf = perfSource || (typeof performance !== "undefined" ? performance : null);
    if (!perf || !perf.getEntriesByType) return [];
    try {
      return perf.getEntriesByType("resource").map((entry) => str(entry.name)).filter(Boolean);
    } catch {
      return [];
    }
  }

  function refKey(ref) {
    return `${ref.profile}:${ref.mediaId}`;
  }

  // detect(page/context) -> provider references, in profile order then page order.
  function detect(context = {}, selectedIds = null) {
    const urls = Array.isArray(context.pageUrls) ? context.pageUrls : collectPageUrls(context);
    const pageUrl = str(context.pageUrl || (context.location && context.location.href) || urls[0] || "");
    const refs = [];
    for (const profile of profiles) {
      if (selectedIds && !selectedIds.includes(profile.id)) continue;
      let found = [];
      try {
        found = profile.detect({ urls, pageUrl, document: context.document || null, helpers: api }) || [];
      } catch {
        found = [];
      }
      for (const item of found) {
        if (!item || !str(item.mediaId)) continue;
        const ref = {
          profile: profile.id,
          provider: profile.provider,
          profileVersion: profile.version,
          mediaId: str(item.mediaId),
          embedUrl: str(item.embedUrl),
          pageUrl: str(item.pageUrl || pageUrl),
          title: str(item.title),
          data: item.data && typeof item.data === "object" ? item.data : {},
        };
        if (!refs.some((existing) => refKey(existing) === refKey(ref))) refs.push(ref);
      }
    }
    return refs;
  }

  // Temporary Referer/Origin for background fetches (service workers cannot set these headers).
  let headerRuleSeq = 0;
  async function withRequestHeaders(url, headers, task) {
    const dnr = root.chrome && root.chrome.declarativeNetRequest;
    const entries = Object.entries(headers || {}).filter(([, value]) => value);
    if (!dnr || !dnr.updateSessionRules || !entries.length) return task();
    const host = hostOf(url);
    if (!host) return task();
    headerRuleSeq = (headerRuleSeq + 1) % 5000;
    const id = 7300000 + headerRuleSeq;
    const rule = {
      id,
      priority: 3,
      action: {
        type: "modifyHeaders",
        requestHeaders: entries.map(([header, value]) => ({ header, operation: "set", value: str(value) })),
      },
      condition: {
        requestDomains: [host],
        tabIds: [-1],
        resourceTypes: ["xmlhttprequest", "other"],
      },
    };
    try {
      await dnr.updateSessionRules({ removeRuleIds: [id], addRules: [rule] });
    } catch {
      return task();
    }
    try {
      return await task();
    } finally {
      try { await dnr.updateSessionRules({ removeRuleIds: [id] }); } catch {}
    }
  }

  async function fetchResponse(url, options = {}) {
    const headers = {};
    if (options.referer) headers.Referer = options.referer;
    if (options.origin) headers.Origin = options.origin;
    const fetchImpl = options.fetch || root.fetch;
    const init = {
      method: options.method || "GET",
      credentials: options.credentials || "omit",
      cache: "no-store",
      // Referer/Origin are forbidden request headers in browsers (dropped silently there; the session
      // rule above sets them). Outside a browser (tests, Node probes) they are sent as given.
      headers: { ...headers, ...(options.headers || {}) },
      ...(options.body !== undefined ? { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) } : {}),
    };
    const run = () => fetchImpl(url, init);
    const response = Object.keys(headers).length ? await withRequestHeaders(url, headers, run) : await run();
    return response;
  }

  function decodeDataUrl(url) {
    const match = str(url).match(/^data:[^,]*?(;base64)?,(.*)$/s);
    if (!match) return null;
    if (!match[1]) return decodeURIComponent(match[2]);
    if (typeof atob === "function") return decodeURIComponent(escape(atob(match[2])));
    return Buffer.from(match[2], "base64").toString("utf8");
  }

  async function fetchText(url, options = {}) {
    if (/^data:/i.test(str(url))) return decodeDataUrl(url);
    const response = await fetchResponse(url, options);
    const text = await response.text();
    if (!response.ok) {
      const evidence = { status: response.status, body: text.slice(0, 4000), url: response.url || "", headers: response.headers, forbiddenMeansLogin: Boolean(options.forbiddenMeansLogin) };
      const reason = classifyFailure(evidence);
      throw providerError(reason, `HTTP ${response.status} for ${redactUrl(url)}`, { status: response.status, challenge: reason === REASONS.blocked && isBlockPage(evidence) });
    }
    return text;
  }

  async function fetchJson(url, options = {}) {
    const text = await fetchText(url, { ...options, headers: { Accept: "application/json", ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) } });
    try {
      return JSON.parse(text);
    } catch {
      throw providerError(REASONS.malformed, `Malformed JSON from ${redactUrl(url)}`);
    }
  }

  function helpersFor(ctx = {}) {
    const fetchOverride = ctx.fetch || null;
    return {
      ...api,
      fetchText: (url, options = {}) => fetchText(url, { ...options, ...(fetchOverride ? { fetch: fetchOverride } : {}) }),
      fetchJson: (url, options = {}) => fetchJson(url, { ...options, ...(fetchOverride ? { fetch: fetchOverride } : {}) }),
      fetchResponse: (url, options = {}) => fetchResponse(url, { ...options, ...(fetchOverride ? { fetch: fetchOverride } : {}) }),
    };
  }

  // Self-contained copy of an HLS stream: the master and the chosen media playlists become data: URLs
  // with absolute (and byte-range-tagged) URIs. Used when the playlists need a Referer/Origin the
  // background playlist fetch cannot send, or carry per-request signatures or EXT-X-BYTERANGE.
  async function inlineHls(url, text, helpers, options = {}) {
    const fetchOptions = { referer: options.referer || "" };
    const mediaToData = (mediaText, mediaUrl) => playlistDataUrl(inlineByteRanges(rewritePlaylistUris(mediaText, mediaUrl, options.queries || {}), mediaUrl));
    const info = inspectHls(text, url);
    if (!info.isMaster) return { url: mediaToData(text, url), info };
    const lines = str(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const wanted = info.variants.slice(0, Math.max(1, options.maxVariants || 4)).map((variant) => variant.url);
    const audioUrls = new Map();
    const output = [];
    let firstVariantText = "";
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.startsWith("#EXT-X-MEDIA:")) {
        const attrs = attrList(line.slice(13));
        if (attrs.URI && str(attrs.TYPE).toUpperCase() === "AUDIO") {
          const audioUrl = safeUrl(attrs.URI, url) || attrs.URI;
          if (!audioUrls.has(audioUrl)) {
            const audioText = await helpers.fetchText(audioUrl, fetchOptions);
            audioUrls.set(audioUrl, mediaToData(audioText, audioUrl));
          }
          output.push(line.replace(/URI="[^"]+"/, `URI="${audioUrls.get(audioUrl)}"`));
        } else if (!attrs.URI) {
          output.push(line);
        }
        continue;
      }
      if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) continue;
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const uri = lines.slice(index + 1).find((item) => !item.startsWith("#")) || "";
        const variantUrl = safeUrl(uri, url) || uri;
        if (wanted.includes(variantUrl)) {
          const variantText = await helpers.fetchText(variantUrl, fetchOptions);
          if (!firstVariantText) firstVariantText = variantText;
          output.push(line, mediaToData(variantText, variantUrl));
        }
        continue;
      }
      if (line.startsWith("#")) output.push(line);
    }
    return { url: playlistDataUrl(output.join("\n") + "\n"), info, firstVariantText };
  }

  // HLS assets: inspect the playlist for DRM signalling and encryption, and expose the master's
  // variants as separate quality assets (master first as "best").
  async function expandHlsAsset(profile, ref, raw, helpers, options = {}) {
    let text = "";
    try {
      text = await helpers.fetchText(raw.url, { referer: raw.refererUrl || "" });
    } catch (error) {
      return [normalizeAsset(profile, ref, { ...raw, downloadable: false, reason: classifyFailure(error) })];
    }
    const info = inspectHls(text, raw.url);
    if (!info.valid) return [normalizeAsset(profile, ref, { ...raw, downloadable: false, reason: REASONS.malformed })];
    let encryption = info.encryption;
    let drm = info.drm;
    let live = info.live;
    let byteRange = info.hasByteRange;
    if (info.isMaster && info.variants[0] && info.variants[0].url && !drm) {
      try {
        const variantText = await helpers.fetchText(info.variants[0].url, { referer: raw.refererUrl || "" });
        const variant = inspectHls(variantText, info.variants[0].url);
        if (variant.drm) drm = true;
        if (variant.encryption !== "none") encryption = variant.encryption;
        if (variant.hasByteRange) byteRange = true;
        live = variant.live;
        if (!raw.durationSec && variant.durationSec) raw = { ...raw, durationSec: variant.durationSec };
      } catch {}
    }
    if (drm) return [normalizeAsset(profile, ref, { ...raw, delivery: "unsupported-drm", encryption: "drm" })];
    const encryptionOk = encryption === "none" || encryption === "aes-128";
    const base = {
      ...raw,
      delivery: "hls",
      encryption,
      downloadable: raw.downloadable !== false && encryptionOk && !live,
      reason: live ? REASONS.live : (encryptionOk ? REASONS.ok : REASONS.unsupportedEncryption),
    };
    const best = info.isMaster ? info.variants[0] || {} : {};
    const bestFields = info.isMaster ? {
      quality: best.height ? `${best.height}p` : "auto",
      height: best.height,
      width: best.width,
      bitrate: best.bandwidth,
      audioGroup: best.audioGroup,
      componentGroup: info.audioRenditions.length ? "hls-demuxed-audio" : "",
    } : { durationSec: base.durationSec || info.durationSec };
    const alreadyInline = /^data:/i.test(str(raw.url));
    if (!alreadyInline && base.downloadable && (raw.inlinePlaylist || byteRange)) {
      try {
        const inlined = await inlineHls(raw.url, text, helpers, { referer: raw.refererUrl || "", maxVariants: options.maxInlineVariants || 3 });
        return [normalizeAsset(profile, ref, { ...base, ...bestFields, url: inlined.url, signed: signedInfo(raw.url).signed || Boolean(raw.signed), byteRange })];
      } catch (error) {
        return [normalizeAsset(profile, ref, { ...base, downloadable: false, reason: classifyFailure(error) })];
      }
    }
    const assets = [normalizeAsset(profile, ref, { ...base, ...bestFields })];
    if (!info.isMaster) return assets;
    if (options.expandVariants === false) return assets;
    const seen = new Set([best.height || 0]);
    for (const variant of info.variants.slice(1)) {
      if (!variant.url || !variant.height || seen.has(variant.height)) continue;
      seen.add(variant.height);
      if (info.audioRenditions.length && variant.audioGroup) continue; // demuxed audio needs the master
      assets.push(normalizeAsset(profile, ref, {
        ...base,
        url: variant.url,
        quality: `${variant.height}p`,
        height: variant.height,
        width: variant.width,
        bitrate: variant.bandwidth,
      }));
    }
    return assets;
  }

  // resolve(reference, authorized context) -> { assets, reason }
  async function resolve(ref, ctx = {}) {
    const profile = get(ref && ref.profile);
    if (!profile) return { assets: [], reason: REASONS.unknown, error: `Unknown provider profile: ${ref && ref.profile}` };
    const helpers = helpersFor(ctx);
    let rawAssets = [];
    try {
      rawAssets = (await profile.resolve(ref, helpers, ctx)) || [];
    } catch (error) {
      const reason = profile.classifyFailure ? profile.classifyFailure(error) || classifyFailure(error) : classifyFailure(error);
      return { assets: [], reason, error: str(error && error.message) };
    }
    const assets = [];
    for (const raw of rawAssets) {
      if (!raw) continue;
      const delivery = raw.delivery || (/\.m3u8(?:[?#]|$)/i.test(str(raw.url)) ? "hls" : "");
      if (delivery === "hls" && raw.url && ctx.inspectManifests !== false && profile.inspectManifests !== false) {
        assets.push(...(await expandHlsAsset(profile, ref, raw, helpers, { expandVariants: profile.expandHlsVariants !== false })));
      } else {
        assets.push(normalizeAsset(profile, ref, raw));
      }
    }
    const sorted = sortAssets(assets);
    const reason = sorted.some((asset) => asset.downloadable)
      ? REASONS.ok
      : (sorted.find((asset) => asset.reason && asset.reason !== REASONS.ok) || {}).reason || REASONS.noMedia;
    return { assets: sorted, reason };
  }

  // prepareDownload(asset) -> download plan (the background format plus its requirements).
  function prepareDownload(asset = {}) {
    const format = assetToFormat(asset);
    if (!format) return { ok: false, reason: asset.reason || REASONS.unsupportedDelivery };
    return {
      ok: true,
      format,
      strategy: asset.delivery === "hls" ? "offscreen-hls" : "chrome-download",
      requirements: { ...(asset.requirements || {}) },
    };
  }

  async function resolveFormats(refs = [], ctx = {}) {
    const assets = [];
    const reasons = [];
    for (const ref of refs.slice(0, 8)) {
      const result = await resolve(ref, ctx);
      assets.push(...result.assets);
      reasons.push({ profile: ref.profile, mediaId: ref.mediaId, reason: result.reason });
    }
    const evidence = classifyDrmEvidence({ requestUrls: ctx.requestUrls || [] });
    const formats = [];
    for (const asset of assets) {
      const plan = prepareDownload(asset);
      if (plan.ok && !formats.some((format) => format.url === plan.format.url)) formats.push(plan.format);
    }
    const drm = assets.some((asset) => asset.reason === REASONS.drm) || (evidence.drm && !formats.length);
    return {
      formats,
      assets: assets.map(toPersistable),
      reasons,
      drm,
      reason: formats.length ? REASONS.ok : (drm ? REASONS.drm : ((reasons.find((item) => item.reason !== REASONS.ok) || {}).reason || REASONS.noMedia)),
    };
  }

  const REASON_MESSAGES = {
    "drm-protected": "This video uses DRM (Widevine, FairPlay or PlayReady). Downloading DRM-protected video is not supported.",
    "login-required": "This video needs you to be signed in on the video host.",
    "site-blocked": "This site blocked the request. Reload the page and try again; if it keeps happening, contact support.",
    "rate-limited": "This site is limiting requests right now. Wait a minute, reload the page and try again.",
    "site-error": "This site answered with a server error. Reload the page and try again; if it keeps happening, contact support.",
    "network-error": "The video host could not be reached. Check your connection, reload the page and try again.",
    "private-or-password": "This video is private, password-protected or restricted to another site.",
    "not-found": "The video could not be found on the video host.",
    "expired-signature": "The video link expired. Reload the page and try again.",
    "live-stream": "Live streams are not supported.",
    "unsupported-encryption": "This video uses an encryption mode the downloader does not support yet.",
    "unsupported-delivery": "This video is only offered in a format the downloader does not support yet.",
  };

  function reasonMessage(reason) {
    return REASON_MESSAGES[reason] || "No downloadable video was found for this player.";
  }

  // Site adapter for provider apps (generated site-adapter.js calls this with the selected ids).
  function createSiteAdapter(options = {}) {
    const selected = Array.isArray(options.profiles) ? options.profiles.slice() : null;
    return {
      version: "provider-1",
      providerProfiles: selected || [],

      extractVideoInfo({ defaults = {}, document: doc, location: loc } = {}) {
        const pageUrls = collectPageUrls({ document: doc, location: loc });
        const refs = detect({ pageUrls, pageUrl: loc && loc.href, document: doc }, selected);
        // Only real requests (performance entries) count as licence evidence; links and markup do not.
        const licenceRequests = requestedUrls().filter(isLicenceRequestUrl).map(redactUrl).slice(0, 5);
        if (!refs.length) return licenceRequests.length ? { providerLicenceRequests: licenceRequests } : defaults;
        const first = refs[0];
        return {
          id: first.mediaId,
          display_id: first.mediaId,
          title: first.title || defaults.title,
          playerUrl: first.embedUrl || defaults.playerUrl || "",
          embed_url: first.embedUrl || defaults.embed_url || "",
          providerRefs: refs,
          providerLicenceRequests: licenceRequests,
          method: "provider-profile",
        };
      },

      async getVideoFormats({ videoInfo = {}, defaultGetVideoFormats } = {}) {
        let refs = Array.isArray(videoInfo.providerRefs) ? videoInfo.providerRefs : [];
        if (!refs.length) {
          refs = detect({ pageUrls: [videoInfo.url, videoInfo.webpage_url, videoInfo.playerUrl, videoInfo.embed_url].filter(Boolean), pageUrl: videoInfo.url || "" }, selected);
        }
        const licenceRequests = Array.isArray(videoInfo.providerLicenceRequests) ? videoInfo.providerLicenceRequests : [];
        const result = refs.length
          ? await resolveFormats(refs, { requestUrls: licenceRequests })
          : { formats: [], assets: [], reasons: [], drm: false, reason: REASONS.noMedia };
        if (result.formats.length) {
          return { formats: result.formats, providerAssets: result.assets, providerReasons: result.reasons };
        }
        if (result.drm) {
          return { formats: [], error: reasonMessage(REASONS.drm), reason: REASONS.drm, providerAssets: result.assets };
        }
        // No provider media: the generic page-media path, then (only if that finds nothing either) the
        // licence-request evidence.
        const fallback = typeof defaultGetVideoFormats === "function" ? await defaultGetVideoFormats(videoInfo) : { formats: [] };
        const fallbackFormats = (fallback && fallback.formats) || [];
        if (fallbackFormats.length) return { ...fallback, providerReasons: result.reasons };
        const reason = !refs.length && licenceRequests.length ? REASONS.drm : result.reason;
        return { formats: [], error: reasonMessage(reason), reason, providerReasons: result.reasons };
      },

      async prepareDownload({ videoInfo, selectedFormat } = {}) {
        return { videoInfo, selectedFormat };
      },
    };
  }

  const api = {
    runtimeVersion: RUNTIME_VERSION,
    DELIVERIES,
    KINDS,
    REASONS,
    REASON_CODES,
    KEY_SYSTEMS,
    register,
    list,
    get,
    detect,
    resolve,
    resolveFormats,
    prepareDownload,
    classifyFailure,
    classifyHttpFailure,
    isBlockPage,
    classifyDrmEvidence,
    collectPageUrls,
    requestedUrls,
    createSiteAdapter,
    normalizeAsset,
    toPersistable,
    sortAssets,
    assetToFormat,
    inspectHls,
    inspectDash,
    inlineByteRanges,
    inlineHls,
    isLicenceRequestUrl,
    signedInfo,
    hashString,
    rewritePlaylistUris,
    playlistDataUrl,
    redactUrl,
    safeUrl,
    hostOf,
    decodeJwt,
    decodeBase64Url,
    providerError,
    reasonMessage,
    withRequestHeaders,
  };

  root.SerpProviderRuntime = api;
})();
