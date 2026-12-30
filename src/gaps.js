// Downloads the segments of an HLS stream, patiently, and lets it finish when the server never
// delivers one: that segment is taken from another quality, as players do. If none has it, it is replaced
// by an MP4 without tracks, which Mediabunny passes over, leaving a gap in the video.

import { parseMaster, parseMedia, ivFor } from "./live.js";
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

// `size`: exact length, for a segment that is a part of a bigger file.
function emptyMp4(size) {
  const mvhd = new Uint8Array(100); // version 0
  const v = new DataView(mvhd.buffer);
  v.setUint32(12, 1000); // timescale
  v.setUint32(96, 1); // next track id
  const head = [box("ftyp", new TextEncoder().encode("isom\0\0\0\0isom")), box("moov", box("mvhd", mvhd))];
  const pad = size ? size - head[0].length - head[1].length : 0;
  if (pad >= 8) head.push(box("free", new Uint8Array(pad - 8)));
  return box("", ...head).slice(8);
}

// Seconds to wait after each failure in a row. Asking again quickly only makes a busy server refuse more.
const COOLDOWN = [2, 5, 10, 20, 30, 60];
const PATIENCE = 10 * 60; // seconds without a single good segment before giving up
const SLOWEST = 4; // seconds between requests, about what a player does
const KEEP = 6; // downloaded segments kept in memory for further reads

const idOf = (url, range) => (range ? `${url}#${range.offset}+${range.length}` : url);

