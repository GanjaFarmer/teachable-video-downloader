# Changelog

## v4.0.7

- Manifest V3 release for Teachable academies (`*.teachable.com` and optional custom school domains).
- Supports Teachable default Hotmart video player (`player.hotmart.com`), legacy Wistia embeds, and Vimeo lesson streams.
- Includes Chrome Side Panel whole-course curriculum scanner, lecture attachment list, drip/locked lecture detection, and client-side HLS-to-MP4 remuxing via `serp-stream-engine` (Mediabunny).
- Production `LOG_LEVEL` set to `error`.
- Added manifest validation and deterministic ZIP packager (`scripts/package-extension.mjs`).
