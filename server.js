#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('child_process');

const APP_NAME = 'Streamly';
const APP_VERSION = '1.2.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const RUN_DIR = path.join(ROOT, 'run');
const RUN_FILE = path.join(RUN_DIR, 'server.json');
const SUPERVISOR_FILE = path.join(RUN_DIR, 'supervisor.json');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const DAEMON_LOG = path.join(LOG_DIR, 'daemon.out');
const DATA_DIR = path.join(ROOT, 'data');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const CHANNEL_POLL_MS = (Number(process.env.CHANNEL_POLL_MINUTES || 1) || 1) * 60 * 1000;
const RESOLVE_PER_CHANNEL = Number(process.env.RESOLVE_PER_CHANNEL || 24);
const RESOLVE_CONCURRENCY = 3;
const DEFAULT_PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';
const PUBLIC_URL = (() => {
  try {
    const u = new URL(process.env.PUBLIC_URL || '');
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
})();
const UPSTREAM_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const UPSTREAM_REFERER = 'https://pawchive.pw/';
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_THUMB_BYTES = 3 * 1024 * 1024;
const CLIENT_ONLINE_MS = 45000;

const agents = {
  'https:': new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, scheduling: 'lifo' }),
  'http:': new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, scheduling: 'lifo' })
};

function withHost(u, hostname) {
  try {
    const x = new URL(u);
    x.hostname = hostname;
    return x.href;
  } catch {
    return u;
  }
}

const CHANNELS = [
  { id: 'animecapped', userId: '233899838', name: 'AnimeCapped Manga', url: 'https://pawchive.pw/patreon/user/233899838' },
  { id: 'jinwoobros', userId: '233989560', name: 'JinwooBros Manhwa', url: 'https://pawchive.pw/patreon/user/233989560' },
  { id: 'everau', userId: '233964366', name: 'Ever AU Manhwa', url: 'https://pawchive.pw/patreon/user/233964366' }
];

const channelState = new Map(CHANNELS.map((c) => [c.id, { ...c, lastChecked: 0 }]));
const videos = new Map();
let saveTimer = null;

function loadLibrary() {
  try {
    const raw = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
    for (const [key, v] of Object.entries(raw.videos || {})) {
      videos.set(key, { ...v, resolving: null, requests: 0, bytesSent: 0 });
    }
    for (const c of channelState.values()) {
      const saved = raw.channels && raw.channels[c.id];
      if (saved) {
        c.lastChecked = Number(saved.lastChecked) || 0;
        if (saved.name) c.name = saved.name;
      }
    }
  } catch {
    /* first run or unreadable cache */
  }
}

function saveLibrary() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const data = {
      version: 2,
      savedAt: new Date().toISOString(),
      channels: Object.fromEntries([...channelState].map(([id, c]) => [id, { name: c.name, url: c.url, lastChecked: c.lastChecked }])),
      videos: Object.fromEntries([...videos].map(([key, video]) => [key, { ...video, resolving: null }]))
    };
    const tmp = `${LIBRARY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, LIBRARY_FILE);
  } catch (err) {
    log('warn', `Could not save library: ${err.message}`);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveLibrary();
  }, 750);
}

const clients = new Map();
const recentRequests = [];
const recentAccess = [];
const logBuffer = [];
let stats = { bytesSent: 0, hlsRequests: 0, errors: 0, startedAt: Date.now() };
let activePort = null;
let server = null;
let lastLanInfo = null;
let lastLanChangeAt = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function originOf(u) {
  try {
    const x = new URL(u);
    return x.protocol + '//' + x.host;
  } catch {
    return '';
  }
}

function expiryOf(u) {
  try {
    const e = Number(new URL(u).searchParams.get('e'));
    return Number.isFinite(e) && e > 0 ? e : 0;
  } catch {
    return 0;
  }
}

function decodeEntities(s) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return named[code.toLowerCase()] ?? m;
  });
}

function cleanText(s) {
  return decodeEntities(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function isAllowedHost(hostname, video) {
  if (!hostname) return false;
  const own = video ? new URL(video.origin).hostname : '';
  return hostname === own || /(^|\.)pawchive\.pw$/i.test(hostname);
}

function log(level, message, meta) {
  const entry = { time: new Date().toISOString(), level, message };
  if (meta !== undefined) entry.meta = meta;
  logBuffer.push(entry);
  if (logBuffer.length > 1000) logBuffer.shift();
  if (level === 'error') stats.errors += 1;
  const line = `[${entry.time}] ${level.toUpperCase()} ${message}${meta !== undefined ? ' ' + JSON.stringify(meta) : ''}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    /* ignore logging failures */
  }
  if (level === 'error') process.stderr.write(line);
  else process.stdout.write(line);
}

function getLanAddresses() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const a of ifaces[name] || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) result.push({ name, address: a.address });
    }
  }
  const score = (n) => {
    if (/^wlan/i.test(n)) return 0;
    if (/^(wifi|swlan|ap)/i.test(n)) return 1;
    if (/^en/i.test(n)) return 2;
    if (/^eth/i.test(n)) return 3;
    if (/^(rmnet|ccmni|pdp|tun)/i.test(n)) return 9;
    return 5;
  };
  result.sort((a, b) => score(a.name) - score(b.name) || a.address.localeCompare(b.address));
  const seen = new Set();
  return result.filter((x) => {
    if (seen.has(x.address)) return false;
    seen.add(x.address);
    return true;
  });
}

function lanInfo(port) {
  const addrs = getLanAddresses();
  return {
    addresses: addrs,
    urls: addrs.map((a) => `http://${a.address}:${port}`),
    primaryUrl: addrs.length ? `http://${addrs[0].address}:${port}` : null
  };
}

function advertisedLan(port) {
  const lan = lanInfo(port);
  const urls = PUBLIC_URL ? [PUBLIC_URL, ...lan.urls.filter((u) => u !== PUBLIC_URL)] : lan.urls;
  return {
    addresses: lan.addresses,
    urls,
    primaryUrl: PUBLIC_URL || lan.primaryUrl
  };
}

function upstreamHeaders(req) {
  const h = {
    'user-agent': UPSTREAM_UA,
    referer: UPSTREAM_REFERER,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9'
  };
  if (req && req.headers && req.headers.range) h.range = req.headers.range;
  return h;
}

function openUpstream(url, { method = 'GET', headers = {}, timeoutMs = 30000, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('Unsupported upstream protocol'));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method,
        headers,
        agent: agents[u.protocol]
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          let next;
          try {
            next = new URL(res.headers.location, u).href;
          } catch (e) {
            reject(e);
            return;
          }
          openUpstream(next, {
            method: method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            timeoutMs,
            redirects: redirects - 1
          }).then(resolve, reject);
          return;
        }
        resolve({ res, req, url: u.href });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Upstream request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function readBody(res, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        res.destroy(new Error('Upstream response too large'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('Upstream aborted')));
  });
}

async function fetchText(url, { timeoutMs = 20000, maxBytes = MAX_MANIFEST_BYTES } = {}) {
  const { res } = await openUpstream(url, { method: 'GET', headers: upstreamHeaders(), timeoutMs });
  if (res.statusCode !== 200) {
    const code = res.statusCode;
    res.resume();
    throw new Error(`Upstream HTTP ${code}`);
  }
  const buf = await readBody(res, maxBytes);
  return buf.toString('utf8');
}

function sendText(res, status, text, extraHeaders) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...(extraHeaders || {})
  });
  res.end(text);
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...(extraHeaders || {})
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// Source resolution (keeps streams alive when signed links expire)
// ---------------------------------------------------------------------------

function parsePostHtml(html) {
  const out = {};

  const titleMatch = html.match(/<h1[^>]*class="[^"]*post__title[^"]*"[^>]*>\s*<span>([\s\S]*?)<\/span>/i);
  if (titleMatch) out.title = cleanText(titleMatch[1]);

  const metaTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i);
  if (!out.title && metaTitle) out.title = cleanText(metaTitle[1]);
  const metaDesc = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
  if (metaDesc) out.description = cleanText(metaDesc[1]);
  const metaPublished = html.match(/<meta[^>]+name="published"[^>]+content="([^"]*)"/i);
  if (metaPublished) out.published = metaPublished[1];

  const sourceTags = html.match(/<source\b[^>]*>/gi) || [];
  for (const tag of sourceTags) {
    if (/mpegurl/i.test(tag)) {
      const m = tag.match(/\bsrc="([^"]+)"/i);
      if (m) {
        out.hlsUrl = decodeEntities(m[1]);
        break;
      }
    }
  }

  const anchors = html.match(/<a\b[^>]*class="[^"]*post__attachment-link[^"]*"[^>]*>/gi) || [];
  for (const tag of anchors) {
    const m = tag.match(/\bhref="([^"]+)"/i);
    if (m) {
      out.mp4Url = decodeEntities(m[1]);
      break;
    }
  }

  const thumbSection = html.match(/class="post__thumbnail"[\s\S]{0,1200}?<img[\s\S]{0,1200}?>/i);
  if (thumbSection) {
    const ds = thumbSection[0].match(/\bdata-src="([^"]+)"/i) || thumbSection[0].match(/\bsrc="([^"]+)"/i);
    if (ds) out.thumbnailUrl = decodeEntities(ds[1]);
  }

  const fileName = html.match(/<summary>\s*([^<]+?\.(?:mp4|mkv|webm|mov))/i);
  if (fileName) out.fileName = decodeEntities(fileName[1]).trim();

  return out;
}

