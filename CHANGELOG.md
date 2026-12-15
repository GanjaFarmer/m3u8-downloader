# Changelog

## v4.0.17

- Initial public GitHub source release of M3U8 Downloader (`v4.0.17`).
- Manifest V3 `.m3u8` / HLS stream detection across active tabs and embedded players.
- Local offscreen HLS segment downloading, IndexedDB buffering, and MP4 transmuxing.
- Scoped `declarativeNetRequestWithHostAccess` header handling for CDN-protected streams.
- Added deterministic manifest validator and ZIP packager (`scripts/package-extension.mjs`).
