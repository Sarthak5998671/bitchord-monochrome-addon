// BitChord × Monochrome addon
// Language: JavaScript (ESM), Node.js >= 18
// Runtime: Node 18+ built-ins only — zero npm dependencies
// Protocol: BitChord addon HTTP spec (bitchord.kushagrasingh.in/docs)
// Source: Monochrome / hifi-api Tidal proxy network

import { createServer } from "node:http";
import { URL } from "node:url";

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;

// Search node — monochrome catalog API
const SEARCH_NODES = [
  "https://api.monochrome.tf",
  "https://eu-central.monochrome.tf",
  "https://us-west.monochrome.tf",
];

// Stream nodes — hifi-api Tidal proxy for audio URLs
const HIFI_NODES = [
  "https://eu-central.monochrome.tf",
  "https://us-west.monochrome.tf",
  "https://api.monochrome.tf",
];

// Quality tier strings the hifi-api accepts
const TIER = {
  ATMOS:    "immersiveaudio",
  HIRES:    "HI_RES_LOSSLESS",
  LOSSLESS: "LOSSLESS",
  HIGH:     "HIGH",
  LOW:      "LOW",
};

// Cache TTLs (ms)
const TTL_SEARCH = 60_000;
const TTL_STREAM = 600_000;
const TTL_COOL   = 45_000;

// ─────────────────────────────────────────────
// MANIFEST (static)
// ─────────────────────────────────────────────
const MANIFEST = {
  id:                 "dev.bitchord.addon.monochrome",
  name:               "Monochrome Lossless",
  version:            "1.0.0",
  description:        "Lossless FLAC & Dolby Atmos via Monochrome / Tidal hifi-api. No account needed.",
  author:             "BitChord Community",
  icon:               "https://monochrome.tf/favicon.ico",
  resources:          ["search", "stream"],
  types:              ["track"],
  contentType:        "music",
  allowDownloads:     1,
  checkValidLossless: 0,
  canServeLossless:   true,
  canServeDolbyAtmos: true,
  settings: [
    {
      key:     "quality",
      title:   "Audio Quality",
      type:    "select",
      default: "max",
      options: [
        { label: "Max — Atmos → Hi-Res → Lossless",   value: "max"      },
        { label: "Hi-Res Lossless (24-bit / 192 kHz)", value: "hires"    },
        { label: "Lossless CD (16-bit / 44.1 kHz)",   value: "lossless" },
        { label: "High (AAC 320 kbps)",                value: "high"     },
      ],
    },
  ],
};

// ─────────────────────────────────────────────
// IN-PROCESS CACHES
// ─────────────────────────────────────────────
const searchCache = new Map(); // key → { ts, payload }
const streamCache = new Map(); // key → { ts, payload }
const cooldowns   = new Map(); // nodeUrl → expiry ts

function cacheGet(map, key, ttl) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttl) { map.delete(key); return null; }
  return entry.payload;
}
function cacheSet(map, key, payload) {
  map.set(key, { ts: Date.now(), payload });
}
function isCooled(node) {
  const exp = cooldowns.get(node);
  if (!exp) return false;
  if (Date.now() > exp) { cooldowns.delete(node); return false; }
  return true;
}
function cooldown(node) {
  cooldowns.set(node, Date.now() + TTL_COOL);
  console.warn(`[cooldown] ${node} cooled for ${TTL_COOL / 1000}s`);
}

// ─────────────────────────────────────────────
// HTTP HELPER
// ─────────────────────────────────────────────
async function fetchJSON(url, opts = {}) {
  const ctrl = new AbortController();
  const tid   = setTimeout(() => ctrl.abort(), opts.timeout ?? 12_000);
  try {
    const res = await fetch(url, {
      signal:  ctrl.signal,
      headers: {
        "Accept":     "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Origin":     "https://monochrome.tf",
        "Referer":    "https://monochrome.tf/",
        ...(opts.headers ?? {}),
      },
    });
    clearTimeout(tid);
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.json();
  } catch (e) {
    clearTimeout(tid);
    throw e;
  }
}

