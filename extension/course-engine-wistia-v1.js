// course engine: wistia-v1 (a media-provider profile that lives with the course family)
// Contract: docs/reference/course-family-contract.md
//
// Wistia is the legacy Teachable player and a common LearnWorlds/Thinkific/Kajabi embed. Media ids
// are 10 lowercase alphanumerics. Embeds: fast.wistia.{com,net}/embed/{iframe,medias}/<id>,
// <account>.wistia.com/medias/<id>, <div class="wistia_embed wistia_async_<id>">, data-wistia-id.
// Resolution: https://fast.wistia.com/embed/medias/<id>.json -> media.assets (MP4 renditions and the
// original), plus the HLS manifest https://fast.wistia.com/embed/medias/<id>.m3u8.
// Wistia has no Widevine/FairPlay delivery; password-protected media (media.protected / error) is
// reported as private-or-password, not DRM.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const R = root.SerpProviderRuntime;
  if (!R || (R.get && R.get("wistia-v1"))) return;

  const ID = "([a-z0-9]{10})";
  const URL_PATTERNS = [
    new RegExp(`^https?://fast\\.wistia\\.(?:com|net)/embed/(?:iframe|medias)/${ID}(?:[./?#]|$)`, "i"),
    new RegExp(`^https?://[a-z0-9-]+\\.wistia\\.com/medias/${ID}(?:[/?#]|$)`, "i"),
    new RegExp(`^https?://[a-z0-9-]+\\.wi\\.st/medias/${ID}(?:[/?#]|$)`, "i"),
  ];
  const MARKUP_PATTERNS = [/wistia_async_([a-z0-9]{10})\b/g, /data-wistia-id=["']([a-z0-9]{10})["']/g];

  function str(value) {
    return value === undefined || value === null ? "" : String(value).trim();
  }

  function markupIds(doc) {
    let html = "";
    try {
      html = (doc && doc.documentElement && doc.documentElement.innerHTML) || "";
    } catch {}
    const ids = [];
    for (const pattern of MARKUP_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(html)) !== null) if (!ids.includes(match[1])) ids.push(match[1]);
    }
    return ids;
  }

  R.register({
    id: "wistia-v1",
    provider: "wistia",
    version: 1,
    detect({ urls, pageUrl, document: doc }) {
      const refs = [];
      const add = (mediaId) => {
        if (!mediaId || refs.some((ref) => ref.mediaId === mediaId)) return;
        refs.push({ mediaId, embedUrl: `https://fast.wistia.net/embed/iframe/${mediaId}`, pageUrl, data: {} });
      };
      for (const url of urls || []) {
        for (const pattern of URL_PATTERNS) {
          const match = str(url).match(pattern);
          if (match) add(match[1].toLowerCase());
        }
      }
      for (const id of markupIds(doc)) add(id);
      return refs;
    },
    async resolve(ref, helpers) {
      let json;
      try {
        json = await helpers.fetchJson(`https://fast.wistia.com/embed/medias/${ref.mediaId}.json`, { referer: ref.pageUrl || "" });
      } catch (error) {
        throw error;
      }
      if (json && json.error) throw helpers.providerError("private-or-password", str(json.error));
      const media = json && json.media;
      if (!media) throw helpers.providerError("malformed-response", "Wistia media JSON without media");
      if (media.protected || media.passwordProtected) throw helpers.providerError("private-or-password", "This Wistia video is password-protected");
      const title = str(media.name || ref.title);
      const durationSec = Number(media.duration) || 0;
      const assets = [];
      for (const asset of Array.isArray(media.assets) ? media.assets : []) {
        const type = str(asset.type);
        const container = str(asset.container || asset.ext).toLowerCase();
        const url = str(asset.url);
        if (!url || asset.status === 1 /* queued */) continue;
        if (!/mp4/i.test(type) && !(type === "original" && /mp4|mov|m4v/.test(container))) continue;
        if (/storyboard|still_image|iphone_video_ld/i.test(type)) continue;
        assets.push({
          url: url.replace(/\.bin(?=$|[?#])/, "/file.mp4"),
          delivery: "progressive",
          height: Number(asset.height) || 0,
          width: Number(asset.width) || 0,
          quality: type === "original" ? "original" : (Number(asset.height) ? `${asset.height}p` : "auto"),
          title,
          durationSec,
        });
      }
      assets.push({ url: `https://fast.wistia.com/embed/medias/${ref.mediaId}.m3u8`, delivery: "hls", title, durationSec, refererUrl: ref.pageUrl || "" });
      return assets;
    },
  });
})();
