// Offscreen document (bundled into ext/offscreen.js).
// - probe: reads duration, resolution and qualities of a detected media URL.
// - fetch: downloads a direct file with the page's headers into private storage (OPFS).
// - hls: downloads an HLS stream (any quality, AES-128 included) and joins it into one MP4.
// The service worker sets the page's Referer/Origin with session rules before calling us.

import { Input, UrlSource, ALL_FORMATS, Output, Mp4OutputFormat, StreamTarget, Conversion } from "mediabunny";

const blobUrls = new Map(); // jobId -> blob url
const running = new Map(); // jobId -> { cancel() }

const sourceOptions = { requestInit: { credentials: "include" }, parallelism: 6 };

function withTimeout(promise, ms, onTimeout) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => {
        onTimeout?.();
        reject(new Error("timeout"));
      }, ms);
    }),
  ]);
}

// --- HLS playlist text helpers (to group variants and spot live streams) ---

function parsePlaylist(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const children = [];
  let isMaster = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("#EXT-X-STREAM-INF")) {
      isMaster = true;
      const next = lines.slice(i + 1).find((x) => x && !x.startsWith("#"));
      if (next) children.push(new URL(next, base).href);
    } else if (l.startsWith("#EXT-X-MEDIA:") || l.startsWith("#EXT-X-I-FRAME-STREAM-INF")) {
      isMaster = true;
      const m = /URI="([^"]+)"/.exec(l);
      if (m) children.push(new URL(m[1], base).href);
    }
  }
  return { isMaster, children, live: !isMaster && !/#EXT-X-ENDLIST/.test(text) };
}

async function probe({ url, kind }) {
  const out = { duration: null, width: null, height: null, qualities: [], children: [], live: false, isMaster: false };
  if (kind === "hls") {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    Object.assign(out, parsePlaylist(await res.text(), res.url));
    // A master playlist is live when its variants have no end.
    if (out.isMaster && out.children[0]) {
      const child = await fetch(out.children[0], { credentials: "include" }).catch(() => null);
      if (child?.ok) out.live = !/#EXT-X-ENDLIST/.test(await child.text());
    }
    if (out.live) return out; // reading a live stream's tracks would wait for it to end
  }
  if (kind === "dash") {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    out.live = /type="dynamic"/.test(xml);
    const d = /mediaPresentationDuration="P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/.exec(xml);
    if (d) out.duration = (+d[1] || 0) * 86400 + (+d[2] || 0) * 3600 + (+d[3] || 0) * 60 + (+d[4] || 0);
    const heights = [...xml.matchAll(/<Representation[^>]*\sheight="(\d+)"/g)].map((m) => +m[1]);
    out.qualities = [...new Set(heights)].sort((a, b) => b - a).map((h, i) => ({ index: i, height: h, width: null }));
    if (out.qualities[0]) out.height = out.qualities[0].height;
    return out;
  }
  const input = new Input({ source: new UrlSource(url, sourceOptions), formats: ALL_FORMATS });
  try {
    await withTimeout(
      (async () => {
        const videos = await input.getVideoTracks();
        for (let i = 0; i < videos.length; i++) {
          const v = videos[i];
          if (await v.hasOnlyKeyPackets?.()) continue; // I-frame-only trick-play tracks
          const [width, height, bitrate] = await Promise.all([v.getDisplayWidth(), v.getDisplayHeight(), v.getBitrate().catch(() => null)]);
          out.qualities.push({ index: i, width, height, bitrate });
        }
        out.qualities.sort((a, b) => b.height - a.height || (b.bitrate || 0) - (a.bitrate || 0));
        if (out.qualities[0]) ({ width: out.width, height: out.height } = out.qualities[0]);
        const primary = await input.getPrimaryVideoTrack();
        const tracks = primary ? [primary] : undefined;
        out.duration = await input.getDurationFromMetadata(tracks, { skipLiveWait: true });
        if (out.duration == null && kind !== "hls") out.duration = await input.computeDuration(tracks, { skipLiveWait: true });
        if (!videos.length) {
          const audio = await input.getPrimaryAudioTrack();
          if (audio) out.audioOnly = true;
        }
      })(),
      15000,
      () => input.dispose()
    );
  } finally {
    input.dispose();
  }
  return out;
}