// Segments are requested like a player does: without Range, or with the exact one the playlist gives,
// and slower when the server starts failing.
// When a segment fails, it is asked for again another way:
// - with and without cookies, which also makes Chrome open a different connection, in case that one goes to a bad server;
// - from the page itself (`pageFetch`), exactly like its player, sharing its connection and cache.
// The way that works is used from then on.
export function hlsSource({ onRetry, cookies, pageFetch } = {}) {
  const modes = cookies ? ["include", "omit"] : ["omit", "include"];
  const routes = [...modes, ...(pageFetch ? ["page"] : [])];
  let route = 0;
  const segments = new Map(); // id -> segment, from every playlist read
  const parts = new Map(); // url of a file that holds several segments -> its segments
  const gaps = new Map(); // id -> segment
  const lowered = new Map(); // id -> { start, duration, height }, segments taken from another quality
  const variants = new Map(); // url of the playlist of a quality -> every quality of that video
  const siblings = new Map(); // url of a playlist -> promise of its segments
  const cache = new Map(); // id -> promise of its bytes
  const playlists = []; // for the diagnostic
  const log = [];
  const stop = new AbortController();
  const base = retryingSource({ onRetry });

  async function learn(res) {
    const type = res.headers.get("content-type") || "";
    if (/^(video|audio)\//i.test(type) && !/mpegurl/i.test(type) && !/\.m3u8?$/i.test(new URL(res.url).pathname)) return;
    if (Number(res.headers.get("content-length")) > 20e6) return;
    const text = await res.clone().text(); // servers label playlists in many ways, so look inside
    if (!text.trimStart().startsWith("#EXTM3U")) return;
    playlists.push({ url: res.url, type, lines: text.split(/\r?\n/).slice(0, 25) });
    // A list of qualities holds playlists, not segments: they must go through here too.
    const all = parseMaster(text, res.url);
    if (all.length) {
      for (const v of all) variants.set(v.url, all);
      return;
    }
    const { segments: list, map, mapRange } = parseMedia(text, res.url);
    const add = (seg) => {
      const id = idOf(seg.url, seg.byteRange);
      if (segments.has(id)) return;
      segments.set(id, seg);
      if (!seg.byteRange) return;
      if (!parts.has(seg.url)) parts.set(seg.url, []);
      parts.get(seg.url).push(seg);
    };
    if (map) add({ url: map, byteRange: mapRange, key: null, replaceable: false });
    list.forEach((s, i) => {
      const near = [1, 3, 8, -1, -3].map((d) => list[i + d]).filter(Boolean);
      // The first segment describes the tracks, so it can't be left out.
      add({ ...s, playlist: res.url, plain: !s.key && !s.byteRange && !map, replaceable: i > 0 && (!s.key || s.key.method === "AES-128"), neighbours: near.map((s) => idOf(s.url, s.byteRange)) });
    });
  }

  let pace = 0; // seconds between requests
  let nextStart = 0;
  let good = 1; // good answers in a row
  let lastGood = Date.now();

  async function request(id) {
    const { url, byteRange } = segments.get(id);
    const range = byteRange && `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
    const at = Math.max(Date.now(), nextStart);
    nextStart = at + pace * 1000;
    await wait((at - Date.now()) / 1000, stop.signal);
    const way = routes[route];
    const began = Date.now();
    const note = (result) => {
      log.push({ at: new Date(began).toISOString().slice(11, 19), ms: Date.now() - began, file: url.split("/").pop(), way, range, ...result });
      if (log.length > 40) log.splice(5, 1); // the first ones and the latest
    };
    try {
      let bytes =
        way === "page"
          ? await pageFetch(url, range, stop.signal)
          : await fetchBytes(url, { credentials: way, headers: range ? { Range: range } : {}, signal: stop.signal }, { retries: 0 });
      if (byteRange && bytes.length > byteRange.length) bytes = bytes.slice(byteRange.offset, byteRange.offset + byteRange.length); // the server sent it whole
      note({ bytes: bytes.length });
      lastGood = Date.now();
      if (++good % 10 === 0) pace = pace > 0.5 ? pace / 2 : 0;
      return bytes;
    } catch (e) {
      note({ error: e.message, ...e.info });
      if (e.final) {
        if (good) pace = Math.min(SLOWEST, pace ? pace * 2 : 0.5); // once per outage, not per failure
        good = 0;
      }
      throw e;
    }
  }

  // The same seconds of the video in the closest quality that has them, better ones last. Null when there is none.
  // Only for whole, unencrypted MPEG-TS segments, which carry their own description of the video.
  async function fromOtherQuality(seg) {
    const all = variants.get(seg.playlist);
    if (!all || !seg.plain) return null;
    const own = all.find((v) => v.url === seg.playlist);
    const lower = all.filter((v) => (v.height || 0) < (own.height || 0));
    const higher = all.filter((v) => (v.height || 0) > (own.height || 0)).reverse();
    for (const v of [...lower, ...higher]) {
      const get = (url) => fetchBytes(url, { credentials: modes[0], signal: stop.signal }, { retries: 1 });
      try {
        if (!siblings.has(v.url)) siblings.set(v.url, get(v.url).then((b) => parseMedia(new TextDecoder().decode(b), v.url)));
        const { segments: list, map } = await siblings.get(v.url);
        const twin = list.find((s) => Math.abs(s.start - seg.start) < 0.1 && Math.abs(s.duration - seg.duration) < 0.1);
        if (!twin || map || twin.key || twin.byteRange) continue;
        const bytes = await get(twin.url);
        log.push({ at: new Date().toISOString().slice(11, 19), file: twin.url.split("/").slice(-2).join("/"), way: "other quality", bytes: bytes.length });
        return { bytes, height: v.height };
      } catch {
        stop.signal.throwIfAborted();
      }
    }
    return null;
  }

  async function download(id) {
    const seg = segments.get(id);
    const started = Date.now();
    let othersWork = 0;
    let other = 0; // which neighbour to ask: the closest one may be broken too
    for (let failures = 0; ; ) {
      try {
        return await request(id);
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
        // Is it only this segment, or the whole server? Another one tells them apart.
        const near = seg.neighbours?.[other % seg.neighbours.length];
        if (!gone && near) {
          const ok = await request(near).then((b) => keep(near, Promise.resolve(b)), () => false);
          stop.signal.throwIfAborted();
          if (ok) othersWork++;
          else other++;
        }
        // Another quality costs little, so it is tried before being fully sure.
        if (gone || othersWork >= 2) {
          pace = 0; // only this segment is broken, so the rest doesn't need to go slowly
          const twin = await fromOtherQuality(seg);
          if (twin) {
            lowered.set(id, { start: seg.start, duration: seg.duration, height: twin.height });
            return twin.bytes;
          }
        }
        if (gone || othersWork >= 3) {
          if (!seg.replaceable || gaps.size >= maxGaps(segments.size)) throw gaps.size ? new Error(`${e.message} Ya faltaban ${gaps.size} fragmentos.`) : e;
          gaps.set(id, seg);
          return filler(seg);
        }
        if (Date.now() - Math.max(lastGood, started) > PATIENCE * 1000) throw e;
        onRetry?.();
        const pause = COOLDOWN[Math.min(failures - routes.length, COOLDOWN.length - 1)];
        nextStart = Math.max(nextStart, Date.now() + pause * 1000); // every request waits, not only this one
      }
    }
  }

  function keep(id, promise) {
    cache.delete(id);
    cache.set(id, promise);
    promise.catch(() => {}); // a failure stays too: it was final, and asking again would repeat every wait
    for (const old of cache.keys()) if (cache.size > KEEP) cache.delete(old);
    return promise;
  }

  async function filler(seg) {
    const size = seg.byteRange?.length;
    if (!seg.key) return emptyMp4(size);
    const data = emptyMp4(size && size - 1); // encrypting adds at least one byte
    const raw = await fetchBytes(seg.key.uri, { credentials: modes[0], signal: stop.signal });
    const key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["encrypt"]);
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ivFor(seg) }, key, data));
  }

  const fetchFn = async (url, init) => {
    const href = new URL(String(url)).href; // the same spelling as in `segments`
    const range = new Headers(init.headers).get("range") || "bytes=0-";
    const [, from, to] = /^bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(from);
    const part = parts.get(href)?.find(({ byteRange: r }) => start >= r.offset && start < r.offset + r.length);
    const seg = part || (parts.has(href) ? null : segments.get(href));
    if (!seg) {
      init = { ...init, credentials: modes[0] };
      // Players ask for whole files, and some servers fail when a range is asked for.
      if (range === "bytes=0-" && !parts.has(href)) {
        init.headers = new Headers(init.headers);
        init.headers.delete("range");
      }
      const res = await fetchRetry(href, init, { onRetry }).catch((e) => {
        log.push({ at: new Date().toISOString().slice(11, 19), file: href.split("/").pop(), way: "other", range, error: e.message, ...e.info });
        throw e;
      });
      if (res.ok) await learn(res);
      return res;
    }
    const id = idOf(href, seg.byteRange);
    let bytes;
    try {
      bytes = await (cache.get(id) || keep(id, download(id)));
    } catch (e) {
      throw Object.assign(e, { final: true }); // it was already retried here
    }
    // Positions are given in the whole file; it ends where its last part does.
    const offset = seg.byteRange?.offset || 0;
    const last = Math.max(0, ...(parts.get(href) || []).map(({ byteRange: r }) => r.offset + r.length));
    const total = last || bytes.length;
    if (start - offset >= bytes.length) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    const end = Math.min(to ? Number(to) : Infinity, offset + bytes.length - 1);
    return new Response(bytes.subarray(start - offset, end - offset + 1), { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${total}` } });
  };

  return {
    options: { ...base, fetchFn },
    stop: () => stop.abort(),
    diagnostic: () => ({ playlists, segments: segments.size, inParts: parts.size, gaps: [...gaps.keys()].map((id) => id.split("/").pop()), lowered: lowered.size, log }),
    // Parts of the video in seconds, joined when they touch: [{ start, end }]
    missing: () => join(gaps.values()),
    lowered: () => join(lowered.values()), // also with `height`
  };
}

function join(list) {
  const out = [];
  for (const { start, duration, height } of [...list].sort((a, b) => a.start - b.start)) {
    const prev = out.at(-1);
    if (prev && start <= prev.end + 0.1 && prev.height === height) prev.end = Math.max(prev.end, start + duration);
    else out.push({ start, end: start + duration, height });
  }
  return out;
}