// Range-fetch first N bytes of a URL (for FLAC STREAMINFO probing)
async function fetchRange(url, end = 41) {
  const ctrl = new AbortController();
  const tid   = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await fetch(url, {
      signal:  ctrl.signal,
      headers: {
        "Range":      `bytes=0-${end}`,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Origin":     "https://monochrome.tf",
        "Referer":    "https://monochrome.tf/",
      },
    });
    clearTimeout(tid);
    if (res.status !== 206 && res.status !== 200) return null;
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    clearTimeout(tid);
    return null;
  }
}

// ─────────────────────────────────────────────
// FLAC STREAMINFO PARSER
// ─────────────────────────────────────────────
// FLAC spec: https://xiph.org/flac/format.html#stream
// Bytes 0-3  : "fLaC" marker
// Bytes 4-7  : METADATA_BLOCK_HEADER (block type 0 = STREAMINFO, length)
// Bytes 8-17 : STREAMINFO data
//   bits 0-15  : minBlockSize
//   bits 16-31 : maxBlockSize
//   bits 32-55 : minFrameSize
//   bits 56-79 : maxFrameSize
//   bits 80-99 : sampleRate (20 bits)
//   bits 100-102: channels - 1 (3 bits)
//   bits 103-107: bitDepth - 1 (5 bits)
//   bits 108-143: totalSamples (36 bits)
function parseFlacStreaminfo(bytes) {
  if (!bytes || bytes.length < 42) return null;
  // Check "fLaC" magic
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4C ||
      bytes[2] !== 0x61 || bytes[3] !== 0x43) return null;
  // STREAMINFO starts at byte 8
  // sampleRate: 20 bits starting at bit 80 of STREAMINFO = byte 18 of file
  // byte 18 = bits 80-87 (8 bits), byte 19 = bits 88-95 (8 bits),
  // byte 20 high nibble = bits 96-99 (4 bits)
  const b = bytes;
  const sampleRate = ((b[18] << 12) | (b[19] << 4) | (b[20] >> 4)) & 0xFFFFF;
  // channels: bits 100-102 = 3 bits in byte 20 bits [3:1]
  const channels = ((b[20] & 0x0E) >> 1) + 1;
  // bitDepth: bits 103-107 = bits [0] of byte 20 and bits [7:4] of byte 21
  const bitDepth = (((b[20] & 0x01) << 4) | (b[21] >> 4)) + 1;
  if (sampleRate === 0 || bitDepth < 4 || bitDepth > 32) return null;
  return { sampleRate, channels, bitDepth };
}

// ─────────────────────────────────────────────
// QUALITY LADDER RESOLVER
// ─────────────────────────────────────────────
// Returns ordered list of hifi-api quality tiers to try
function resolveLadder(qualityParam, atmosParam) {
  const wantAtmos = atmosParam === "auto" || atmosParam === "on";
  switch (qualityParam) {
    case "max":
      return wantAtmos
        ? [TIER.ATMOS, TIER.HIRES, TIER.LOSSLESS]
        : [TIER.HIRES, TIER.LOSSLESS];
    case "hires":
      return wantAtmos
        ? [TIER.ATMOS, TIER.HIRES, TIER.LOSSLESS]
        : [TIER.HIRES, TIER.LOSSLESS];
    case "lossless":
      return [TIER.LOSSLESS];
    case "high":
      return [TIER.HIGH];
    default:
      return wantAtmos
        ? [TIER.ATMOS, TIER.HIRES, TIER.LOSSLESS]
        : [TIER.HIRES, TIER.LOSSLESS];
  }
}

