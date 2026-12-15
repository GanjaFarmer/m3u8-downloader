# M3U8 Downloader

A Chromium Manifest V3 extension (`v4.0.17`) that detects live and on-demand HLS (`.m3u8`) playlists on web pages you visit and saves them locally as playable MP4 files.

## Install

- **Chrome Web Store:** [Downloader for M3U8](https://chromewebstore.google.com/detail/epjnlaclhkkdjgbpahbdmoffjkfpkcml)
- **Firefox Add-ons (AMO):** [M3U8 Downloader](https://addons.mozilla.org/en-US/firefox/addon/m3u8-downloader/)
- **Product Page & Docs:** [apps.serp.co/m3u8-downloader](https://apps.serp.co/m3u8-downloader)
- **Unpacked Chromium Release:** Download `m3u8-downloader-v4.0.17.zip` from [GitHub Releases](https://github.com/GanjaFarmer/m3u8-downloader/releases).

## How HLS Capture Works

Modern video players split playback into a master `.m3u8` index playlist, quality-specific media playlists, and short `.ts` or fMP4 media segments. This extension observes network requests for `.m3u8` playlists in the active tab via `background.js` and `page-bridge.js`, lists available streams and quality renditions in the toolbar popup, and downloads + transmuxes segments locally in an MV3 offscreen document (`offscreen-hls.html` / `offscreen-hls.js`) using `indexed-db.js` for reliable local buffering. Everything runs directly in your browser—no external video proxy or server upload is used.

### Key Capabilities

- **Automatic `.m3u8` stream detection:** Spots master and media HLS playlists as pages load or start playing, including embedded iframes.
- **Quality & rendition selection:** Parses multi-variant master playlists so you can pick the resolution/bitrate you want before downloading.
- **Local MP4 assembly:** Fetches media segments in-browser with per-request origin/referer handling (`declarativeNetRequestWithHostAccess`) and muxes them into a single MP4 saved to your Downloads folder.
- **Download helper & queue:** Tracks active transfers and progress in `popup.html` / `download-helper.html` with local retry handling.

## Repository Layout

```text
.
├── extension/
│   ├── manifest.json                 # MV3 manifest (v4.0.17)
│   ├── background.js / bootstrap.js  # Service worker: stream capture and download orchestration
│   ├── content.js / page-bridge.js   # Tab & page-context stream bridge
│   ├── offscreen-hls.html / .js      # Offscreen HLS segment fetcher and MP4 transmuxer
│   ├── download-helper.html / .js    # Dedicated download helper UI
│   ├── download-manager/             # Queue and segment transfer helpers
│   ├── indexed-db.js                 # Local chunk storage for large streams
│   ├── popup.html / popup.js         # Toolbar stream picker and activation UI
│   ├── auth/                         # SERP email-code activation modules
│   └── modules/                      # Shared stream and parser modules
├── scripts/package-extension.mjs     # Manifest validator and ZIP release packager
├── CHANGELOG.md
└── LICENSE
```

## Loading Unpacked Locally

Works in Chrome, Brave, Edge, Arc, Opera, and Vivaldi:

1. Download `m3u8-downloader-v4.0.17.zip` from [GitHub Releases](https://github.com/GanjaFarmer/m3u8-downloader/releases), or build it from this checkout:
   ```bash
   node scripts/package-extension.mjs
   ```
2. Extract the archive to a permanent folder (or point Chromium directly at `extension/`).
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select that folder.
4. Open a page playing an HLS video, click the toolbar icon, select your stream, and save as MP4.

## Permissions Explained

- `webRequest` / `webNavigation` / `tabs` / `scripting`: Detects `.m3u8` playlist requests on active tabs and bridges stream metadata to the popup.
- `offscreen`: Runs local HLS segment fetching and MP4 muxing outside the ephemeral service worker.
- `declarativeNetRequestWithHostAccess`: Supplies the page's Referer/Origin headers while fetching segments from CDNs that require them.
- `downloads` / `storage`: Saves the assembled MP4 to your browser Downloads folder and stores local extension settings.
