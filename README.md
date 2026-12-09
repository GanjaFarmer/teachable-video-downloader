# Teachable Video Downloader

A Chromium Manifest V3 extension (`v4.0.7`) built to archive enrolled Teachable lectures, free preview lessons, and full course sections into local MP4 files—running entirely inside your active browser session.

## What Makes Teachable Different

Modern Teachable schools run on both `*.teachable.com` subdomains and custom white-label academy domains, mixing Hotmart's adaptive video player (`player.hotmart.com`, Teachable's default host) with legacy Wistia embeds and Vimeo iframes. This extension parses Teachable's server-rendered lecture sidebar and sales curriculum directly, resolves each player's playable media manifest in-browser, and remuxes adaptive streams into standard `.mp4` output without routing traffic through remote converters.

### Capabilities

- **Hotmart, Wistia, and Vimeo lecture engines:** Automatically handles `div.hotmart_video_player` attachments via the school's video endpoint, legacy `fast.wistia.com` / `wistia_async_*` embeds, and embedded Vimeo players.
- **Single lesson or Side Panel batch queue:** Save the lecture currently open from the toolbar popup or open Chrome's Side Panel (`course-panel.html`) to inspect sections, select multiple lectures, and list downloadable lecture file attachments.
- **Custom-domain school opt-in:** Uses Manifest V3 `optional_host_permissions` so white-label academies hosted on custom domains can be enabled explicitly with one click inside the Side Panel.
- **Drip and access awareness:** Distinguishes accessible lessons, free previews, dripped future modules, and DRM-restricted streams (`isDrmEnabled`) cleanly instead of stalling on locked items.
- **Client-side MP4 remuxing:** Reassembles HLS segments locally inside an isolated MV3 offscreen document powered by `serp-stream-engine` and Mediabunny.

## Repository Layout

```text
.
├── extension/
│   ├── manifest.json                       # Manifest V3 config (v4.0.7)
│   ├── background-enhanced.js              # Service worker & download coordinator
│   ├── course-platform-teachable-v1.js     # Teachable sidebar & curriculum parser
│   ├── course-engine-hotmart-player-v1.js  # Hotmart HLS & attachment resolver
│   ├── course-engine-wistia-v1.js          # Legacy Wistia asset & m3u8 resolver
│   ├── provider-vimeo-v1.js                # Embedded Vimeo handler
│   ├── course-panel.html / course-panel.js # Chrome Side Panel course tree UI
│   ├── offscreen.html / offscreen.js       # Local HLS-to-MP4 muxing worker
│   ├── popup.html / popup.js               # Toolbar popup & email OTP activation
│   └── modules/serp-stream-engine/         # Stream engine & Mediabunny bundle
├── scripts/package-extension.mjs           # Manifest check + ZIP builder
├── CHANGELOG.md
└── LICENSE
```

## Local Setup (Chromium Browsers)

Compatible with Google Chrome, Brave, Microsoft Edge, Arc, Vivaldi, and Opera:

1. Grab `teachable-video-downloader-v4.0.7.zip` from [GitHub Releases](https://github.com/GanjaFarmer/teachable-video-downloader/releases), or package it locally from this clone:
   ```bash
   node scripts/package-extension.mjs
   ```
2. Extract the archive to a permanent folder (or point directly at `extension/`).
3. Open `chrome://extensions`, toggle **Developer mode**, choose **Load unpacked**, and select the extension directory.
4. Visit an enrolled Teachable lecture (or custom school domain) and either click the toolbar icon for the active video or right-click the icon to open the course Side Panel.

## Permissions Summary

- `downloads` — Writes finished `.mp4` files and lecture attachments into your local Downloads folder.
- `activeTab`, `tabs`, `scripting`, `sidePanel`, `contextMenus` — Detects active Teachable lectures, powers the course curriculum Side Panel, and registers right-click actions.
- `webRequest`, `declarativeNetRequest` — Applies temporary Referer/Origin headers required by Hotmart and Wistia CDN edges during segment fetches.
- `offscreen` — Runs local HLS transmuxing inside a hidden extension page.
- `storage`, `notifications` — Stores activation session state, queue preferences, and completion notices.

## Product Page & Support

- Overview & updates: [Teachable Video Downloader](https://apps.serp.co/teachable-video-downloader?via=github)
- Help desk: [help.serp.store](https://help.serp.store/en/)

## Usage & Licensing

Archive only courses you own or have legitimate access to view, respecting each creator's terms.

- Repository code is released under the MIT License — see [LICENSE](./LICENSE).
- Bundled third-party library **Mediabunny** (`extension/modules/serp-stream-engine/mediabunny.min.mjs`) is licensed separately under MPL-2.0 — see [`extension/modules/serp-stream-engine/mediabunny.LICENSE.txt`](./extension/modules/serp-stream-engine/mediabunny.LICENSE.txt).