async function probeMp4Duration(video) {
  if (!video.mp4Url) return null;
  const tmp = path.join(os.tmpdir(), `streamly-mp4-${process.pid}-${Date.now()}.mp4`);
  try {
    const up = await openUpstream(video.mp4Url, { headers: { Range: 'bytes=0-8388607' }, timeoutMs: 20000 });
    if (up.res.statusCode !== 200 && up.res.statusCode !== 206) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of up.res) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= 8388608) {
        up.res.destroy();
        break;
      }
    }
    fs.writeFileSync(tmp, Buffer.concat(chunks));
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', tmp], { timeout: 10000, encoding: 'utf8' });
    const duration = Number(out.trim());
    return Number.isFinite(duration) ? duration : null;
  } catch (err) {
    log('warn', `MP4 probe failed for ${video.key}: ${err.message}`);
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

async function ensureMp4Metadata(video) {
  if (!video.mp4Url) return video;
  if (video.mp4Reliable !== undefined) return video;
  video.mp4Duration = await probeMp4Duration(video);
  video.mp4Reliable = Boolean(video.mp4Duration && video.mp4Duration >= 60);
  scheduleSave();
  return video;
}

async function resolveVideo(video, { force = false } = {}) {
  const nowSec = Date.now() / 1000;
  const ready =
    video.resolvedAt &&
    (video.hasVideo === false ||
      (Boolean(video.hlsUrl || video.mp4Url) && (video.expiresAt === 0 || video.expiresAt - nowSec > 900)));
  if (!force && ready) return video;
  if (video.resolving) return video.resolving;

  video.resolving = (async () => {
    try {
      const html = await fetchText(video.postUrl, { timeoutMs: 20000 });
      const parsed = parsePostHtml(html);
      if (!parsed.hlsUrl && !parsed.mp4Url) {
        video.hasVideo = false;
        video.resolvedAt = Date.now();
        video.lastResolveError = 'No video source found on post page';
        log('info', `No playable video for ${video.key} (post ${video.postId})`);
        return video;
      }

      video.hasVideo = true;
      if (parsed.title) video.title = parsed.title;
      if (parsed.thumbnailUrl) video.thumbnailUrl = parsed.thumbnailUrl;
      if (parsed.fileName) video.fileName = parsed.fileName;
      if (parsed.published) video.published = parsed.published;
      if (parsed.hlsUrl) {
        video.hlsUrl = parsed.hlsUrl;
        video.origin = originOf(parsed.hlsUrl);
        video.expiresAt = expiryOf(parsed.hlsUrl);
      } else if (parsed.mp4Url) {
        video.expiresAt = expiryOf(parsed.mp4Url);
      }
      if (parsed.mp4Url) video.mp4Url = parsed.mp4Url;
      if (parsed.mp4Url) {
        video.mp4Duration = await probeMp4Duration(video);
        video.mp4Reliable = Boolean(video.mp4Duration && video.mp4Duration >= 60);
      }

      video.resolvedAt = Date.now();
      video.lastResolveError = null;
      log('info', `Resolved source links for ${video.key} (post ${video.postId})`, {
        expiresAt: video.expiresAt ? new Date(video.expiresAt * 1000).toISOString() : null
      });
    } catch (err) {
      video.lastResolveError = err.message;
      log('warn', `Failed to resolve ${video.key} from post page: ${err.message}`);
    } finally {
      video.resolving = null;
    }
    return video;
  })();

  return video.resolving;
}

function needsResolution(video) {
  if (!video || video.resolving) return false;
  if (video.hasVideo === false) return false;
  if (!video.resolvedAt) return true;
  if (!video.hlsUrl && !video.mp4Url) return true;
  const expiry = Math.max(video.expiresAt || 0, video.mp4Url ? expiryOf(video.mp4Url) : 0);
  return expiry > 0 && Date.now() / 1000 > expiry - 300;
}

function parseCreatorPage(html, channel) {
  const posts = [];
  const articleRe = /<article\b[^>]*\bdata-id="(\d+)"[\s\S]*?<\/article>/g;
  let match;
  while ((match = articleRe.exec(html)) !== null) {
    const block = match[0];
    const id = match[1];
    const titleMatch = block.match(/<header class="post-card__header">([\s\S]*?)<\/header>/i);
    const imgMatch = block.match(/<img[^>]+src="(https?[^"]+)"/i);
    const timeMatch = block.match(/<time[^>]+datetime="([^"]+)"/i);
    const hrefMatch = block.match(/href="(\/patreon\/user\/\d+\/post\/(\d+))"/i);
    posts.push({
      key: `${channel.id}_${id}`,
      channelId: channel.id,
      channelName: channel.name,
      postId: id,
      postUrl: hrefMatch ? `https://pawchive.pw${hrefMatch[1]}` : `https://pawchive.pw/patreon/user/${channel.userId}/post/${id}`,
      title: titleMatch ? cleanText(titleMatch[1]) : '',
      thumbnailUrl: imgMatch ? decodeEntities(imgMatch[1]) : '',
      published: timeMatch ? timeMatch[1] : '',
      fileName: null,
      hlsUrl: null,
      mp4Url: null,
      origin: '',
      expiresAt: 0,
      resolvedAt: 0,
      resolving: null,
      lastResolveError: null,
      requests: 0,
      bytesSent: 0,
      hasVideo: null
    });
  }
  return posts;
}

function parseCreatorName(html, fallback) {
  const match = html.match(/<title>\s*Posts of (.+?) from Patreon\s*\|/i);
  return match ? cleanText(match[1]) : fallback;
}

async function fetchCreatorPage(channel, offset = 0) {
  const url = `${channel.url}${offset ? `?o=${offset}` : ''}`;
  const html = await fetchText(url, { timeoutMs: 20000 });
  const name = parseCreatorName(html, channel.name);
  if (name) channel.name = name;
  return parseCreatorPage(html, channel);
}

async function resolvePosts(posts, { limit = Infinity, force = false } = {}) {
  const queue = posts.filter((post) => force || needsResolution(post)).slice(0, limit);
  if (!queue.length) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(RESOLVE_CONCURRENCY, queue.length) }, async () => {
    while (index < queue.length) {
      const post = queue[index];
      index += 1;
      if (!post || post.resolving) continue;
      await resolveVideo(post, { force });
    }
  });
  await Promise.all(workers);
}

async function refreshChannels({ force = false, resolve = true } = {}) {
  const results = await Promise.allSettled([...channelState.values()].map(async (channel) => {
    if (!force && channel.lastChecked && Date.now() - channel.lastChecked < CHANNEL_POLL_MS) {
      return { id: channel.id, skipped: true };
    }
    let posts;
    try {
      posts = await fetchCreatorPage(channel, 0);
    } catch (err) {
      log('warn', `Failed to refresh channel ${channel.id}: ${err.message}`);
      return { id: channel.id, error: err.message };
    }
    const newPosts = [];
    for (const post of posts) {
      const existing = videos.get(post.key);
      if (existing) {
        if (!existing.title && post.title) existing.title = post.title;
        if (!existing.thumbnailUrl && post.thumbnailUrl) existing.thumbnailUrl = post.thumbnailUrl;
        if (!existing.published && post.published) existing.published = post.published;
        if (!existing.channelName) existing.channelName = channel.name;
      } else {
        const video = { ...post, channelName: channel.name };
        videos.set(post.key, video);
        newPosts.push(video);
      }
    }
    channel.lastChecked = Date.now();
    scheduleSave();
    return { id: channel.id, newCount: newPosts.length, seen: posts.length };
  }));

  if (resolve) {
    const pending = [];
    for (const channel of channelState.values()) {
      const channelVideos = [...videos.values()]
        .filter((video) => video.channelId === channel.id)
        .sort((a, b) => String(b.published || '').localeCompare(String(a.published || '')));
      pending.push(...channelVideos.filter(needsResolution).slice(0, RESOLVE_PER_CHANNEL));
    }
    await resolvePosts(pending, { limit: pending.length });
    scheduleSave();
  }

  return buildLibrary();
}

