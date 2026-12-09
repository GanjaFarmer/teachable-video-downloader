// course engine: hotmart-player-v1 (a media-provider profile that lives with the course family)
// Contract: docs/reference/course-family-contract.md, docs/reference/media-provider-profile-contract.md
//
// The Hotmart video player (player.hotmart.com) serves Hotmart Club lessons and every Teachable
// school (Teachable is owned by Hotmart). Two entry points:
//   - embed:     player.hotmart.com/embed/<mediaCode>[?signature=&token=] seen on the page;
//   - teachable: <div class="hotmart_video_player" data-attachment-id=N> on a Teachable lecture.
//                The school's /api/v2/hotmart/{private,public}_video endpoint returns the media code,
//                signature and application token, with the visitor's session (free previews work
//                logged out).
// The embed page's __NEXT_DATA__ applicationData lists mediaAssets (HLS on vod-akm.play.hotmart.com
// with an Akamai hdnts token, AES-128 with a fetchable key = ordinary encryption) and
// isDrmEnabled. DRM is optional per video: isDrmEnabled === true (Widevine/FairPlay) is refused as
// drm-protected; everything else downloads.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const R = root.SerpProviderRuntime;
  if (!R || (R.get && R.get("hotmart-player-v1"))) return;

  const PLAYER_ORIGIN = "https://player.hotmart.com";
  const EMBED_RE = /^https?:\/\/player\.hotmart\.com\/embed\/([A-Za-z0-9]{6,40})(?:[/?#]|$)/i;

  function str(value) {
    return value === undefined || value === null ? "" : String(value).trim();
  }

  function nextData(html) {
    const match = str(html).match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) return null;
    try {
      return JSON.parse(match[1]);
    } catch {
      return null;
    }
  }

  function embedUrlFor(code, params = {}) {
    const url = new URL(`${PLAYER_ORIGIN}/embed/${code}`);
    for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
    return url.href;
  }

  async function teachableEmbed(ref, helpers) {
    const data = ref.data || {};
    const origin = str(data.origin);
    if (!/^https:\/\/[^/]+$/.test(origin)) throw helpers.providerError("malformed-response", "Teachable lesson without a school origin");
    const kind = data.videoAssetId ? "video_asset" : "attachment";
    const id = data.videoAssetId || data.attachmentId;
    const query = kind === "video_asset" ? `video_asset_id=${encodeURIComponent(id)}` : `attachment_id=${encodeURIComponent(id)}`;
    const endpoint = `${origin}/api/v2/hotmart/${data.private === false ? "public" : "private"}_video?${query}`;
    const info = await helpers.fetchJson(endpoint, { credentials: "include", referer: ref.pageUrl || `${origin}/`, headers: { "X-Requested-With": "XMLHttpRequest" } });
    const status = str(info && info.status).toUpperCase();
    if (!info || !str(info.video_id)) {
      if (/QUEUED|PROCESSING/.test(status)) throw helpers.providerError("no-media", "The lesson video is still processing on Hotmart");
      throw helpers.providerError("not-found", "Teachable returned no Hotmart video for this lesson");
    }
    return {
      code: str(info.video_id),
      url: embedUrlFor(info.video_id, { signature: info.signature, token: info.teachable_application_key }),
      referer: `${origin}/`,
      durationSec: Number(info.duration) || 0,
    };
  }

  R.register({
    id: "hotmart-player-v1",
    provider: "hotmart",
    version: 1,
    detect({ urls, pageUrl }) {
      const refs = [];
      for (const url of urls || []) {
        const match = str(url).match(EMBED_RE);
        if (!match) continue;
        const mediaId = match[1];
        if (refs.some((ref) => ref.mediaId === mediaId)) continue;
        refs.push({ mediaId, embedUrl: url, pageUrl, data: { source: "embed", embedUrl: url } });
      }
      return refs;
    },
    async resolve(ref, helpers) {
      const data = ref.data || {};
      let embed;
      if (data.source === "teachable") {
        embed = await teachableEmbed(ref, helpers);
      } else {
        const url = str(data.embedUrl || ref.embedUrl) || embedUrlFor(ref.mediaId);
        embed = { code: ref.mediaId, url, referer: ref.pageUrl || `${PLAYER_ORIGIN}/`, durationSec: 0 };
      }
      const html = await helpers.fetchText(embed.url, { referer: embed.referer });
      const next = nextData(html);
      const app = next && next.props && next.props.pageProps && next.props.pageProps.applicationData;
      if (!app) {
        if (/sign ?in|login|unauthori[sz]ed|forbidden/i.test(html.slice(0, 4000))) throw helpers.providerError("login-required", "The Hotmart player needs a signed-in session for this video");
        throw helpers.providerError("malformed-response", "Hotmart player data not found");
      }
      const title = str(app.mediaTitle || ref.title);
      const durationSec = Number(app.mediaDuration) || embed.durationSec || 0;
      if (app.isDrmEnabled === true) {
        return [{ delivery: "unsupported-drm", title, durationSec, mediaId: embed.code, reason: "drm-protected", downloadable: false }];
      }
      const assets = [];
      for (const asset of Array.isArray(app.mediaAssets) ? app.mediaAssets : []) {
        const url = str(asset && asset.url);
        if (!url) continue;
        const type = str(asset.contentType).toLowerCase();
        const isHls = /mpegurl/.test(type) || /\.m3u8(?:[?#]|$)/i.test(url);
        const isMp4 = /mp4/.test(type) || /\.mp4(?:[?#]|$)/i.test(url);
        if (!isHls && !isMp4) continue;
        // Every HLS entry points at the same master (one per height hint); the master lists all variants.
        if (isHls && assets.some((existing) => existing.delivery === "hls")) continue;
        if (assets.some((existing) => existing.url === url)) continue;
        assets.push({
          url,
          delivery: isHls ? "hls" : "progressive",
          height: Number(asset.height) || 0,
          quality: Number(asset.height) ? `${asset.height}p` : "auto",
          title,
          durationSec,
          mediaId: embed.code,
          refererUrl: `${PLAYER_ORIGIN}/`,
          // vod-akm answers 403 without the player Referer; the background playlist fetch cannot send it,
          // so the master and variants are inlined during resolution (same as bunny/gumlet/vidyard).
          ...(isHls ? { requirements: { referer: true }, inlinePlaylist: true } : { requirements: { referer: true } }),
          signed: /[?&]hdnts=/.test(url),
        });
      }
      if (!assets.length) throw helpers.providerError("no-media", "The Hotmart player listed no media for this video");
      return assets;
    },
  });
})();