// ─────────────────────────────────────────────
// MONOCHROME / HIFI-API — SEARCH
// ─────────────────────────────────────────────
async function monoSearch(q, quality) {
  const errors = [];
  for (const node of SEARCH_NODES) {
    if (isCooled(node)) continue;
    try {
      const url = `${node}/search/?s=${encodeURIComponent(q)}&limit=25`;
      const data = await fetchJSON(url);

      // api.monochrome.tf v2 shape: { version, data: { items: [...] } }
      // older nodes may return { tracks: [...] } or a bare array
      let rawTracks;
      if (data?.data?.items)        rawTracks = data.data.items;
      else if (data?.data?.tracks)  rawTracks = data.data.tracks;
      else if (Array.isArray(data)) rawTracks = data;
      else if (data?.tracks)        rawTracks = data.tracks;
      else if (data?.results)       rawTracks = data.results;
      else                          rawTracks = [];

      if (rawTracks.length === 0) continue; // try next node

      return rawTracks.map(t => normalizeTrack(t));
    } catch (e) {
      errors.push(`${node}: ${e.message}`);
      if (e.status === 429 || e.status >= 500) cooldown(node);
    }
  }
  throw new Error(`All search nodes failed: ${errors.join(" | ")}`);
}

function normalizeTrack(t) {
  const id    = String(t.id ?? t.trackId ?? "");
  const title = t.title ?? t.name ?? "";

  // artist: { name } or plain string
  const artist = t.artist?.name ?? t.artistName ?? t.artist ?? "";

  // album: { title, cover } or plain string
  const album  = t.album?.title ?? t.albumTitle ?? t.album ?? "";

  // duration: monochrome v2 returns milliseconds; hifi-api returns seconds
  // detect ms by checking if value > 3600 (> 1h in seconds is implausible for most tracks)
  let duration = Number(t.duration ?? t.length ?? 0);
  if (duration > 10_000) duration = Math.round(duration / 1000); // ms → s

  const artworkURL   = buildArtworkUrl(t);
  const isrc         = t.isrc ?? undefined;
  const hasAtmos     = !!(t.audioModes?.includes("DOLBY_ATMOS") || t.dolbyAtmos);
  const audioQuality = hasAtmos ? "DOLBY_ATMOS" : (t.audioQuality ?? "LOSSLESS");

  return {
    id,
    title,
    artist,
    album,
    duration,
    artworkURL,
    format: "flac",
    audioQuality,
    ...(isrc ? { isrc } : {}),
  };
}

function buildArtworkUrl(t) {
  // api.monochrome.tf cover object: { "640": "https://...", "1280": "..." }
  const coverObj = t.album?.cover ?? t.cover ?? null;
  if (coverObj && typeof coverObj === "object") {
    return coverObj["640"] ?? coverObj["1280"] ?? coverObj["80"] ?? "";
  }
  // hifi-api UUID pattern: "aabbcc-dd-..." → Tidal CDN path
  const uuid = typeof coverObj === "string" ? coverObj
             : (t.albumCover ?? t.artworkId ?? "");
  if (uuid && uuid.includes("-")) {
    return `https://resources.tidal.com/images/${uuid.replace(/-/g, "/")}/640x640.jpg`;
  }
  return t.artworkURL ?? t.artwork ?? t.coverArt ?? "";
}

// ─────────────────────────────────────────────
// MONOCHROME / HIFI-API — STREAM RESOLUTION
// ─────────────────────────────────────────────
async function monoStream(id, tier) {
  const errors = [];
  for (const node of HIFI_NODES) {
    if (isCooled(node)) continue;
    try {
      // Both api.monochrome.tf and eu-central support /track/?id=&quality=
      const url = `${node}/track/?id=${encodeURIComponent(id)}&quality=${tier}`;
      const data = await fetchJSON(url, { timeout: 20_000 });

      // Some nodes wrap in { data: { ... } }
      const unwrapped = data?.data ?? data;
      return { node, data: unwrapped };
    } catch (e) {
      errors.push(`${node}: ${e.message}`);
      if (e.status === 429 || e.status >= 500) cooldown(node);
    }
  }
  throw new Error(`All nodes failed for stream: ${errors.join(" | ")}`);
}

