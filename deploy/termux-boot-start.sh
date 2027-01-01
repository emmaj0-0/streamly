#!/data/data/com.termux/files/usr/bin/bash
# Termux:Boot script: acquire a wake lock (optional) and start the supervised server.
# Adjust the project path if needed.
termux-wake-lock 2>/dev/null || true
cd /data/data/com.termux/files/home/Kilo/lan-video-stream || exit 1
node server.js start
