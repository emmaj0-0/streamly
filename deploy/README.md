# Keeping it running / always-on

Important: Android can kill the Termux app (and everything inside it) when it is
closed, swiped away, force-stopped, or frozen by Doze/battery management. There
is **no reliable in-app bypass** for that: a Node process inside Termux is not a
system service. The supervisor below restarts the server if Termux is still alive
and the server process dies, and a wake lock/battery optimization can improve the
chances, but if Android kills Termux the server stops.

For guaranteed uptime, run the same server on an always-on device (Raspberry Pi,
old laptop/mini PC, or VPS) on the same Wi-Fi/VPN as the phones. The server
proxies the remote videos; the phone does not need Termux to stay open.

## Termux (phone) — best effort

1. Use `node server.js start` (supervised, auto-restart), not
   `npm start` / `node server.js run` in a foreground terminal.
2. Keep Termux in recents. In Android settings, set Termux battery usage to
   **Unrestricted**/disable battery optimization. Avoid swiping Termux away or
   force-stopping it while you need the server.
3. Optional wake lock: `termux-wake-lock` (from Termux:API). Run
   `node server.js keepalive` — it requests the wake lock if available and prints
   notes. If the command is missing, install Termux:API or keep the app awake
   manually.
4. Optional auto-start on boot: install Termux:Boot, copy
   `deploy/termux-boot-start.sh` to `~/.termux/boot/start-server.sh`, and
   `chmod +x` it. The script acquires the wake lock and runs
   `node server.js start`. This starts after boot; it does not guarantee survival
   if Termux is later swiped/killed.
5. The supervisor logs the server exit code/signal and restarts it (up to 30
   times) if Termux is alive. Check `node server.js status` (supervised/restarts)
   and `node server.js logs`. If Termux is killed, the supervisor dies too.
6. If Termux is closed/swiped/force-stopped and the server stops, reopen Termux
   and run `node server.js start` or `node server.js keepalive` (or use the
   boot script after a reboot). For 24/7, use an always-on device below.

## Always-on device (recommended for 24/7)

Run the same project on a Raspberry Pi, old laptop/mini PC, or VPS on the same
Wi-Fi/VPN as the phones. The server proxies the remote videos; the phone does
not need Termux.

### Linux/Pi direct Node

- Install Node 18+ and copy the project to e.g. `/opt/lan-video-stream`.
- Set a DHCP reservation/static IP for the server (e.g. `192.168.0.113`) so the
  URL stays stable.
- Run `node server.js start` (supervised) or use the systemd unit below.
- Open the LAN URL on the phones. Allow TCP 8080 on the server/firewall.

### Docker

The included `Dockerfile`/`docker-compose.yml` run the server with the Docker
restart policy. Set `PUBLIC_URL` in `docker-compose.yml` to the reachable URL
(host LAN IP or public URL), then:

```sh
docker compose up -d --build
docker compose logs -f
```

The container's detected LAN IP is not the host URL, so `PUBLIC_URL` is important
for the UI/dashboard. The server binds `0.0.0.0` inside the container; the compose
file maps 8080.

### VPS / reverse proxy

Set `PUBLIC_URL` to the public URL/hostname and forward port 8080 (or use a
reverse proxy). The app has **no authentication**; keep it on a trusted LAN/VPN
or add protection before exposing it to the internet.

### systemd (Linux)

Copy the project to `/opt/lan-video-stream`, edit
`deploy/lan-video-stream.service` (paths, `PUBLIC_URL`, user), then:

```sh
sudo cp deploy/lan-video-stream.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lan-video-stream
```

The unit runs `node server.js run` in the foreground and lets systemd restart it.
Ensure the service user can write `run/` and `logs/` (or run as the project
owner). `PUBLIC_URL` can be set in the unit; omit it for a plain LAN host if you
prefer the server's LAN detection.

## Keep the URL stable

Use a DHCP reservation/static IP for the server. If the URL changes, use the
current URL shown in the dashboard/`node server.js status`; the UI shows the
advertised URL (`PUBLIC_URL` if set). The supervisor/logs do not change the IP.

## Diagnostics

- `node server.js status` — supervised/restarts, PIDs, URLs, clients.
- `node server.js access` — recent HTTP requests including page refreshes
  (IP, method, path, status, bytes, ms, UA).
- `node server.js requests` — recent HLS/file requests.
- `node server.js logs 200` — supervisor exits/restarts, source refresh/resolution,
  playback events, errors.
- If the other device can't connect: check `status`/`access` for its IP. If no
  requests arrive, the device/network cannot reach the server (Wi-Fi/cellular/
  guest/VLAN/firewall/IP changed). If requests arrive with errors, inspect the
  log/status. If the server was killed, the supervisor should restart it while
  Termux is alive; otherwise restart it (`node server.js start`).