// Decode BTS (base64-encoded) manifest → direct URL
function decodeBTS(manifest) {
  try {
    const xml = Buffer.from(manifest, "base64").toString("utf8");
    // Extract BaseURL from DASH-like BTS manifest
    const match = xml.match(/<BaseURL[^>]*>(https?:\/\/[^<]+)<\/BaseURL>/i);
    if (match) return match[1].trim();
    // Some BTS manifests are just a plain base64 URL
    const direct = Buffer.from(manifest, "base64").toString("utf8").trim();
    if (direct.startsWith("http")) return direct;
  } catch { /* fall through */ }
  return null;
}

// Determine if a stream response is an Atmos stream by codec
function isAtmosStream(data) {
  const codec = (data.codec ?? data.audioCodec ?? "").toLowerCase();
  return codec === "ec-3" || codec === "eac3" || codec === "ac-4" || codec === "ac4";
}

// Build the BitChord stream descriptor from resolved stream data
async function buildStreamDescriptor(data, tier) {
  let streamUrl  = null;
  let manifestType = "none";
  let codec      = (data.codec ?? data.audioCodec ?? "flac").toLowerCase();
  let format     = codec === "ec-3" || codec === "eac3" ? "eac3" :
                   codec === "ac-4" || codec === "ac4"  ? "ac4"  : "flac";

  // Case 1: direct URL in response
  if (data.url && data.url.startsWith("http")) {
    streamUrl = data.url;
  }
  // Case 2: BTS manifest (base64)
  else if (data.manifest && data.manifestMimeType === "application/vnd.tidal.bts") {
    const decoded = decodeBTS(data.manifest);
    if (decoded) {
      streamUrl = decoded;
    } else {
      // Can't decode — shouldn't happen but handle gracefully
      throw new Error("BTS manifest decode failed");
    }
  }
  // Case 3: DASH manifest — pass through for BitChord to handle
  else if (data.manifest && (
    data.manifestMimeType === "application/dash+xml" ||
    data.manifest.includes("MPD") ||
    data.manifest.startsWith("http")
  )) {
    return {
      url:      data.manifest.startsWith("http") ? data.manifest : `data:application/dash+xml;base64,${data.manifest}`,
      format:   format,
      quality:  tierLabel(tier),
      codec:    codec || "flac",
      container: format,
      manifest: "dash",
      encrypted: false,
    };
  }

  if (!streamUrl) throw new Error("No usable stream URL in response");

  // FLAC STREAMINFO probe — read real bitDepth + sampleRate from file header
  let sampleRate, bitDepth, bitrate;
  if (format === "flac") {
    const bytes = await fetchRange(streamUrl, 41);
    const info  = parseFlacStreaminfo(bytes);
    if (info) {
      sampleRate = info.sampleRate;
      bitDepth   = info.bitDepth;
    }
  }

  // Atmos streams report as ec-3
  if (tier === TIER.ATMOS && isAtmosStream(data)) {
    codec  = "ec-3";
    format = "eac3";
  }

  return {
    url:       streamUrl,
    format,
    quality:   tierLabel(tier, sampleRate, bitDepth),
    codec:     codec || format,
    container: format,
    manifest:  "none",
    encrypted: false,
    ...(sampleRate ? { sampleRate } : {}),
    ...(bitDepth   ? { bitDepth   } : {}),
    ...(bitrate    ? { bitrate    } : {}),
  };
}

function tierLabel(tier, sampleRate, bitDepth) {
  if (tier === TIER.ATMOS)    return "Dolby Atmos";
  if (sampleRate && bitDepth) {
    const khz = (sampleRate / 1000).toFixed(1).replace(/\.0$/, "");
    return `${bitDepth}-bit / ${khz} kHz FLAC`;
  }
  if (tier === TIER.HIRES)    return "Hi-Res Lossless";
  if (tier === TIER.LOSSLESS) return "Lossless · 16-bit / 44.1 kHz";
  if (tier === TIER.HIGH)     return "High · AAC 320 kbps";
  return "Audio";
}

// ─────────────────────────────────────────────
// HANDLERS
// ─────────────────────────────────────────────
function handleManifest(res) {
  json(res, 200, MANIFEST);
}

