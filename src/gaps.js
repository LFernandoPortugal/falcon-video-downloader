// Downloads the segments of an HLS stream, patiently, and lets it finish when the server never
// delivers one: that segment is
// replaced by an MP4 without tracks, which Mediabunny passes over, leaving a gap in the video.

import { parseMedia, ivFor } from "./live.js";
import { fetchRetry, fetchBytes, retryingSource, wait } from "./net.js";

// More missing segments than this is a server that is down, not a few broken files.
const maxGaps = (total) => Math.max(5, Math.floor(total * 0.02));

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

// Seconds to wait after each failure in a row. Asking again quickly only makes a busy server refuse more.
const COOLDOWN = [2, 5, 10, 20, 30, 60];
const PATIENCE = 10 * 60; // seconds without a single good segment before giving up
const SLOWEST = 4; // seconds between requests, about what a player does
const KEEP = 6; // downloaded segments kept in memory for further reads

// Segments are requested like a player does: whole, without Range, and slower when the server starts failing.
// When a segment fails, it is asked for again another way:
// - with and without cookies, which also makes Chrome open a different connection, in case that one goes to a bad server;
// - from the page itself (`pageFetch`), exactly like its player, sharing its connection and cache.
// The way that works is used from then on.
export function hlsSource({ onRetry, cookies, pageFetch } = {}) {
  const modes = cookies ? ["include", "omit"] : ["omit", "include"];
  const routes = [...modes, ...(pageFetch ? ["page"] : [])];
  let route = 0;
  const segments = new Map(); // url -> segment, from every playlist read
  const gaps = new Map(); // url -> segment
  const inParts = new Set(); // urls of files that hold several segments
  const cache = new Map(); // url -> promise of its bytes
  const stop = new AbortController();
  const base = retryingSource({ onRetry });

  async function learn(res) {
    const type = res.headers.get("content-type") || "";
    if (/^(video|audio)\//i.test(type) && !/mpegurl/i.test(type)) return;
    if (Number(res.headers.get("content-length")) > 20e6) return;
    const text = await res.clone().text(); // servers label playlists in many ways, so look inside
    if (!text.trimStart().startsWith("#EXTM3U")) return;
    const { segments: list } = parseMedia(text, res.url);
    list.forEach((s, i) => {
      // A file that holds several segments is read in parts, the normal way.
      if (s.byteRange) return void inParts.add(s.url);
      // The first segment describes the tracks, so it can't be left out.
      segments.set(s.url, { ...s, replaceable: i > 0 && (!s.key || s.key.method === "AES-128"), neighbour: list[i + 1]?.url ?? list[i - 1]?.url });
    });
  }

  let pace = 0; // seconds between requests
  let nextStart = 0;
  let good = 1; // good answers in a row
  let lastGood = Date.now();

  async function request(url) {
    const at = Math.max(Date.now(), nextStart);
    nextStart = at + pace * 1000;
    await wait((at - Date.now()) / 1000, stop.signal);
    const way = routes[route];
    try {
      const bytes = way === "page" ? await pageFetch(url, stop.signal) : await fetchBytes(url, { credentials: way, signal: stop.signal }, { retries: 0 });
      lastGood = Date.now();
      if (++good % 10 === 0) pace = pace > 0.5 ? pace / 2 : 0;
      return bytes;
    } catch (e) {
      if (e.final) {
        if (good) pace = Math.min(SLOWEST, pace ? pace * 2 : 0.5); // once per outage, not per failure
        good = 0;
      }
      throw e;
    }
  }

  async function download(url) {
    const seg = segments.get(url);
    const started = Date.now();
    let othersWork = 0;
    for (let failures = 0; ; ) {
      try {
        return await request(url);
      } catch (e) {
        const gone = e.status === 404 || e.status === 410;
        const refused = e.status === 401 || e.status === 403;
        if (!gone && !e.final && !(refused && failures < routes.length)) throw e;
        failures++;
        if (!gone) route = (route + 1) % routes.length;
        if (!gone && failures < routes.length) {
          onRetry?.();
          nextStart = Math.max(nextStart, Date.now() + 1000);
          continue;
        }
        // Is it only this segment, or the whole server? The next one tells them apart.
        if (!gone && seg.neighbour) {
          const ok = await request(seg.neighbour).then((b) => keep(seg.neighbour, Promise.resolve(b)), () => false);
          stop.signal.throwIfAborted();
          if (ok) othersWork++;
        }
        if (gone || othersWork >= 3) {
          if (!seg.replaceable || gaps.size >= maxGaps(segments.size)) throw gaps.size ? new Error(`${e.message} Ya faltaban ${gaps.size} fragmentos.`) : e;
          gaps.set(url, seg);
          return filler(seg);
        }
        if (Date.now() - Math.max(lastGood, started) > PATIENCE * 1000) throw e;
        onRetry?.();
        const pause = COOLDOWN[Math.min(failures - routes.length, COOLDOWN.length - 1)];
        nextStart = Math.max(nextStart, Date.now() + pause * 1000); // every request waits, not only this one
      }
    }
  }

  function keep(url, promise) {
    cache.delete(url);
    cache.set(url, promise);
    promise.catch(() => {}); // a failure stays too: it was final, and asking again would repeat every wait
    for (const old of cache.keys()) if (cache.size > KEEP) cache.delete(old);
    return promise;
  }

  async function filler(seg) {
    const data = emptyMp4();
    if (!seg.key) return data;
    const raw = await fetchBytes(seg.key.uri, { credentials: modes[0], signal: stop.signal });
    const key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["encrypt"]);
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ivFor(seg) }, key, data));
  }

  const fetchFn = async (url, init) => {
    const href = new URL(String(url)).href; // the same spelling as in `segments`
    const range = new Headers(init.headers).get("range") || "bytes=0-";
    if (!segments.has(href)) {
      init = { ...init, credentials: modes[0] };
      // Players ask for whole files, and some servers fail when a range is asked for.
      if (range === "bytes=0-" && !inParts.has(href)) {
        init.headers = new Headers(init.headers);
        init.headers.delete("range");
      }
      const res = await fetchRetry(href, init, { onRetry });
      if (res.ok) await learn(res);
      return res;
    }
    let bytes;
    try {
      bytes = await (cache.get(href) || keep(href, download(href)));
    } catch (e) {
      throw Object.assign(e, { final: true }); // it was already retried here
    }
    const [, from, to] = /^bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(from);
    if (start >= bytes.length) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${bytes.length}` } });
    const end = Math.min(to ? Number(to) : Infinity, bytes.length - 1);
    return new Response(bytes.subarray(start, end + 1), { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } });
  };

  return {
    options: { ...base, fetchFn },
    stop: () => stop.abort(),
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
