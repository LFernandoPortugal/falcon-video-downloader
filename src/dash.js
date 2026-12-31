// DASH (.mpd) support: reads the manifest, downloads one video and one audio
// representation into private storage, where a cut download finds them again, then joins them into a single MP4 without re-encoding.

import { Input, BlobSource, ALL_FORMATS, Output, Mp4OutputFormat, StreamTarget, EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource } from "mediabunny";
import { fetchBytes, fetchRetry } from "./net.js";
import { lastName, partName } from "./parts.js";

const NS_FREE = (el, name) => [...el.children].filter((c) => c.localName === name);
const one = (el, name) => (el ? NS_FREE(el, name)[0] || null : null);

function isoDuration(s) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/.exec(s || "");
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}

// Resolve BaseURL elements from the MPD down to the representation.
function baseFor(chain, manifestUrl) {
  let base = manifestUrl;
  for (const el of chain) {
    const b = one(el, "BaseURL");
    if (b?.textContent.trim()) base = new URL(b.textContent.trim(), base).href;
  }
  return base;
}

function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(\w+)(?:%0(\d+)d)?\$/g, (all, name, width) => {
    if (name === "") return "$";
    if (!(name in vars)) return all;
    const v = String(vars[name]);
    return width ? v.padStart(Number(width), "0") : v;
  }).replace(/\$\$/g, "$");
}

// Merge SegmentTemplate attributes: the representation's wins over the adaptation set's.
function mergedTemplate(as, rep) {
  const a = one(as, "SegmentTemplate"), r = one(rep, "SegmentTemplate");
  if (!a && !r) return null;
  const get = (n) => r?.getAttribute(n) ?? a?.getAttribute(n);
  return { el: r && one(r, "SegmentTimeline") ? r : a && one(a, "SegmentTimeline") ? a : r || a, get };
}

// Returns [{ url, range? }] for the init segment followed by the media segments.
function segmentsFor(mpd, period, as, rep, manifestUrl, totalDuration) {
  const base = baseFor([mpd, period, as, rep], manifestUrl);
  const vars = { RepresentationID: rep.getAttribute("id"), Bandwidth: rep.getAttribute("bandwidth") };
  const tpl = mergedTemplate(as, rep);
  if (tpl) {
    const out = [];
    const init = tpl.get("initialization");
    if (init) out.push({ url: new URL(fillTemplate(init, vars), base).href });
    const media = tpl.get("media");
    const timescale = Number(tpl.get("timescale") || 1);
    let number = Number(tpl.get("startNumber") ?? 1);
    const timeline = one(tpl.el, "SegmentTimeline");
    if (timeline) {
      let t = 0;
      for (const s of NS_FREE(timeline, "S")) {
        if (s.hasAttribute("t")) t = Number(s.getAttribute("t"));
        const d = Number(s.getAttribute("d"));
        let r = Number(s.getAttribute("r") || 0);
        if (r < 0) r = Math.ceil((totalDuration * timescale - t) / d) - 1; // repeat until the end
        for (let i = 0; i <= r; i++) {
          out.push({ url: new URL(fillTemplate(media, { ...vars, Number: number++, Time: t }), base).href });
          t += d;
        }
      }
    } else {
      const d = Number(tpl.get("duration"));
      const count = Math.ceil((totalDuration * timescale) / d);
      for (let i = 0; i < count; i++) out.push({ url: new URL(fillTemplate(media, { ...vars, Number: number + i, Time: i * d }), base).href });
    }
    return out;
  }
  const list = one(rep, "SegmentList") || one(as, "SegmentList");
  if (list) {
    const out = [];
    const init = one(list, "Initialization");
    if (init) out.push({ url: new URL(init.getAttribute("sourceURL") || "", base).href, range: init.getAttribute("range") });
    for (const s of NS_FREE(list, "SegmentURL")) out.push({ url: new URL(s.getAttribute("media") || "", base).href, range: s.getAttribute("mediaRange") });
    return out;
  }
  // SegmentBase or a plain BaseURL: one file holds the whole representation.
  return [{ url: base }];
}

export function parseMpd(xml, manifestUrl) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const mpd = doc.documentElement;
  if (mpd.localName !== "MPD") throw new Error("El manifiesto DASH no es válido.");
  const live = mpd.getAttribute("type") === "dynamic";
  const period = one(mpd, "Period");
  const duration = isoDuration(mpd.getAttribute("mediaPresentationDuration") || period?.getAttribute("duration"));
  const video = [], audio = [];
  let drm = false;
  for (const as of NS_FREE(period, "AdaptationSet")) {
    if (one(as, "ContentProtection")) drm = true;
    const kind = (as.getAttribute("contentType") || as.getAttribute("mimeType") || "").split("/")[0];
    for (const rep of NS_FREE(as, "Representation")) {
      if (one(rep, "ContentProtection")) drm = true;
      const type = kind || (rep.getAttribute("mimeType") || "").split("/")[0];
      const entry = {
        id: rep.getAttribute("id"),
        bandwidth: Number(rep.getAttribute("bandwidth") || 0),
        width: Number(rep.getAttribute("width") || as.getAttribute("width") || 0),
        height: Number(rep.getAttribute("height") || as.getAttribute("height") || 0),
        lang: as.getAttribute("lang") || "",
        segments: () => segmentsFor(mpd, period, as, rep, manifestUrl, duration),
      };
      if (type === "video") video.push(entry);
      else if (type === "audio") audio.push(entry);
    }
  }
  video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  audio.sort((a, b) => b.bandwidth - a.bandwidth);
  return { live, duration, video, audio, drm };
}