function extractPlaylistUris(text, baseUrl) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const re = /URI="([^"]+)"/g;
      let m;
      while ((m = re.exec(line))) {
        try {
          out.push(new URL(m[1], baseUrl).href);
        } catch {
          /* skip malformed */
        }
      }
    } else {
      try {
        out.push(new URL(line, baseUrl).href);
      } catch {
        /* skip malformed */
      }
    }
  }
  return out;
}

async function refreshSignedUrl(video, pathname) {
  try {
    const freshMaster = new URL(video.hlsUrl);
    if (freshMaster.pathname === pathname) return video.hlsUrl;
    const masterText = await fetchText(video.hlsUrl, { timeoutMs: 20000 });
    const uris = extractPlaylistUris(masterText, video.hlsUrl);
    for (const uri of uris) {
      try {
        if (new URL(uri).pathname === pathname) return uri;
      } catch {
        /* skip */
      }
    }
    for (const uri of uris) {
      let u;
      try {
        u = new URL(uri);
      } catch {
        continue;
      }
      if (!/\.m3u8$/i.test(u.pathname)) continue;
      let text;
      try {
        text = await fetchText(uri, { timeoutMs: 20000 });
      } catch {
        continue;
      }
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        try {
          const abs = new URL(line, uri);
          if (abs.pathname === pathname) return abs.href;
        } catch {
          /* skip */
        }
      }
    }
  } catch (err) {
    log('error', `Signed URL refresh failed for ${video.key}: ${err.message}`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Manifest rewriting
// ---------------------------------------------------------------------------

function rewritePlaylist(text, video, playlistUrl) {
  const mapUri = (raw) => {
    if (!raw) return raw;
    let u;
    try {
      u = new URL(raw, playlistUrl);
    } catch {
      return raw;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    if (u.hostname === new URL(video.origin).hostname || /(^|\.)pawchive\.pw$/i.test(u.hostname)) {
      return `/hls/${video.key}${u.pathname}${u.search}`;
    }
    return `/hls/${video.key}/__ext?u=${encodeURIComponent(u.href)}`;
  };

  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${mapUri(uri)}"`);
      }
      return mapUri(t);
    })
    .join('\n');
}

function alternateHostsFor(u) {
  try {
    const parsed = new URL(u);
    const match = parsed.hostname.match(/^(t[1-9])\.pawchive\.pw$/i);
    if (!match) return [];
    const current = match[1].toLowerCase();
    return ['t1', 't2', 't3', 't4']
      .filter((host) => host !== current)
      .map((host) => {
        const copy = new URL(parsed.href);
        copy.hostname = `${host}.pawchive.pw`;
        return copy.href;
      });
  } catch {
    return [];
  }
}

function urlCandidates(u) {
  const candidates = [u];
  for (const alt of alternateHostsFor(u)) {
    if (!candidates.includes(alt)) candidates.push(alt);
  }
  return candidates;
}

function noteWorkingHost(video, url, { master = false, mp4 = false } = {}) {
  try {
    const parsed = new URL(url);
    if (parsed.origin === video.origin) return;
    video.origin = parsed.origin;
    if (master && parsed.pathname.endsWith('/master.m3u8')) {
      video.hlsUrl = url;
      video.expiresAt = expiryOf(url);
    }
    if (mp4) video.mp4Url = url;
    scheduleSave();
  } catch {
    /* ignore */
  }
}

