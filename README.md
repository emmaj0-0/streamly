# Streamly

A dark, YouTube-style front end for a self-hosted video library. Streamly pulls the latest uploads from a list of creators, keeps them in a local cache, and streams them through a small Node server. Open it in a browser on your network, or use the Android app on your phone.

## What it does

- **Home** with a featured video, a continue-watching row, and one row per creator.
- **Watch page** with HLS/MP4 playback, resume where you left off, quality/speed controls, fullscreen, and an up-next list.
- **More page** with search and creator filters across the whole library.
- **Automatic creator refresh**: new posts from the configured creators appear without manually adding them. The server polls the creator pages and resolves new/expired streams; the web UI refreshes every 30 seconds.
- **Fast startup**: the library is cached on disk, and the server does not resolve the whole library on boot. New and expired links are resolved in the background with bounded concurrency.
- **CDN failover**: if a Pawchive CDN host is unreachable, the proxy tries the other mirrors for the same manifest/segment/file.
- **Android APK** (WebView client) with a server-address setup screen. The APK does not contain the videos; it connects to your server over the network.
- Modern black UI, responsive layout, and no web build step.

## How it works

`server.js` is the backend. It:

1. Reads each creator's page and extracts post IDs, titles, thumbnails, and dates.
2. Resolves each post's HLS master/MP4 from its post page and caches the signed URLs.
3. Polls the creator pages on a schedule, adds new posts, and refreshes expired links.
4. Proxies HLS segments, MP4s, and thumbnails to clients. The server does not download the videos to disk; it streams them on demand.

The web UI is a static SPA in `public/`. The Android app is a thin WebView client in `android/` that loads the web UI from a URL you configure. The APK is not a separate streaming engine; it uses the same server.

## Requirements

- **Server:** Node.js 18+ (no npm install needed), and a device that can stay running (always-on Pi, mini PC, laptop, VPS, or Termux on a phone as best effort).
- **Browser client:** any modern browser.
- **Android client:** Android 8.0 (API 26) or newer.
- The server and clients need to reach each other on the same network. For internet access, port-forward/reverse-proxy the server; for local watching, use the LAN URL.

## Quick start

1. Start the server:

   ```sh
   cd lan-video-stream
   node server.js start
   ```

   Use `node server.js run` for the foreground, `node server.js status` to check it, and `node server.js stop` to stop it. The command prints the local and LAN URLs.

2. Open the LAN URL in a browser, for example `http://192.168.0.113:8080`.

3. For the phone app, install the APK (from the GitHub Release or by building it), open it, and enter the server URL, for example `http://192.168.0.113:8080`. Keep the server running and both devices on the same Wi-Fi/LAN.

The first start may need a moment to fetch the creator pages and resolve the latest videos. After that, the cache makes startup fast and new videos appear automatically.

### Creators

The default creators are:

- [AnimeCapped Manga](https://pawchive.pw/patreon/user/233899838)
- [JinwooBros Manhwa](https://pawchive.pw/patreon/user/233989560)
- [Ever AU Manhwa](https://pawchive.pw/patreon/user/233964366)

To add or change a creator, edit the `CHANNELS` array near the top of `server.js`:

```js
{
  id: 'slug',
  userId: '12345678',
  name: 'Creator Name',
  url: 'https://pawchive.pw/patreon/user/12345678'
}
```

The parser expects the Pawchive creator post page with post cards containing `data-id`, a title header, a thumbnail image, and a timestamp. Restart the server or press **Refresh** in the app, then wait for the new posts to resolve. Tuning constants at the top of `server.js`:

- `CHANNEL_POLL_MINUTES` (default `1`) — how often creator pages are checked.
- `RESOLVE_PER_CHANNEL` (default `24`) — how many unresolved/expired posts per channel are resolved per refresh.
- `RESOLVE_CONCURRENCY` (default `3`) — parallel post-page requests.

The runtime cache is `data/library.json` (gitignored). Delete it to rebuild from the creator pages.

## Using the app

- **Home**: featured video, continue watching, and creator rows. Tapping a card opens the watch page.
- **Continue watching**: positions are stored per browser/device. The watch page resumes and offers **Start over**.
- **More**: search titles/channels/filenames and filter by creator. Use **Refresh library** to force a creator/link refresh.
- **Server** button: shows the current URL, LAN URL, counts, clients/streams, uptime, errors, and creators. It can refresh the library and copy URLs.
- **Playback**: HLS is used when available; MP4 is the fallback. The toolbar sits below the video and includes play/pause, ±10-second skip, seek/time, quality, speed, MP4 fallback, up-next, and fullscreen. Positions are saved immediately on seek/skip and every 2 seconds while playing. If autoplay is blocked by the browser/OS, tap the center play button or the control bar.
- **Resume**: the app saves the position immediately on seek/skip and every 2 seconds while playing, plus on pause/backgrounding. Positions are local to the browser/app installing the web app; clearing site data resets them.

### Performance notes

- The server loads the disk cache on startup and refreshes creators in the background.
- New posts are resolved with a small concurrency limit; expired signed links are refreshed before use or when the proxy sees a 401/403/404/410.
- If one CDN host times out, the proxy retries the same path/query on the other Pawchive mirrors.
- The web UI polls `/api/library` every 30 seconds and updates without reloading the current page or interrupting playback.
- For a personal library the defaults are reasonable. Raise `CHANNEL_POLL_MINUTES` if you want to be gentler on the source; lower it if you want faster new-video detection.

## API

- `GET /api/library` — channels, posts, thumbnails, playback paths, resolution/availability state.
- `GET /api/video/<key>` — resolve one video (if needed) and return its status.
- `POST /api/refresh` — force-refresh creator pages and resolve new/expired posts.
- `GET /api/status` — server status, clients, streams, totals, channels, videos.
- `GET /api/logs` — recent log entries.
- `/hls/<key>/master.m3u8` and segments, `/file/<key>`, `/thumb/<key>` — proxied playback assets.

Keys are `<channelId>_<postId>` (for example, `everau_179932035`).

## Build the Android APK

Requirements: Android SDK with platform 36 and build-tools 36.0.0, a JDK (the build uses `--release 8`), and `bash`, `zip`, and `keytool` in PATH. On Termux, the SDK wrapper scripts may need to be invoked through `bash` (the included `build.sh` handles that).

```sh
cd android
bash build.sh
```

Output: `android/out/apk/streamly-1.1.0.apk`, signed.

The build creates `android/release.keystore` if it does not exist (default password `streamly`). Back it up or supply your own:

```sh
KEYSTORE=/path/to/release.keystore \
KEYSTORE_PASS='your-password' \
KEY_ALIAS=streamly \
KEY_PASS='your-password' \
bash build.sh
```

Keep the keystore private and use the same key for updates. The APK is a client: it needs the server URL, which you enter on first launch or change with the **Server** button.

## Public source and release

- This repository is intended to be public and contains the Streamly app only: server, web UI, Android wrapper/build script, deployment notes, and docs.
- It does not include runtime caches (`data/`, `run/`, `logs/`), signing keys (`android/release.keystore`), build output (`android/out/`), or any other/private apps.
- The APK is published as a GitHub Release asset (or built from source). The app does not bundle video files; videos are streamed from the creators' sources through the server.
- Only publish/deploy this for content and usage you have the rights to. The app code can be reused/modified; the underlying video content remains the responsibility of the rights holders.

## Troubleshooting

- **APK/browser can't connect:** use the LAN URL (`http://<server-ip>:8080`), not `localhost`, unless the client is on the server device. Keep both on the same Wi-Fi/LAN, disable AP/client isolation, VPNs, and firewall rules that block local traffic. If the server IP changes, reserve it in the router or update the app/server URL.
- **HTTP/HTTPS:** the default server is HTTP. The APK allows cleartext traffic for LAN use; use HTTPS/reverse-proxy for internet exposure.
- **Video won't play:** try **Retry** or **MP4**, check the server log, and confirm the creator post still has a video. CDN mirrors can be temporarily unavailable; failover handles most cases. If a post has no video, it is not playable.
- **New video not appearing:** the server polls every minute by default; press **Refresh** or wait. Check the creator page/publish status and the server log.
- **Resume lost:** positions are stored per browser/app; clearing site data or uninstalling the APK resets them.
- **Server stops:** use an always-on device for 24/7. Termux can be killed by Android; the supervisor restarts it only while Termux is alive. See `deploy/README.md` for keep-alive/boot options.

## License

The app source code is released under the MIT License (see `LICENSE`). The license covers the code only; it does not grant rights to any video content or third-party material.