// Lets an HLS download finish when the server never delivers a segment: that segment is
// replaced by an MP4 without tracks, which Mediabunny passes over, leaving a gap in the video.

import { parseMedia, ivFor } from "./live.js";
import { fetchRetry, fetchBytes, retryingSource } from "./net.js";

const MAX_GAPS = 5; // more than this is a server that is down, not a broken segment

function box(type, ...parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(new TextEncoder().encode(type), 4);
  let at = 8;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

function emptyMp4() {
  const mvhd = new Uint8Array(100); // version 0
  const v = new DataView(mvhd.buffer);
  v.setUint32(12, 1000); // timescale
  v.setUint32(96, 1); // next track id
  return box("", box("ftyp", new TextEncoder().encode("isom\0\0\0\0isom")), box("moov", box("mvhd", mvhd))).slice(8);
}

export function hlsSource(onRetry) {
  const segments = new Map(); // url -> segment, from every playlist read
  const gaps = new Map(); // url -> segment
  const base = retryingSource({ onRetry });

  async function learn(res) {
    if (!/mpegurl/i.test(res.headers.get("content-type") || "") && !/\.m3u8?$/i.test(new URL(res.url).pathname)) return;
    const { segments: list } = parseMedia(await res.clone().text(), res.url);
    // The first segment describes the tracks, and a file shared by several can't be replaced.
    const uses = new Map();
    for (const s of list) uses.set(s.url, (uses.get(s.url) || 0) + 1);
    for (const s of list.slice(1)) if (uses.get(s.url) === 1 && !s.byteRange) segments.set(s.url, s);
  }

  async function filler(seg, init) {
    let data = emptyMp4();
    if (seg.key) {
      const raw = await fetchBytes(seg.key.uri, { credentials: "include", signal: init.signal });
      const key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["encrypt"]);
      data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ivFor(seg) }, key, data));
    }
    return new Response(data, { status: 206, headers: { "Content-Range": `bytes 0-${data.length - 1}/${data.length}` } });
  }

  const fetchFn = async (url, init) => {
    const href = String(url);
    const seg = segments.get(href);
    const fromStart = /^bytes=0-/.test(new Headers(init.headers).get("range") || "bytes=0-");
    const replaceable = seg && fromStart && (!seg.key || seg.key.method === "AES-128");
    if (replaceable && gaps.has(href)) return filler(seg, init);
    let res, error;
    try {
      // Don't insist as long once the server has already lost a segment.
      res = await fetchRetry(url, init, { onRetry, alternateRange: fromStart, ...(gaps.size && { retries: 3 }) });
      if (res.ok) await learn(res);
      if (res.status !== 404 && res.status !== 410) return res;
    } catch (e) {
      if (!e.final) throw e;
      error = e;
    }
    if (!replaceable || gaps.size >= MAX_GAPS) {
      if (error) throw error;
      return res;
    }
    gaps.set(href, seg);
    return filler(seg, init);
  };

  return {
    options: { ...base, fetchFn },
    // Missing parts in seconds, joined when they touch: [{ start, end }]
    missing() {
      const out = [];
      for (const { start, duration } of [...gaps.values()].sort((a, b) => a.start - b.start)) {
        const prev = out.at(-1);
        if (prev && start <= prev.end + 0.1) prev.end = Math.max(prev.end, start + duration);
        else out.push({ start, end: start + duration });
      }
      return out;
    },
  };
}