async function openUpstreamCandidates(candidates, opts) {
  let lastErr = null;
  for (const url of candidates) {
    try {
      const up = await openUpstream(url, opts);
      if (up.res.statusCode >= 200 && up.res.statusCode < 300) return { res: up.res, url };
      up.res.resume();
      lastErr = new Error(`Upstream HTTP ${up.res.statusCode}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Upstream request failed');
}

async function fetchManifestFirst(candidates) {
  return new Promise((resolve, reject) => {
    let pending = candidates.length;
    let settled = false;
    const failures = [];

    const finish = (err, result, res) => {
      if (settled) {
        if (res && res.resume) res.resume();
        return;
      }
      if (err) {
        failures.push(err);
        pending -= 1;
        if (pending === 0) reject(failures[0] || new Error('Manifest fetch failed'));
        return;
      }
      settled = true;
      resolve(result);
    };

    for (const url of candidates) {
      openUpstream(url, { method: 'GET', headers: upstreamHeaders(), timeoutMs: 8000 })
        .then(async (up) => {
          if (up.res.statusCode !== 200) {
            finish(new Error(`Upstream HTTP ${up.res.statusCode}`), null, up.res);
            return;
          }
          try {
            const buf = await readBody(up.res, MAX_MANIFEST_BYTES);
            finish(null, { text: buf.toString('utf8'), url }, up.res);
          } catch (err) {
            finish(err, null, up.res);
          }
        })
        .catch((err) => finish(err, null, null));
    }
  });
}

async function fetchManifest(video, pathname, directUrl) {
  const isMaster = pathname.endsWith('/master.m3u8');
  let candidates = urlCandidates(directUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text, url } = await fetchManifestFirst(candidates);
      noteWorkingHost(video, url, { master: isMaster });
      return { text, url };
    } catch (err) {
      const code = /HTTP (\d+)/.exec(err.message);
      if (attempt === 0 && code && [403, 404, 410].includes(Number(code[1]))) {
        log('warn', `Manifest ${pathname} returned HTTP ${code[1]}; refreshing signed links for ${video.key}`);
        await resolveVideo(video, { force: true });
        const next = await refreshSignedUrl(video, pathname);
        candidates = urlCandidates(next || (isMaster ? video.hlsUrl : video.origin + pathname) || directUrl);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Manifest fetch failed after refresh');
}

// ---------------------------------------------------------------------------
// Client tracking
// ---------------------------------------------------------------------------

function getClient(req) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  let c = clients.get(ip);
  if (!c) {
    c = {
      ip,
      userAgent: req.headers['user-agent'] || '',
      firstSeen: Date.now(),
      lastSeen: Date.now(),
      requests: 0,
      active: 0,
      bytesSent: 0,
      errors: 0,
      videos: new Set(),
      lastEvent: null
    };
    clients.set(ip, c);
    log('info', `Client connected: ${ip}`, { userAgent: c.userAgent.slice(0, 120) });
  }
  c.lastSeen = Date.now();
  if (req.headers['user-agent']) c.userAgent = req.headers['user-agent'];
  return c;
}

function serializeClients() {
  const now = Date.now();
  return Array.from(clients.values())
    .sort((a, b) => b.active - a.active || b.lastSeen - a.lastSeen)
    .map((c) => ({
      ip: c.ip,
      userAgent: c.userAgent.slice(0, 200),
      online: c.active > 0 || now - c.lastSeen < CLIENT_ONLINE_MS,
      activeStreams: c.active,
      requests: c.requests,
      bytesSent: c.bytesSent,
      videos: Array.from(c.videos),
      firstSeen: new Date(c.firstSeen).toISOString(),
      lastSeen: new Date(c.lastSeen).toISOString(),
      lastSeenAgoSec: Math.round((now - c.lastSeen) / 1000),
      lastRequest: c.lastRequest || null,
      recentRequests: (c.requestLog || []).slice(-10),
      lastEvent: c.lastEvent || null
    }));
}

function pruneClients() {
  const now = Date.now();
  for (const [ip, c] of clients) {
    if (c.active === 0 && now - c.lastSeen > 24 * 60 * 60 * 1000) clients.delete(ip);
  }
}

function beginTrack(req, res, video) {
  const client = getClient(req);
  const track = { bytes: 0, done: false, status: 0 };
  const path = new URL(req.url, 'http://localhost').pathname;
  const startedAt = Date.now();
  const entry = {
    time: new Date().toISOString(),
    ip: client.ip,
    video: video ? video.key : null,
    method: req.method,
    path,
    status: 0,
    bytes: 0,
    ms: 0
  };
  client.lastRequest = entry;
  client.requestLog = client.requestLog || [];
  client.requestLog.push(entry);
  if (client.requestLog.length > 20) client.requestLog.shift();

  client.requests += 1;
  client.active += 1;
  client.lastSeen = Date.now();
  if (video) {
    client.videos.add(video.key);
    video.requests += 1;
    stats.hlsRequests += 1;
  }
  const finalize = () => {
    if (track.done) return;
    track.done = true;
    entry.status = track.status || res.statusCode || 0;
    entry.bytes = track.bytes;
    entry.ms = Date.now() - startedAt;
    client.active = Math.max(0, client.active - 1);
    client.lastSeen = Date.now();
    client.bytesSent += track.bytes;
    stats.bytesSent += track.bytes;
    if (video) video.bytesSent += track.bytes;
    recentRequests.push(entry);
    if (recentRequests.length > 200) recentRequests.shift();
  };
  res.once('finish', finalize);
  res.once('close', finalize);
  return { client, track, finalize };
}

function pipeUpstream(req, res, upRes, track, video) {
  const code = upRes.statusCode;
  if (code >= 400) {
    upRes.resume();
    const msg = `Upstream HTTP ${code}`;
    if (video) video.lastError = msg;
    throw new Error(msg);
  }
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges'
  };
  for (const h of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'last-modified',
    'etag',
    'cache-control'
  ]) {
    if (upRes.headers[h]) headers[h] = upRes.headers[h];
  }
  if (!headers['cache-control']) headers['cache-control'] = 'private, max-age=30';
  res.writeHead(code, headers);
  track.status = code;
  if (req.method === 'HEAD') {
    upRes.resume();
    res.end();
    return;
  }
  upRes.on('data', (chunk) => {
    track.bytes += chunk.length;
  });
  upRes.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.once('close', () => {
    if (!upRes.complete) upRes.destroy();
  });
  upRes.pipe(res);
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleHls(req, res, video, after) {
  if (video.hasVideo === false) {
    sendText(res, 404, 'No video source');
    return;
  }
  if (!video.hlsUrl) await resolveVideo(video);
  if (!video.hlsUrl) {
    sendText(res, 404, 'HLS is not available for this video');
    return;
  }
  const pathPart = after.split('?')[0];
  const { track } = beginTrack(req, res, video);

  // external URL passthrough (rare; only whitelisted Pawchive hosts)
  if (pathPart === '/__ext') {
    const u = new URL(req.url, 'http://localhost').searchParams.get('u');
    let target;
    try {
      target = new URL(u);
    } catch {
      sendText(res, 400, 'Bad proxy target');
      return;
    }
    if (!/^https?:$/.test(target.protocol) || !isAllowedHost(target.hostname, video)) {
      sendText(res, 403, 'Host not allowed');
      return;
    }
    const up = await openUpstream(target.href, { method: req.method, headers: upstreamHeaders(req), timeoutMs: 30000 });
    pipeUpstream(req, res, up.res, track, video);
    return;
  }

  const isMasterLocal = pathPart === '/master.m3u8';
  const isManifest = /\.m3u8$/i.test(pathPart);

  if (isManifest) {
    if (isMasterLocal) await resolveVideo(video);
    const upstreamUrl = isMasterLocal ? video.hlsUrl : video.origin + after;
    let actualPath;
    try {
      actualPath = new URL(upstreamUrl).pathname;
    } catch {
      sendText(res, 502, 'Invalid upstream URL');
      return;
    }
    const { text, url } = await fetchManifest(video, actualPath, upstreamUrl);
    const rewritten = rewritePlaylist(text, video, url);
    track.bytes = Buffer.byteLength(rewritten);
    track.status = 200;
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*'
    });
    res.end(rewritten);
    return;
  }

  const upstreamUrl = video.origin + after;
  let actualPath;
  try {
    actualPath = new URL(upstreamUrl).pathname;
  } catch {
    sendText(res, 502, 'Invalid upstream URL');
    return;
  }

  let upRes;
  let url;
  try {
    ({ res: upRes, url } = await openUpstreamCandidates(urlCandidates(upstreamUrl), {
      method: req.method,
      headers: upstreamHeaders(req),
      timeoutMs: 15000
    }));
    noteWorkingHost(video, url, { master: false });
  } catch (err) {
    const code = /HTTP (\d+)/.exec(err.message);
    if (code && [403, 404, 410].includes(Number(code[1]))) {
      log('warn', `Stream ${actualPath} returned HTTP ${code[1]}; refreshing signed link for ${video.key}`);
      await resolveVideo(video, { force: true });
      const next = await refreshSignedUrl(video, actualPath);
      try {
        ({ res: upRes, url } = await openUpstreamCandidates(urlCandidates(next || video.origin + actualPath), {
          method: req.method,
          headers: upstreamHeaders(req),
          timeoutMs: 15000
        }));
        noteWorkingHost(video, url, { master: false });
      } catch (err2) {
        log('error', `Upstream retry failed for ${video.key} ${actualPath}: ${err2.message}`);
        sendText(res, 502, 'Upstream connection failed');
        return;
      }
    } else {
      log('error', `Upstream request failed for ${video.key} ${actualPath}: ${err.message}`);
      sendText(res, 502, 'Upstream connection failed');
      return;
    }
  }

  try {
    pipeUpstream(req, res, upRes, track, video);
  } catch (err) {
    if (video) video.lastError = err.message;
    log('error', `Stream error for ${video.key} ${actualPath} from ${req.socket.remoteAddress}: ${err.message}`);
    sendText(res, 502, err.message);
  }
}

function upstreamHeadersWithoutRange(req) {
  const h = upstreamHeaders(req);
  delete h.range;
  return h;
}

async function handleMp4(req, res, video) {
  if (video.hasVideo === false) {
    sendText(res, 404, 'No video source');
    return;
  }
  if (!video.mp4Url) await resolveVideo(video);
  if (!video.mp4Url) {
    sendText(res, 404, 'MP4 is not available for this video');
    return;
  }
  const { track } = beginTrack(req, res, video);

  let refreshed = false;
  let lastErr = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of urlCandidates(video.mp4Url)) {
      const rangeModes = req.headers.range ? [true, false] : [false];
      for (const allowRange of rangeModes) {
        try {
          const up = await openUpstream(url, {
            method: req.method,
            headers: allowRange ? upstreamHeaders(req) : upstreamHeadersWithoutRange(req),
            timeoutMs: 20000
          });
          const code = up.res.statusCode;
          if (code === 416 && allowRange) {
            up.res.resume();
            continue;
          }
          if ([401, 403, 404, 410].includes(code)) {
            up.res.resume();
            lastErr = new Error(`Upstream HTTP ${code}`);
            continue;
          }
          if (code >= 200 && code < 300) {
            noteWorkingHost(video, url, { mp4: true });
            try {
              pipeUpstream(req, res, up.res, track, video);
            } catch (err) {
              log('error', `MP4 stream error for ${video.key}: ${err.message}`);
              sendText(res, 502, err.message);
            }
            return;
          }
          up.res.resume();
          lastErr = new Error(`Upstream HTTP ${code}`);
        } catch (err) {
          lastErr = err;
        }
      }
    }

    if (!refreshed) {
      refreshed = true;
      log('warn', `MP4 refresh for ${video.key}: ${lastErr ? lastErr.message : 'no candidate worked'}`);
      await resolveVideo(video, { force: true });
      continue;
    }

    log('error', `MP4 stream failed for ${video.key}: ${lastErr ? lastErr.message : 'unknown'}`);
    sendText(res, 502, lastErr ? lastErr.message : 'Upstream MP4 request failed');
    return;
  }
}

const thumbCache = new Map();

async function handleThumb(req, res, video) {
  const key = video.thumbnailUrl;
  const cached = thumbCache.get(key);
  if (cached) {
    res.writeHead(200, {
      'content-type': cached.contentType,
      'content-length': cached.buffer.length,
      'cache-control': 'public, max-age=600',
      'access-control-allow-origin': '*'
    });
    res.end(cached.buffer);
    return;
  }
  if (!video.thumbnailUrl) {
    sendText(res, 404, 'No thumbnail');
    return;
  }
  try {
    const up = await openUpstream(video.thumbnailUrl, { method: 'GET', headers: upstreamHeaders(), timeoutMs: 20000 });
    if (up.res.statusCode !== 200) {
      const code = up.res.statusCode;
      up.res.resume();
      sendText(res, code >= 400 ? code : 502, 'Thumbnail upstream error');
      return;
    }
    const buf = await readBody(up.res, MAX_THUMB_BYTES);
    const contentType = up.res.headers['content-type'] || 'image/png';
    thumbCache.set(key, { buffer: buf, contentType });
    if (thumbCache.size > 16) {
      const first = thumbCache.keys().next().value;
      thumbCache.delete(first);
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': buf.length,
      'cache-control': 'public, max-age=600',
      'access-control-allow-origin': '*'
    });
    res.end(buf);
  } catch (err) {
    log('warn', `Thumbnail fetch failed for ${video.key}: ${err.message}`);
    sendText(res, 502, 'Thumbnail fetch failed');
  }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

function videoStatus(video) {
  return {
    key: video.key,
    channelId: video.channelId,
    channelName: video.channelName,
    postId: video.postId,
    postUrl: video.postUrl,
    title: video.title,
    thumb: video.thumbnailUrl ? `/thumb/${video.key}` : null,
    published: video.published,
    publishedAt: video.published && Number.isFinite(Date.parse(video.published)) ? Date.parse(video.published) : null,
    fileName: video.fileName,
    resolved: Boolean(video.hlsUrl || video.mp4Url),
    available: video.hasVideo !== false && Boolean(video.hlsUrl || video.mp4Url),
    hls: video.hlsUrl ? `/hls/${video.key}/master.m3u8` : null,
    mp4: video.mp4Url ? `/file/${video.key}` : null,
    formats: video.hlsUrl ? ['HLS'] : [],
    mp4Available: Boolean(video.mp4Url),
    mp4Duration: Number.isFinite(video.mp4Duration) ? Math.round(video.mp4Duration) : null,
    mp4Reliable: video.mp4Reliable === true,
    linkExpiresAt: video.expiresAt ? new Date(video.expiresAt * 1000).toISOString() : null,
    sourceResolvedAt: video.resolvedAt ? new Date(video.resolvedAt).toISOString() : null,
    lastResolveError: video.lastResolveError,
    hasVideo: video.hasVideo
  };
}

function buildLibrary() {
  const channels = [...channelState.values()].map((channel) => {
    const items = [...videos.values()].filter((video) => video.channelId === channel.id);
    return {
      id: channel.id,
      name: channel.name,
      url: channel.url,
      videoCount: items.filter((video) => video.hasVideo !== false && (video.hlsUrl || video.mp4Url)).length,
      lastChecked: channel.lastChecked ? new Date(channel.lastChecked).toISOString() : null
    };
  });
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    channels,
    videos: [...videos.values()].map(videoStatus)
  };
}

function buildStatus() {
  const library = buildLibrary();
  const lan = advertisedLan(activePort);
  const allClients = serializeClients();
  let supervision = { supervised: false, supervisorPid: null, restarts: 0 };
  try {
    const sup = JSON.parse(fs.readFileSync(SUPERVISOR_FILE, 'utf8'));
    if (sup && sup.childPid === process.pid) {
      supervision = { supervised: true, supervisorPid: sup.pid, restarts: sup.restarts || 0 };
    }
  } catch {
    /* not supervised or no supervisor file */
  }
  return {
    ok: true,
    name: APP_NAME,
    version: APP_VERSION,
    publicUrl: PUBLIC_URL || null,
    startedAt: new Date(stats.startedAt).toISOString(),
    uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000),
    supervised: supervision.supervised,
    supervisorPid: supervision.supervisorPid,
    restartCount: supervision.restarts,
    bindHost: HOST,
    port: activePort,
    localhostUrl: `http://localhost:${activePort}`,
    lanUrls: lan.urls,
    lanAddresses: lan.addresses,
    primaryLanUrl: lan.primaryUrl,
    clients: allClients,
    onlineClients: allClients.filter((c) => c.online).length,
    activeStreams: allClients.reduce((n, c) => n + c.activeStreams, 0),
    recentRequests: recentRequests.slice(-100),
    recentAccess: recentAccess.slice(-100),
    lanChangedAt: lastLanChangeAt ? new Date(lastLanChangeAt).toISOString() : null,
    previousLanUrl: lastLanInfo && lastLanInfo.previousPrimaryUrl ? lastLanInfo.previousPrimaryUrl : null,
    totals: {
      bytesSent: stats.bytesSent,
      hlsRequests: stats.hlsRequests,
      errors: stats.errors
    },
    channels: library.channels,
    videos: library.videos
  };
}

async function readRequestBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SESSION_COOKIE = 'streamly_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let authData = { users: [], sessions: {} };
let authLoaded = false;

function loadAuth() {
  if (authLoaded) return;
  authLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    authData = {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
    };
  } catch {
    authData = { users: [], sessions: {} };
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function saveAuth() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${AUTH_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(authData));
  fs.renameSync(tmp, AUTH_FILE);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function isHttps(req) {
  return req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);
}

function sessionCookie(token, req, maxAgeMs) {
  const maxAge = Math.floor((maxAgeMs || SESSION_TTL_MS) / 1000);
  const parts = [`${SESSION_COOKIE}=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAge}`];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

const CLEAR_COOKIE = `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;

function createSession(usernameLower) {
  const token = crypto.randomBytes(32).toString('base64url');
  authData.sessions[hashToken(token)] = { usernameLower, expires: Date.now() + SESSION_TTL_MS };
  saveAuth();
  return token;
}

function getSessionUsername(req) {
  const token = parseCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const hash = hashToken(token);
  const session = authData.sessions[hash];
  if (!session) return null;
  if (session.expires < Date.now()) {
    delete authData.sessions[hash];
    saveAuth();
    return null;
  }
  const user = authData.users.find((entry) => entry.usernameLower === session.usernameLower);
  return user ? user.username : null;
}

function requireUser(req, res) {
  const username = getSessionUsername(req);
  if (!username) {
    sendJson(res, 401, { ok: false, error: 'Sign in to continue' });
    return null;
  }
  return username;
}

function passwordMatches(password, salt, hash) {
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

async function readJsonBody(req) {
  try {
    const raw = await readRequestBody(req);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function validateCredentials(payload) {
  const username = String(payload && payload.username ? payload.username : '').trim();
  const password = String(payload && payload.password ? payload.password : '');
  const confirm = String(payload && payload.confirm ? payload.confirm : '');
  if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) {
    return { error: 'Username must be 3-32 characters using letters, numbers, or underscores.' };
  }
  if (password.length < 8 || password.length > 128) {
    return { error: 'Password must be between 8 and 128 characters.' };
  }
  if (confirm !== password) {
    return { error: 'Passwords do not match.' };
  }
  return { username, password, lower: username.toLowerCase() };
}

async function handleApi(req, res, pathname) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Range'
    });
    res.end();
    return;
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const username = getSessionUsername(req);
    if (!username) {
      sendJson(res, 401, { ok: false, error: 'Sign in to continue' });
      return;
    }
    sendJson(res, 200, { ok: true, user: { username } });
    return;
  }

  if (pathname === '/api/auth/signup' && req.method === 'POST') {
    const payload = await readJsonBody(req);
    const valid = validateCredentials(payload);
    if (valid.error) {
      sendJson(res, 400, { ok: false, error: valid.error });
      return;
    }
    if (authData.users.some((entry) => entry.usernameLower === valid.lower)) {
      sendJson(res, 409, { ok: false, error: 'That username is already taken.' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(valid.password, salt, 64).toString('hex');
    authData.users.push({ username: valid.username, usernameLower: valid.lower, salt, hash, createdAt: Date.now() });
    const token = createSession(valid.lower);
    sendJson(res, 200, { ok: true, user: { username: valid.username } }, { 'set-cookie': sessionCookie(token, req) });
    return;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const payload = await readJsonBody(req);
    const username = String(payload && payload.username ? payload.username : '').trim();
    const password = String(payload && payload.password ? payload.password : '');
    const lower = username.toLowerCase();
    const entry = authData.users.find((user) => user.usernameLower === lower);
    if (!entry || !passwordMatches(password, entry.salt, entry.hash)) {
      sendJson(res, 401, { ok: false, error: 'Invalid username or password.' });
      return;
    }
    const token = createSession(lower);
    sendJson(res, 200, { ok: true, user: { username: entry.username } }, { 'set-cookie': sessionCookie(token, req) });
    return;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const token = parseCookie(req, SESSION_COOKIE);
    if (token) {
      delete authData.sessions[hashToken(token)];
      saveAuth();
    }
    sendJson(res, 200, { ok: true }, { 'set-cookie': CLEAR_COOKIE });
    return;
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    if (!requireUser(req, res)) return;
    sendJson(res, 200, buildStatus());
    return;
  }

  if (pathname === '/api/library' && req.method === 'GET') {
    if (!requireUser(req, res)) return;
    sendJson(res, 200, buildLibrary());
    return;
  }

  if (pathname === '/api/logs' && req.method === 'GET') {
    if (!requireUser(req, res)) return;
    const u = new URL(req.url, 'http://localhost');
    const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit') || 100)));
    const level = u.searchParams.get('level');
    let entries = logBuffer;
    if (level) entries = entries.filter((e) => e.level === level);
    sendJson(res, 200, { ok: true, entries: entries.slice(-limit).reverse() });
    return;
  }

  if (pathname === '/api/refresh' && req.method === 'POST') {
    if (!requireUser(req, res)) return;
    await refreshChannels({ force: true, resolve: true });
    log('info', 'Library refreshed on request');
    sendJson(res, 200, buildLibrary());
    return;
  }

  const videoMatch = pathname.match(/^\/api\/video\/([^/]+)$/);
  if (videoMatch && req.method === 'GET') {
    if (!requireUser(req, res)) return;
    const video = videos.get(decodeURIComponent(videoMatch[1]));
    if (!video) {
      sendJson(res, 404, { ok: false, error: 'Unknown video' });
      return;
    }
    await ensureMp4Metadata(video);
    await resolveVideo(video);
    sendJson(res, 200, videoStatus(video));
    return;
  }

if (pathname === '/api/client-event' && req.method === 'POST') {
    let payload = null;
    try {
      const raw = await readRequestBody(req);
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const event = payload && payload.event ? String(payload.event).slice(0, 40) : 'unknown';
    const videoKey = payload && payload.video ? String(payload.video).slice(0, 50) : 'unknown';
    const t = Number(payload && payload.currentTime);
    const d = Number(payload && payload.duration);
    const c = clients.get(ip);
    if (c) {
      c.lastEvent = {
        event,
        video: videoKey,
        time: new Date().toISOString(),
        currentTime: Number.isFinite(t) ? t : null,
        duration: Number.isFinite(d) ? d : null
      };
    }
    log('info', `Playback event ${videoKey} ${event} t=${Number.isFinite(t) ? t.toFixed(1) : '?'}${Number.isFinite(d) ? '/' + d : ''}`, { ip });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/client-error' && req.method === 'POST') {
    let payload = null;
    try {
      const raw = await readRequestBody(req);
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const message = payload && payload.message ? String(payload.message).slice(0, 500) : 'Unknown client error';
    const videoKey = payload && payload.video ? String(payload.video).slice(0, 50) : 'unknown';
    const c = clients.get(ip);
    if (c) c.errors += 1;
    log('error', `Client playback error (${videoKey}): ${message}`, { ip });
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed');
    return;
  }
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=300',
      'access-control-allow-origin': '*'
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

async function requestHandler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }
  const pathname = url.pathname;

  const accessIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const accessStart = Date.now();
  let accessDone = false;
  let accessBytes = 0;
  const chunkLength = (chunk) => {
    if (!chunk) return 0;
    if (Buffer.isBuffer(chunk)) return chunk.length;
    if (typeof chunk === 'string') return Buffer.byteLength(chunk);
    if (chunk instanceof Uint8Array) return chunk.byteLength;
    return Buffer.byteLength(String(chunk));
  };
  const rawWrite = res.write.bind(res);
  res.write = (chunk, encoding, cb) => {
    accessBytes += chunkLength(chunk);
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    return rawWrite(chunk, encoding, cb);
  };
  const rawEnd = res.end.bind(res);
  res.end = (chunk, encoding, cb) => {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = null;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    accessBytes += chunkLength(chunk);
    return rawEnd(chunk, encoding, cb);
  };
  const accessFinalize = (incomplete) => {
    if (accessDone) return;
    accessDone = true;
    const status = res.statusCode || 0;
    const skip =
      pathname.startsWith('/api/status') ||
      pathname.startsWith('/api/library') ||
      pathname.startsWith('/api/video/') ||
      pathname.startsWith('/api/logs') ||
      pathname.startsWith('/api/client-event') ||
      pathname.startsWith('/api/client-error');
    if (skip) return;
    recentAccess.push({
      time: new Date().toISOString(),
      ip: accessIp,
      method: req.method,
      path: pathname,
      status,
      ms: Date.now() - accessStart,
      bytes: accessBytes,
      userAgent: (req.headers['user-agent'] || '').slice(0, 200)
    });
    if (recentAccess.length > 200) recentAccess.shift();
    if (status >= 400 || incomplete) {
      log('warn', `HTTP ${status} ${req.method} ${pathname} from ${accessIp}${incomplete ? ' (incomplete)' : ''} (${Date.now() - accessStart}ms)`);
    }
  };
  res.once('finish', () => accessFinalize(false));
  res.once('close', () => accessFinalize(!res.writableFinished));

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Range',
      'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges'
    });
    res.end();
    return;
  }

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    if (pathname.startsWith('/hls/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }
      if (!getSessionUsername(req)) {
        sendText(res, 401, 'Unauthorized');
        return;
      }
      const keyEnd = pathname.indexOf('/', 5);
      const key = keyEnd === -1 ? pathname.slice(5) : pathname.slice(5, keyEnd);
      const video = videos.get(key);
      if (!video) {
        sendText(res, 404, 'Unknown video');
        return;
      }
      let after = req.url.slice('/hls/'.length + key.length);
      if (!after.startsWith('/')) after = '/' + after;
      await handleHls(req, res, video, after);
      return;
    }

    if (pathname.startsWith('/file/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }
      if (!getSessionUsername(req)) {
        sendText(res, 401, 'Unauthorized');
        return;
      }
      const key = pathname.slice('/file/'.length).split('/')[0];
      const video = videos.get(key);
      if (!video) {
        sendText(res, 404, 'Unknown video');
        return;
      }
      await handleMp4(req, res, video);
      return;
    }

    if (pathname.startsWith('/thumb/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }
      if (!getSessionUsername(req)) {
        sendText(res, 401, 'Unauthorized');
        return;
      }
      const key = pathname.slice('/thumb/'.length).split('/')[0];
      const video = videos.get(key);
      if (!video) {
        sendText(res, 404, 'Unknown video');
        return;
      }
      await handleThumb(req, res, video);
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    if (!res.headersSent) {
      sendText(res, 502, `Proxy error: ${err.message}`);
    } else if (!res.destroyed) {
      res.destroy();
    }
    log('error', `Request error ${req.method} ${pathname}: ${err.message}`);
  }
}

function listenWithFallback(srv, startPort, host, tries = 100) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    const attempt = () => {
      const onError = (err) => {
        srv.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && port < startPort + tries) {
          port += 1;
          attempt();
          return;
        }
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        resolve(port);
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, host);
    };
    attempt();
  });
}

function writeRunFile(port) {
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    const lan = advertisedLan(port);
    fs.writeFileSync(
      RUN_FILE,
      JSON.stringify(
        {
          pid: process.pid,
          port,
          host: HOST,
          localhostUrl: `http://localhost:${port}`,
          lanUrls: lan.urls,
primaryLanUrl: lan.primaryUrl,
    publicUrl: PUBLIC_URL || null,
          startedAt: new Date(stats.startedAt).toISOString()
        },
        null,
        2
      )
    );
  } catch (err) {
    log('warn', `Could not write run file: ${err.message}`);
  }
}

