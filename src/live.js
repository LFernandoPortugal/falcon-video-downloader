// Records a live HLS stream: keeps reading the playlist and appends each new segment
// to one file until the user stops it or the stream ends.
// MPEG-TS segments give a .ts file; fMP4 segments (with #EXT-X-MAP) give an .mp4 file.

import { fetchBytes, fetchRetry } from "./net.js";

// Few retries: waiting too long would lose the segments that follow.
const QUICK = { retries: 2 };

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export function attrs(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, "");
  return out;
}

export function parseMaster(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const a = attrs(lines[i].slice(18));
    const uri = lines.slice(i + 1).find((x) => x && !x.startsWith("#"));
    if (!uri) continue;
    const [w, h] = (a.RESOLUTION || "x").split("x").map(Number);
    variants.push({ url: new URL(uri, base).href, width: w || null, height: h || null, bandwidth: Number(a.BANDWIDTH || 0) });
  }
  variants.sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth);
  return variants;
}

export function parseMedia(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let seq = 0, target = 4, key = null, map = null, start = 0, duration = 0, byteRange = null, mapRange = null;
  const ends = new Map(); // url -> where its last part ends
  const segments = [];
  for (const l of lines) {
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(l.split(":")[1]);
    else if (l.startsWith("#EXT-X-TARGETDURATION:")) target = Number(l.split(":")[1]) || 4;
    else if (l.startsWith("#EXTINF:")) duration = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith("#EXT-X-BYTERANGE:")) byteRange = l.slice(17);
    else if (l.startsWith("#EXT-X-KEY:")) {
      const a = attrs(l.slice(11));
      key = a.METHOD === "NONE" ? null : { method: a.METHOD, uri: a.URI && new URL(a.URI, base).href, iv: a.IV };
    } else if (l.startsWith("#EXT-X-MAP:")) {
      const a = attrs(l.slice(11));
      map = new URL(a.URI, base).href;
      const [length, offset] = (a.BYTERANGE || "").split("@").map(Number);
      mapRange = length ? { offset: offset || 0, length } : null;
    } else if (l && !l.startsWith("#")) {
      const url = new URL(l, base).href;
      if (byteRange) {
        const [length, offset] = byteRange.split("@");
        byteRange = { offset: offset === undefined ? ends.get(url) || 0 : Number(offset), length: Number(length) };
        ends.set(url, byteRange.offset + byteRange.length);
      }
      segments.push({ seq: seq + segments.length, url, key, start, duration, byteRange });
      start += duration;
      byteRange = null;
    }
  }
  return { segments, target, map, mapRange, ended: /#EXT-X-ENDLIST/.test(text) };
}

export function ivFor(seg) {
  const iv = new Uint8Array(16);
  if (seg.key.iv) {
    const hex = seg.key.iv.replace(/^0x/i, "").padStart(32, "0");
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, seg.seq); // default IV: the media sequence number
  }
  return iv;
}

export async function recordLive({ url, height, writable, signal, report }) {
  let playlistUrl = url;
  const first = await fetchRetry(url, { credentials: "include", signal });
  if (!first.ok) throw new Error(`El servidor respondió ${first.status}`);
  const firstText = await first.text();
  if (/#EXT-X-STREAM-INF/.test(firstText)) {
    const variants = parseMaster(firstText, first.url);
    const v = (height && variants.find((x) => (x.height || 0) <= height)) || variants[0];
    if (!v) throw new Error("La lista no tiene calidades.");
    playlistUrl = v.url;
  }

  const keys = new Map(); // key uri -> CryptoKey
  const getKey = async (uri) => {
    if (!keys.has(uri)) {
      const raw = await fetchBytes(uri, { credentials: "include", signal }, QUICK);
      keys.set(uri, await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"]));
    }
    return keys.get(uri);
  };

  let lastSeq = -1, bytes = 0, ext = "ts", wroteInit = false, misses = 0;
  const started = Date.now();
  while (!signal.aborted) {
    let pl;
    try {
      const res = await fetch(playlistUrl, { credentials: "include", signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      pl = parseMedia(await res.text(), res.url);
      misses = 0;
    } catch (e) {
      if (signal.aborted) break;
      if (++misses > 5) throw new Error("La transmisión dejó de responder.");
      await sleep(2000, signal);
      continue;
    }
    if (pl.map && !wroteInit) {
      ext = "mp4";
      const init = await fetchBytes(pl.map, { credentials: "include", signal });
      await writable.write(init);
      wroteInit = true;
    }
    // Start from the newest few segments, then take everything new.
    const fresh = pl.segments.filter((s) => s.seq > lastSeq);
    const todo = lastSeq < 0 ? fresh.slice(-3) : fresh;
    for (const seg of todo) {
      if (signal.aborted) break;
      try {
        let data = await fetchBytes(seg.url, { credentials: "include", signal }, QUICK);
        if (seg.key?.method === "AES-128") {
          data = await crypto.subtle.decrypt({ name: "AES-CBC", iv: ivFor(seg) }, await getKey(seg.key.uri), data);
        } else if (seg.key) {
          throw new Error("Esta transmisión usa DRM y no se puede grabar.");
        }
        await writable.write(new Uint8Array(data));
        bytes += data.byteLength;
      } catch (e) {
        if (signal.aborted) break;
        if (/DRM/.test(e.message)) throw e;
        // A missed segment leaves a small gap; keep recording.
      }
      lastSeq = seg.seq;
    }
    report({ bytes, recorded: Math.round((Date.now() - started) / 1000) });
    if (pl.ended) break;
    await sleep(Math.max(1000, (pl.target * 1000) / 2), signal);
  }
  return { ext, bytes };
}