const CHUNK = 8 * 1024 * 1024;

// A track that is one whole file is asked for in ranges, if the server accepts them, so that it can also
// be continued and doesn't have to fit in memory.
async function inRanges(url, signal, onRetry) {
  const res = await fetchRetry(url, { credentials: "include", headers: { Range: "bytes=0-0" }, signal }, { onRetry });
  const size = res.status === 206 && Number(/\/(\d+)$/.exec(res.headers.get("content-range") || "")?.[1]);
  res.body?.cancel().catch(() => {});
  if (!size) return [{ url }];
  return Array.from({ length: Math.ceil(size / CHUNK) }, (_, i) => ({ url, range: `${i * CHUNK}-${Math.min(size, (i + 1) * CHUNK) - 1}`, size }));
}

// Downloads the segments that `parts` doesn't have yet, several at a time, and returns one Blob with them
// in order. It points to the files, so nothing is copied.
async function downloadSegments(segments, track, parts, signal, onDone, onRetry) {
  const PARALLEL = 6;
  const names = segments.map((s, i) => partName(track, i, lastName(s.url), s.range, s.size));
  const failed = new AbortController(); // one that fails stops the rest
  const all = AbortSignal.any([signal, failed.signal]);
  let next = 0;
  const lane = async () => {
    while (next < segments.length) {
      all.throwIfAborted();
      const i = next++;
      const { url, range } = segments[i];
      const reused = !!(await parts.file(names[i]));
      if (!reused) {
        const headers = range ? { Range: `bytes=${range}` } : undefined;
        await parts.put(names[i], await fetchBytes(url, { credentials: "include", headers, signal: all }, { onRetry }));
      }
      onDone(reused);
    }
  };
  try {
    await Promise.all(Array.from({ length: PARALLEL }, lane));
  } catch (e) {
    failed.abort(e);
    throw e;
  }
  return new Blob(await Promise.all(names.map((n) => parts.file(n))));
}

// Join a video-only and an audio-only file into one MP4 by copying packets.
async function mux(files, writable) {
  const inputs = files.map((f) => new Input({ source: new BlobSource(f), formats: ALL_FORMATS }));
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(writable, { chunked: true }) });
  const streams = [];
  try {
    for (const input of inputs) {
      for (const track of await input.getTracks()) {
        if (track.type !== "video" && track.type !== "audio") continue;
        if (streams.some((s) => s.track.type === track.type)) continue;
        const codec = await track.getCodec();
        if (!codec) throw new Error("Códec no compatible con MP4.");
        const source = track.type === "video" ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
        if (track.type === "video") output.addVideoTrack(source, { rotation: await track.getRotation?.() });
        else output.addAudioTrack(source, { languageCode: await track.getLanguageCode().catch(() => undefined) });
        streams.push({ track, source, iter: new EncodedPacketSink(track).packets(), config: await track.getDecoderConfig(), first: true, next: null });
      }
    }
    if (!streams.length) throw new Error("No se encontró video ni audio.");
    await output.start();
    for (const s of streams) s.next = (await s.iter.next()).value ?? null;
    // Interleave packets by timestamp.
    for (;;) {
      const live = streams.filter((s) => s.next);
      if (!live.length) break;
      const s = live.reduce((a, b) => (b.next.timestamp < a.next.timestamp ? b : a));
      await s.source.add(s.next, s.first ? { decoderConfig: s.config } : undefined);
      s.first = false;
      s.next = (await s.iter.next()).value ?? null;
    }
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  } finally {
    inputs.forEach((i) => i.dispose());
  }
}

// Full DASH download. `height` picks the video quality (0 = best).
export async function downloadDash({ url, height, parts, writable, signal, report }) {
  const onRetry = () => report({ stage: "retrying" });
  const res = await fetchRetry(url, { credentials: "include", signal }, { onRetry });
  if (!res.ok) throw new Error(`El servidor respondió ${res.status}`);
  const m = parseMpd(await res.text(), res.url);
  if (m.drm) throw new Error("Este video está protegido con DRM y no se puede descargar.");
  if (m.live) throw new Error("Las transmisiones DASH en vivo aún no se pueden grabar.");
  const video = (height && m.video.find((v) => v.height <= height)) || m.video[0];
  const audio = m.audio[0];
  const tracks = [video, audio].filter(Boolean);
  if (!tracks.length) throw new Error("El manifiesto no tiene video ni audio.");

  const lists = [];
  for (const t of tracks) {
    const list = t.segments();
    lists.push(list.length === 1 && !list[0].range ? await inRanges(list[0].url, signal, onRetry) : list);
  }
  const total = lists.reduce((n, l) => n + l.length, 0);
  let done = 0, last = 0;
  const files = [];
  for (let k = 0; k < tracks.length; k++) {
    const { id, bandwidth, height: h } = tracks[k];
    const track = [tracks[k] === video ? "video" : "audio", id, bandwidth, h].join();
    files.push(await downloadSegments(lists[k], track, parts, signal, (reused) => {
      done++;
      if (reused || Date.now() - last <= 400) return;
      last = Date.now();
      report({ percent: Math.floor((95 * done) / total) });
    }, onRetry));
  }
  report({ percent: 96, stage: "merging" });
  await mux(files, writable);
  return { height: video?.height || null };
}