function removeRunFile() {
  try {
    if (!fs.existsSync(RUN_FILE)) return;
    const data = JSON.parse(fs.readFileSync(RUN_FILE, 'utf8'));
    if (data.pid === process.pid) fs.unlinkSync(RUN_FILE);
  } catch {
    /* ignore */
  }
}

function updateLanTracking() {
  if (!activePort) return;
  const lan = advertisedLan(activePort);
  const signature = `${lan.primaryUrl || ''}|${lan.urls.join(',')}|${lan.addresses.map((a) => `${a.address}:${a.name}`).join(';')}`;
  if (!lastLanInfo) {
    lastLanInfo = {
      signature,
      primaryUrl: lan.primaryUrl,
      urls: lan.urls,
      addresses: lan.addresses,
      changedAt: Date.now()
    };
    return;
  }
  if (signature === lastLanInfo.signature) return;
  log('warn', `LAN access URL changed from ${lastLanInfo.primaryUrl || 'unknown'} to ${lan.primaryUrl || 'unknown'}`);
  lastLanInfo = {
    signature,
    primaryUrl: lan.primaryUrl,
    urls: lan.urls,
    addresses: lan.addresses,
    changedAt: Date.now(),
    previousPrimaryUrl: lastLanInfo.primaryUrl
  };
  lastLanChangeAt = Date.now();
  writeRunFile(activePort);
  log('info', `Current LAN URLs: ${lan.urls.join(', ')}`);
}