async function handleSearch(res, params) {
  const q       = params.get("q") ?? params.get("title") ?? "";
  const quality = params.get("quality") ?? "max";
  const atmos   = params.get("atmos")   ?? "off";

  if (!q.trim()) return json(res, 200, { tracks: [], albums: [], artists: [], playlists: [] });

  const cacheKey = `${q}|${quality}|${atmos}`;
  const cached   = cacheGet(searchCache, cacheKey, TTL_SEARCH);
  if (cached) return json(res, 200, cached);

  try {
    const tracks  = await monoSearch(q, quality);
    const payload = { tracks, albums: [], artists: [], playlists: [] };
    cacheSet(searchCache, cacheKey, payload);
    json(res, 200, payload);
  } catch (e) {
    console.error("[search error]", e.message);
    json(res, 502, { error: e.message });
  }
}

async function handleStream(res, id, params) {
  if (!id) return json(res, 400, { error: "missing id" });

  const quality = params.get("quality") ?? "max";
  const atmos   = params.get("atmos")   ?? "off";
  const ladder  = resolveLadder(quality, atmos);

  const cacheKey = `${id}|${quality}|${atmos}`;
  const cached   = cacheGet(streamCache, cacheKey, TTL_STREAM);
  if (cached) return json(res, 200, cached);

  const errors = [];

  for (const tier of ladder) {
    try {
      const { data } = await monoStream(id, tier);

      // Skip if hifi-api returned a preview (expired/limited token)
      const isPreview =
        data.assetPresentation === "PREVIEW" ||
        (typeof data.duration === "number" && data.duration < 60 && tier !== TIER.HIGH);
      if (isPreview) {
        errors.push(`${tier}: preview only`);
        continue;
      }

      // For Atmos tier, verify the codec is actually Atmos
      if (tier === TIER.ATMOS && !isAtmosStream(data)) {
        errors.push(`${tier}: not an Atmos stream, falling through`);
        continue;
      }

      const descriptor = await buildStreamDescriptor(data, tier);
      cacheSet(streamCache, cacheKey, descriptor);
      return json(res, 200, descriptor);

    } catch (e) {
      errors.push(`${tier}: ${e.message}`);
    }
  }

  console.error("[stream error] all tiers failed:", errors);
  json(res, 404, { error: "No stream available", details: errors });
}

function handleHealth(res) {
  const nodeStatus = HIFI_NODES.map(n => ({
    url:    n,
    cooled: isCooled(n),
  }));
  json(res, 200, { status: "ok", nodes: nodeStatus });
}

// ─────────────────────────────────────────────
// KEEP-ALIVE SELF-PING (Render free tier)
// ─────────────────────────────────────────────
// Pings /health every 4 min so Render never idles the instance.
// UptimeRobot is better for this, but this is a free backup.
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(async () => {
    try {
      await fetch(`${SELF_URL}/health`);
    } catch { /* silent */ }
  }, 4 * 60 * 1000);
}

// ─────────────────────────────────────────────
// HTTP ROUTER
// ─────────────────────────────────────────────
function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type":  "application/json",
    "Access-Control-Allow-Origin":  "*",
    "Access-Control-Allow-Headers": "Range, If-Range, Content-Type, X-BitChord-Token",
  });
  res.end(data);
}

const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" });
    return res.end();
  }

  const base   = `http://localhost`;
  const url    = new URL(req.url, base);
  const path   = url.pathname;
  const params = url.searchParams;

  // Route table
  if (path === "/manifest.json" || path === "/") {
    return handleManifest(res);
  }
  if (path === "/search") {
    return handleSearch(res, params);
  }
  if (path === "/health") {
    return handleHealth(res);
  }
  // /stream/:id
  const streamMatch = path.match(/^\/stream\/(.+)$/);
  if (streamMatch) {
    return handleStream(res, decodeURIComponent(streamMatch[1]), params);
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`BitChord Monochrome addon running on port ${PORT}`);
  console.log(`Manifest: ${SELF_URL}/manifest.json`);
  console.log(`Add to BitChord: Settings → Sources → Add an Addon → paste URL above`);
});
