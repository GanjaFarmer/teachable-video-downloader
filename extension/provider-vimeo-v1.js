// provider profile: vimeo-v1
// Contract: docs/reference/media-provider-profile-contract.md
// Vimeo. https://player.vimeo.com/video/<id>/config[?h=<hash>] lists progressive MP4 files (when the
// owner allows them) and HLS/DASH CDNs. Vimeo serves many videos only with Widevine/PlayReady (DASH) and
// FairPlay (HLS SAMPLE-AES, KEYFORMAT com.apple.streamingkeydelivery); the runtime's playlist
// inspection reports those as drm-protected. Domain-restricted embeds need the embedding page as
// referer; private videos need the viewer's Vimeo session (credentials: include).
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const R = root.SerpProviderRuntime;
  if (!R) return;

  const PATTERNS = [
    /^https?:\/\/player\.vimeo\.com\/video\/(\d{5,})(?:\/config)?(?:[^?#]*)?(?:\?([^#]*))?/i,
    /^https?:\/\/(?:www\.)?vimeo\.com\/(?:channels\/[^/?#]+\/|groups\/[^/?#]+\/videos\/|showcase\/\d+\/video\/|album\/\d+\/video\/|video\/)?(\d{5,})(?:\/([0-9a-f]{6,}))?(?:[/?#]|$)(?:[^?#]*\?([^#]*))?/i,
  ];

  function hashFrom(query) {
    try {
      return new URLSearchParams(query || "").get("h") || "";
    } catch {
      return "";
    }
  }

  // The player page embeds its config inline (window.playerConfig = {...}); reading it avoids a second
  // /config request, which Vimeo answers with 403 for many public videos outside the player frame.
  function inlinePlayerConfig(doc) {
    if (!doc || typeof doc.querySelectorAll !== "function") return null;
    for (const script of Array.from(doc.querySelectorAll("script:not([src])"))) {
      const text = String(script.textContent || "");
      const marker = text.indexOf("playerConfig");
      if (marker < 0) continue;
      const start = text.indexOf("{", marker);
      if (start < 0) continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            try {
              const parsed = JSON.parse(text.slice(start, i + 1));
              if (parsed && parsed.request && parsed.video) return parsed;
            } catch {}
            break;
          }
        }
      }
    }
    return null;
  }

  function errorReason(message, helpers) {
    const text = String(message || "").toLowerCase();
    if (/password/.test(text)) return helpers.REASONS.private;
    if (/private|not allowed|privacy|embed/.test(text)) return helpers.REASONS.private;
    if (/log ?in|sign ?in/.test(text)) return helpers.REASONS.login;
    if (/not found|does not exist|deleted/.test(text)) return helpers.REASONS.notFound;
    return helpers.REASONS.unknown;
  }

  R.register({
    id: "vimeo-v1",
    provider: "vimeo",
    version: 1,
    detect({ urls, pageUrl, document: doc }) {
      const refs = [];
      const inline = /^https?:\/\/player\.vimeo\.com\/video\/\d+/i.test(String(pageUrl || "")) ? inlinePlayerConfig(doc) : null;
      if (inline && inline.video && inline.video.id) {
        const id = String(inline.video.id);
        refs.push({ mediaId: id, embedUrl: `https://player.vimeo.com/video/${id}`, pageUrl, data: { hash: "", inlineConfig: inline } });
      }
      for (const url of urls) {
        let match = url.match(PATTERNS[0]);
        let hash = "";
        if (match) {
          hash = hashFrom(match[2]);
        } else {
          match = url.match(PATTERNS[1]);
          if (match) hash = match[2] || hashFrom(match[3]);
        }
        if (!match) continue;
        const id = match[1];
        const existing = refs.find((ref) => ref.mediaId === id);
        if (existing) {
          if (hash && !existing.data.hash) existing.data.hash = hash;
          continue;
        }
        refs.push({ mediaId: id, embedUrl: `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ""}`, pageUrl, data: { hash } });
      }
      return refs;
    },
    async resolve(ref, helpers) {
      const hash = ref.data && ref.data.hash ? `?h=${encodeURIComponent(ref.data.hash)}` : "";
      const pageHost = R.hostOf(ref.pageUrl);
      const referer = pageHost && !/(?:^|\.)vimeo\.com$/i.test(pageHost) ? ref.pageUrl : "https://player.vimeo.com/";
      let config = ref.data && ref.data.inlineConfig ? ref.data.inlineConfig : null;
      if (!config) try {
        config = await helpers.fetchJson(`https://player.vimeo.com/video/${ref.mediaId}/config${hash}`, { referer, credentials: "include" });
      } catch (error) {
        if (error && (error.status === 403 || error.status === 401)) throw helpers.providerError(helpers.REASONS.private, "Vimeo video is private or restricted to other sites", { status: error.status });
        throw error;
      }
      if (config && config.message && !config.request) throw helpers.providerError(errorReason(config.message, helpers), String(config.message));
      const video = (config && config.video) || {};
      const files = (config && config.request && config.request.files) || {};
      const title = video.title || "";
      const durationSec = Number(video.duration) || null;
      const assets = [];
      for (const file of Array.isArray(files.progressive) ? files.progressive : []) {
        if (!file || !file.url) continue;
        assets.push({ url: file.url, delivery: "progressive", height: file.height, width: file.width, quality: file.quality, title, durationSec, mediaId: String(video.id || ref.mediaId) });
      }
      const hls = files.hls || {};
      const cdn = (hls.cdns && (hls.cdns[hls.default_cdn] || Object.values(hls.cdns)[0])) || null;
      const hlsUrl = cdn ? cdn.avc_url || cdn.url : "";
      // Vimeo's adaptive playlists sign each URI separately (path tokens plus per-file query), so the
      // generic playlist parser's "inherit the parent query" rule breaks them: inline them here.
      if (hlsUrl) assets.push({ url: hlsUrl, delivery: "hls", title, durationSec, mediaId: String(video.id || ref.mediaId), refererUrl: "https://player.vimeo.com/", inlinePlaylist: true, signed: true });
      if (!assets.length && files.dash) {
        const dashCdn = files.dash.cdns && (files.dash.cdns[files.dash.default_cdn] || Object.values(files.dash.cdns)[0]);
        const dashUrl = dashCdn ? dashCdn.avc_url || dashCdn.url : "";
        if (dashUrl) {
          let drm = false;
          try { drm = helpers.inspectDash(await helpers.fetchText(dashUrl)).drm; } catch {}
          assets.push(drm ? { delivery: "unsupported-drm", title } : { url: dashUrl, delivery: "dash", title, downloadable: false, reason: helpers.REASONS.unsupportedDelivery });
        }
      }
      return assets;
    },
  });
})();