async function startServer(portArg) {
  loadLibrary();
  loadAuth();
  stats = { bytesSent: 0, hlsRequests: 0, errors: 0, startedAt: Date.now() };
  recentRequests.length = 0;
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  server = http.createServer((req, res) => {
    requestHandler(req, res).catch((err) => {
      log('error', `Unhandled request error: ${err.message}`);
      try {
        sendText(res, 500, 'Internal server error');
      } catch {
        /* ignore */
      }
    });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;
  server.requestTimeout = 0;
  server.on('clientError', (err, socket) => {
    log('warn', `HTTP client error: ${err.message}`);
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    } catch {
      /* ignore */
    }
  });
  server.on('dropRequest', (req, socket) => {
    log('warn', `Dropping request ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  });
  process.on('exit', (code) => {
    try {
      saveLibrary();
    } catch {
      /* ignore */
    }
    try {
      fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] INFO Process exiting (code=${code})\n`);
    } catch {
      /* ignore */
    }
  });

  const startPort = Number.isFinite(portArg) && portArg > 0 ? portArg : DEFAULT_PORT;
  activePort = await listenWithFallback(server, startPort, HOST);
  writeRunFile(activePort);
  updateLanTracking();

  const lan = advertisedLan(activePort);
  log('info', `${APP_NAME} v${APP_VERSION} started on ${HOST}:${activePort} (pid ${process.pid})`);
  console.log('');
  console.log(`  ${APP_NAME} is running`);
  console.log(`  Local:    http://localhost:${activePort}`);
  if (lan.primaryUrl) console.log(`  LAN:      ${lan.primaryUrl}`);
  if (lan.urls.length > 1) console.log(`  Also:     ${lan.urls.slice(1).join(', ')}`);
  console.log('  Stop:     node server.js stop');
  console.log('');

  // Refresh creator pages and resolve new/expired links in the background.
  const refresh = () => refreshChannels({ force: false, resolve: true }).catch(() => {});
  setTimeout(refresh, 1000).unref();
  const channelInterval = setInterval(refresh, CHANNEL_POLL_MS);
  channelInterval.unref();

  const interval = setInterval(pruneClients, 10 * 60 * 1000);
  interval.unref();
  const lanInterval = setInterval(updateLanTracking, 30000);
  lanInterval.unref();

  const shutdown = (signal) => {
    log('info', `Shutting down (${signal})`);
    clearInterval(interval);
    clearInterval(channelInterval);
    clearInterval(lanInterval);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveLibrary();
    try {
      server.close();
    } catch {
      /* ignore */
    }
    removeRunFile();
    try {
      agents['https:'].destroy();
      agents['http:'].destroy();
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(0), 150).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    log('error', `Uncaught exception: ${err.message}`);
  });
  process.on('unhandledRejection', (err) => {
    log('error', `Unhandled rejection: ${err && err.message ? err.message : String(err)}`);
  });
}