// --- Writing into OPFS and handing back a blob URL ---

async function openJobFile(jobId) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(`job-${jobId}`, { create: true });
  return { root, handle, writable: await handle.createWritable() };
}

async function finishJobFile(jobId, handle, mime) {
  const file = await handle.getFile();
  // Give the blob a real type so Chrome keeps the video extension.
  const blobUrl = URL.createObjectURL(file.slice(0, file.size, mime || "video/mp4"));
  blobUrls.set(jobId, blobUrl);
  return { blobUrl, size: file.size };
}

function report(jobId, data) {
  chrome.runtime.sendMessage({ type: "progress", jobId, ...data }).catch(() => {});
}

async function fetchToFile({ jobId, url, mime }) {
  const { root, handle, writable } = await openJobFile(jobId);
  const abort = new AbortController();
  running.set(jobId, { cancel: () => abort.abort() });
  try {
    const res = await fetch(url, { credentials: "include", signal: abort.signal });
    if (!res.ok) throw new Error(`El servidor respondió ${res.status}`);
    const total = Number(res.headers.get("content-length")) || null;
    let done = 0,
      last = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      await writable.write(value);
      done += value.byteLength;
      if (Date.now() - last > 400) {
        last = Date.now();
        report(jobId, { done, total });
      }
    }
    await writable.close();
  } catch (e) {
    await writable.abort().catch(() => {});
    await root.removeEntry(`job-${jobId}`).catch(() => {});
    throw abort.signal.aborted ? new Error("Cancelado") : e;
  } finally {
    running.delete(jobId);
  }
  return finishJobFile(jobId, handle, mime);
}

async function downloadHls({ jobId, url, quality }) {
  const { root, handle, writable } = await openJobFile(jobId);
  const input = new Input({ source: new UrlSource(url, sourceOptions), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(writable, { chunked: true }) });
  let conversion;
  try {
    const videos = await input.getVideoTracks();
    const chosen = videos[quality] ?? (await input.getPrimaryVideoTrack());
    const audio = chosen ? await chosen.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();
    conversion = await Conversion.init({
      input,
      output,
      tracks: "all",
      video: (t) => (t === chosen ? {} : { discard: true }),
      audio: (t) => (t === audio ? {} : { discard: true }),
      showWarnings: false,
    });
    if (!conversion.isValid) {
      const why = conversion.discardedTracks.map((d) => d.reason).join(", ");
      throw new Error(`No se puede convertir este video (${why}).`);
    }
    running.set(jobId, { cancel: () => conversion.cancel() });
    let last = 0;
    conversion.onProgress = (p) => {
      if (Date.now() - last > 400) {
        last = Date.now();
        report(jobId, { percent: Math.floor(p * 100) });
      }
    };
    await conversion.execute();
  } catch (e) {
    await writable.abort().catch(() => {});
    await root.removeEntry(`job-${jobId}`).catch(() => {});
    throw /cancel/i.test(String(e?.name) + String(e?.message)) ? new Error("Cancelado") : e;
  } finally {
    running.delete(jobId);
    input.dispose();
  }
  return finishJobFile(jobId, handle, "video/mp4");
}

async function cleanup({ jobId }) {
  const u = blobUrls.get(jobId);
  if (u) URL.revokeObjectURL(u);
  blobUrls.delete(jobId);
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(`job-${jobId}`).catch(() => {});
  return { ok: true };
}

async function cancel({ jobId }) {
  await running.get(jobId)?.cancel();
  return { ok: true };
}

// Remove leftovers from jobs interrupted by a browser restart.
(async () => {
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys()) if (name.startsWith("job-")) await root.removeEntry(name).catch(() => {});
})();

const handlers = { probe, fetch: fetchToFile, hls: downloadHls, cleanup, cancel };

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== "offscreen") return;
  const run = handlers[msg.type];
  if (!run) return;
  run(msg).then(
    (r) => reply({ ok: true, ...r }),
    (e) => reply({ ok: false, error: String(e?.message || e) })
  );
  return true;
});