// ---------------------------------------------------------------------------
// CLI management
// ---------------------------------------------------------------------------

function readRunFile() {
  try {
    return JSON.parse(fs.readFileSync(RUN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fetchStatusLocal(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/status', timeout: 2500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function tryTermuxWakeLock() {
  try {
    execFileSync('termux-wake-lock', { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function printKeepAliveTips() {
  console.log('');
  console.log('Keep-alive notes:');
  console.log('  - Use `node server.js start` (supervised, auto-restart), not a foreground terminal session.');
  console.log(
    '  - Termux wake lock: ' +
      (tryTermuxWakeLock() ? 'requested (Termux:API).' : 'termux-wake-lock not found; install Termux:API or keep the app awake manually.')
  );
  console.log('  - Keep Termux in recents, disable battery optimization for Termux, and avoid swipe/force-stop if you need it to survive backgrounding.');
  console.log('  - Android can still kill Termux when it is closed/swiped/force-stopped. There is no reliable in-app bypass; for guaranteed uptime run the server on an always-on device (Pi/old laptop/VPS) - see deploy/README.md.');
}

async function cmdKeepalive() {
  const sup = readSupervisorFile();
  const run = readRunFile();
  const supAlive = sup && pidAlive(sup.pid);
  const runAlive = run && pidAlive(run.pid);
  if (!supAlive && !runAlive) {
    console.log('Server is not running; starting it...');
    await cmdStart(null);
  } else {
    console.log(`${APP_NAME} is running${supAlive ? ' (supervised, auto-restart enabled)' : ' (not supervised)'}.`);
  }
  printKeepAliveTips();
}

function readSupervisorFile() {
  try {
    return JSON.parse(fs.readFileSync(SUPERVISOR_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function removeSupervisorFile() {
  try {
    if (fs.existsSync(SUPERVISOR_FILE)) fs.unlinkSync(SUPERVISOR_FILE);
  } catch {
    /* ignore */
  }
}

function waitForPidExit(pid, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (!pidAlive(pid) || Date.now() >= deadline) resolve(!pidAlive(pid));
      else setTimeout(tick, 100);
    };
    tick();
  });
}

function runSupervisor(desiredPort) {
  let child = null;
  let restarts = 0;
  let shuttingDown = false;
  let restartTimer = null;

  fs.mkdirSync(RUN_DIR, { recursive: true });
  const writeSupervisor = (childPid) => {
    try {
      fs.writeFileSync(
        SUPERVISOR_FILE,
        JSON.stringify(
          {
            pid: process.pid,
            port: desiredPort,
            childPid: childPid || null,
            restarts,
            startedAt: new Date().toISOString()
          },
          null,
          2
        )
      );
    } catch (err) {
      log('warn', `Could not write supervisor file: ${err.message}`);
    }
  };

  const spawnChild = () => {
    if (shuttingDown) return;
    log('info', `Starting server on port ${desiredPort} (supervisor ${process.pid})`);
    child = spawn(process.execPath, [__filename, 'run', '--port', String(desiredPort)], {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit']
    });
    writeSupervisor(child.pid);
    child.on('error', (err) => {
      log('error', `Server process error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      log('error', `Server process exited (code=${code}, signal=${signal}); restarting.`);
      restarts += 1;
      writeSupervisor(null);
      if (restarts > 30) {
        log('error', 'Server restart limit reached; not restarting automatically. Check logs and run `node server.js start`.');
        removeRunFile();
        removeSupervisorFile();
        process.exit(1);
        return;
      }
      restartTimer = setTimeout(() => {
        if (shuttingDown) return;
        spawnChild();
      }, Math.min(30000, 2000 * Math.min(5, restarts + 1)));
    });
  };

  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `Supervisor shutting down (${signal})`);
    if (restartTimer) clearTimeout(restartTimer);
    const childToKill = child;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      removeSupervisorFile();
      process.exit(0);
    };
    if (childToKill) {
      childToKill.once('exit', finish);
      try {
        childToKill.kill('SIGTERM');
      } catch {
        finish();
      }
      setTimeout(() => {
        try {
          childToKill.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish();
      }, 3000).unref();
    } else {
      finish();
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (err) => log('error', `Supervisor uncaught exception: ${err.message}`));

  writeSupervisor(null);
  spawnChild();
}

async function cmdStart(portArg) {
  const sup = readSupervisorFile();
  if (sup && pidAlive(sup.pid)) {
    console.log(`${APP_NAME} is already running (supervised, supervisor pid ${sup.pid}).`);
    const run = readRunFile();
    if (run && pidAlive(run.pid)) printUrls(run);
    else console.log(`  Desired port: ${sup.port}`);
    return;
  }
  // If a direct (unsupervised) server is running, stop it so the new
  // instance can be supervised with auto-restart.
  const existing = readRunFile();
  if (existing && pidAlive(existing.pid)) {
    try {
      process.kill(existing.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
    await waitForPidExit(existing.pid, 5000);
    removeRunFile();
  }
  removeSupervisorFile();

  fs.mkdirSync(LOG_DIR, { recursive: true });
  const outFd = fs.openSync(DAEMON_LOG, 'a');
  const child = spawn(process.execPath, [__filename, 'supervise', '--port', String(portArg || DEFAULT_PORT)], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: process.env
  });
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const supFile = readSupervisorFile();
    const run = readRunFile();
    if (supFile && supFile.pid === child.pid && pidAlive(supFile.pid) && run && pidAlive(run.pid)) {
      const status = await fetchStatusLocal(run.port);
      if (status) {
        console.log(`${APP_NAME} started (supervised, supervisor pid ${supFile.pid}, server pid ${run.pid}).`);
        printUrls(run);
        console.log('  Auto-restart: enabled');
        printKeepAliveTips();
        return;
      }
    }
    if (!pidAlive(child.pid)) break;
  }
  console.error(`${APP_NAME} failed to start. Check logs: ${LOG_FILE} / ${DAEMON_LOG}`);
  process.exitCode = 1;
}

function printUrls(run) {
  console.log(`  Local:  ${run.localhostUrl}`);
  if (run.primaryLanUrl) console.log(`  LAN:    ${run.primaryLanUrl}`);
  if (run.lanUrls && run.lanUrls.length > 1) console.log(`  Also:   ${run.lanUrls.slice(1).join(', ')}`);
  console.log(`  Port:   ${run.port} (bound to ${run.host || HOST})`);
}

async function cmdStop() {
  const sup = readSupervisorFile();
  const run = readRunFile();
  const supAlive = sup && pidAlive(sup.pid);
  const runAlive = run && pidAlive(run.pid);
  if (!supAlive && !runAlive) {
    console.log('Server is not running (no running process).');
    removeRunFile();
    removeSupervisorFile();
    return;
  }
  if (supAlive) {
    try {
      process.kill(sup.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!pidAlive(sup.pid) && (!runAlive || !pidAlive(run.pid))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const runNow = readRunFile();
  if (runNow && pidAlive(runNow.pid)) {
    try {
      process.kill(runNow.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
    await waitForPidExit(runNow.pid, 3000);
  }
  removeRunFile();
  removeSupervisorFile();
  console.log(`Stopped ${APP_NAME}.`);
}

async function cmdStatus() {
  const sup = readSupervisorFile();
  const supAlive = sup && pidAlive(sup.pid);
  const run = readRunFile();
  const runAlive = run && pidAlive(run.pid);
  if (!supAlive && !runAlive) {
    console.log('Server is not running.');
    process.exitCode = 1;
    return;
  }
  if (supAlive && !runAlive) {
    console.log(`Supervisor ${sup.pid} is running; the server child is restarting...`);
    process.exitCode = 1;
    return;
  }
  const status = await fetchStatusLocal(run.port);
  if (!status) {
    console.log(`Server process ${run.pid} is alive but not responding on port ${run.port}.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `${status.name} v${status.version} — running${supAlive ? ' (supervised, auto-restart enabled)' : ' (not supervised)'}`
  );
  if (supAlive) console.log(`  Supervisor:     ${sup.pid}  restarts: ${sup.restarts ?? 0}`);
  console.log(`  Server PID:     ${run.pid}`);
  console.log(`  Uptime:          ${status.uptimeSec}s`);
  console.log(`  Bind:            ${status.bindHost}:${status.port}`);
  console.log(`  Local URL:       ${status.localhostUrl}`);
  console.log(`  LAN URL:         ${status.primaryLanUrl || 'no LAN IPv4 detected'}`);
  if (status.lanUrls.length > 1) console.log(`  Other LAN URLs:  ${status.lanUrls.slice(1).join(', ')}`);
  if (status.lanChangedAt) {
    console.log(`  LAN URL changed: ${status.previousLanUrl || 'unknown'} -> ${status.primaryLanUrl} at ${status.lanChangedAt}`);
  }
  console.log(`  Online clients:  ${status.onlineClients} (active streams: ${status.activeStreams})`);
  console.log(`  Data sent:       ${formatBytes(status.totals.bytesSent)}`);
  console.log(`  HLS requests:    ${status.totals.hlsRequests}`);
  console.log(`  Errors logged:   ${status.totals.errors}`);
  if (status.videos.length) {
    console.log('  Videos:');
    for (const v of status.videos) {
      console.log(`    ${v.key}  post ${v.postId}  ${v.title}`);
    }
  }
  const online = status.clients.filter((c) => c.online);
  if (online.length) {
    console.log('  Connected clients:');
    for (const c of online) console.log(`    ${c.ip}  active=${c.activeStreams}  req=${c.requests}  sent=${formatBytes(c.bytesSent)}  last=${c.lastSeenAgoSec}s ago`);
  }
}

async function cmdClients() {
  const run = readRunFile();
  if (!run || !pidAlive(run.pid)) {
    console.log('Server is not running.');
    process.exitCode = 1;
    return;
  }
  const status = await fetchStatusLocal(run.port);
  if (!status) {
    console.log('Could not fetch server status.');
    process.exitCode = 1;
    return;
  }
  if (!status.clients.length) {
    console.log('No clients have connected yet.');
    return;
  }
  for (const c of status.clients) {
    console.log(`${c.ip}  ${c.online ? 'ONLINE' : 'offline'}  active=${c.activeStreams}  requests=${c.requests}  sent=${formatBytes(c.bytesSent)}  last=${c.lastSeenAgoSec}s ago`);
    console.log(`    UA: ${c.userAgent}`);
    if (c.videos.length) console.log(`    Videos: ${c.videos.join(', ')}`);
  }
}

async function cmdRequests() {
  const run = readRunFile();
  if (!run || !pidAlive(run.pid)) {
    console.log('Server is not running.');
    process.exitCode = 1;
    return;
  }
  const status = await fetchStatusLocal(run.port);
  if (!status) {
    console.log('Could not fetch server status.');
    process.exitCode = 1;
    return;
  }
  const reqs = status.recentRequests || [];
  if (!reqs.length) {
    console.log('No HLS/file requests recorded yet.');
    return;
  }
  console.log('Recent HLS/file requests (newest last):');
  for (const r of reqs) {
    console.log(
      `${r.time} ${r.ip} ${r.method} ${r.path} -> ${r.status} ${formatBytes(r.bytes)} ${r.ms}ms${r.video ? ` video=${r.video}` : ''}`
    );
  }
}

async function cmdAccess() {
  const run = readRunFile();
  if (!run || !pidAlive(run.pid)) {
    console.log('Server is not running.');
    process.exitCode = 1;
    return;
  }
  const status = await fetchStatusLocal(run.port);
  if (!status) {
    console.log('Could not fetch server status.');
    process.exitCode = 1;
    return;
  }
  const entries = status.recentAccess || [];
  if (!entries.length) {
    console.log('No access requests recorded yet.');
    return;
  }
  console.log('Recent HTTP requests (newest last):');
  for (const r of entries) {
    console.log(
      `${r.time} ${r.ip} ${r.method} ${r.path} -> ${r.status} ${formatBytes(r.bytes)} ${r.ms}ms${r.userAgent ? ` UA=${r.userAgent.slice(0, 80)}` : ''}`
    );
  }
}

function cmdLogs(countArg) {
  if (!fs.existsSync(LOG_FILE)) {
    console.log(`No log file yet at ${LOG_FILE}.`);
    return;
  }
  const lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const n = Number.isFinite(countArg) && countArg > 0 ? countArg : 50;
  console.log(lines.slice(-n).join('\n'));
}

function cmdLan(portArg) {
  const port = portArg || (readRunFile() && readRunFile().port) || DEFAULT_PORT;
  const lan = advertisedLan(port);
  if (!lan.addresses.length) {
    console.log('No LAN IPv4 address detected. Make sure Wi-Fi is connected.');
    return;
  }
  console.log(`Detected LAN IPv4 addresses (port ${port}):`);
  for (const a of lan.addresses) console.log(`  ${a.address}  (${a.name})  ->  http://${a.address}:${port}`);
  console.log(`\nPrimary LAN URL: ${lan.primaryUrl}`);
}

function usage() {
  console.log(`Usage: node server.js <command> [options]

Commands:
  run (default)          Run the server in the foreground
  start [--port N]       Start the server in the background (supervised, auto-restart)
  stop                   Stop the background server
  restart [--port N]     Stop and start again
  status                 Show server status, URLs and connected clients
  clients                List connected clients
  requests               Show recent HLS/file requests and statuses
  access                 Show recent HTTP requests (including page refreshes)
  keepalive              Ensure the server is running, request a Termux wake lock, and show keep-alive notes
  logs [N]               Show the last N server log lines (default 50)
  lan                    Show detected LAN IPv4 addresses and URLs

Options:
  --port, -p N           Port to use (default ${DEFAULT_PORT}; auto-increments if busy)
  PORT=N                 Environment variable alternative for the port
`);
}

function parseCli(argv) {
  const out = { cmd: 'run', port: null, rest: [] };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') {
      out.port = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      out.port = Number(a.slice('--port='.length));
    } else if (a === '--help' || a === '-h') {
      out.cmd = 'help';
    } else if (!a.startsWith('-')) {
      positionals.push(a);
    }
  }
  if (positionals.length) out.cmd = positionals[0];
  out.rest = positionals.slice(1);
  return out;
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  const portArg = Number.isFinite(args.port) && args.port > 0 ? args.port : null;

  switch (args.cmd) {
    case 'run':
      await startServer(portArg);
      break;
    case 'start':
      await cmdStart(portArg);
      break;
    case 'stop':
      await cmdStop();
      break;
    case 'restart':
      await cmdStop();
      await cmdStart(portArg);
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'clients':
      await cmdClients();
      break;
    case 'requests':
      await cmdRequests();
      break;
    case 'access':
      await cmdAccess();
      break;
    case 'keepalive':
      await cmdKeepalive();
      break;
    case 'supervise':
      runSupervisor(portArg || DEFAULT_PORT);
      break;
    case 'logs':
      cmdLogs(Number(args.rest[0]));
      break;
    case 'lan':
      cmdLan(portArg);
      break;
    case 'help':
    default:
      usage();
      if (args.cmd !== 'help') process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
