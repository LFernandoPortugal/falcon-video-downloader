// Offscreen document (bundled into ext/offscreen.js).
// - probe: reads duration, resolution and qualities of a detected media URL.
// - fetch: downloads a direct file with the page's headers into private storage (OPFS).
// - hls: downloads an HLS stream (any quality, AES-128 included) and joins it into one MP4.
// The service worker sets the page's Referer/Origin with session rules before calling us.

import { Input, UrlSource, ALL_FORMATS, Output, Mp4OutputFormat, StreamTarget, Conversion } from "mediabunny";
import { parseMpd, downloadDash } from "./dash.js";
import { parseMaster, recordLive } from "./live.js";
import { fetchRetry, retryingSource } from "./net.js";
import { hlsSource } from "./gaps.js";
import { openParts, removeEntry, removeParts, sweep } from "./parts.js";

const blobUrls = new Map(); // jobId -> blob url
const running = new Map(); // jobId -> { cancel() }
const diagnostics = new Map(); // jobId -> function that describes what the job requested

const sourceOptions = (extra = retryingSource()) => ({ requestInit: { credentials: "include" }, parallelism: 6, ...extra });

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

async function probe({ url, kind, cookies }) {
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
    if (out.live) {
      // Reading a live stream's tracks would wait for it to end: take qualities from the playlist.
      if (out.isMaster) {
        const res2 = await fetch(url, { credentials: "include" });
        out.qualities = parseMaster(await res2.text(), res2.url).map((v, index) => ({ index, width: v.width, height: v.height, bitrate: v.bandwidth }));
        if (out.qualities[0]) ({ width: out.width, height: out.height } = out.qualities[0]);
      }
      return out;
    }
  }
  if (kind === "dash") {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const m = parseMpd(await res.text(), res.url);
    out.live = m.live;
    out.drm = m.drm;
    out.duration = m.duration || null;
    const seen = new Set();
    out.qualities = m.video.filter((v) => !seen.has(v.height) && seen.add(v.height)).map((v, index) => ({ index, width: v.width, height: v.height, bitrate: v.bandwidth }));
    if (out.qualities[0]) ({ width: out.width, height: out.height } = out.qualities[0]);
    if (!m.video.length && m.audio.length) out.audioOnly = true;
    return out;
  }
  const hls = kind === "hls" ? hlsSource({ cookies }) : null;
  const input = new Input({ source: new UrlSource(url, sourceOptions(hls?.options)), formats: ALL_FORMATS });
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
    hls?.stop();
    input.dispose();
  }
  return out;
}

// --- Writing into OPFS and handing back a blob URL ---

async function openJobFile(jobId) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(`job-${jobId}`, { create: true });
  return { handle, writable: await handle.createWritable() };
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

const reportRetry = (jobId) => report(jobId, { stage: "retrying" });

async function fetchToFile({ jobId, url, mime }) {
  const { handle, writable } = await openJobFile(jobId);
  const abort = new AbortController();
  running.set(jobId, { cancel: () => abort.abort() });
  try {
    const res = await fetchRetry(url, { credentials: "include", signal: abort.signal }, { onRetry: () => reportRetry(jobId) });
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
    await removeEntry(`job-${jobId}`);
    throw abort.signal.aborted ? new Error("Cancelado") : e;
  } finally {
    running.delete(jobId);
  }
  return finishJobFile(jobId, handle, mime);
}

// Asks the page's own content script for a file, through the service worker.
async function pageFetch(jobId, url, range, signal) {
  const timeout = new Promise((r) => setTimeout(r, 60000, null));
  const r = await Promise.race([chrome.runtime.sendMessage({ type: "pageFetch", jobId, url, range }).catch(() => null), timeout]);
  signal.throwIfAborted();
  if (r?.data) return Uint8Array.fromBase64 ? Uint8Array.fromBase64(r.data) : Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
  const name = new URL(url).pathname.split("/").pop();
  throw Object.assign(new Error(`${r?.status ? `El servidor respondió ${r.status}` : "No se pudo pedir desde la página"} en ${name}. Prueba de nuevo en unos minutos.`), { final: true });
}

// When a download goes on after a cut, its address may no longer be valid.
async function checkAddress(url, signal) {
  const res = await fetchRetry(url, { credentials: "include", signal });
  res.body?.cancel().catch(() => {});
  if (res.status >= 400) throw new Error(`El enlace del video ya venció (${res.status}). Abre la página del video, reprodúcelo y pulsa Continuar.`);
}

// `keep`: what was downloaded stays if it fails, to go on later. A cancelled download leaves nothing.
async function downloadHls({ jobId, url, quality, cookies, keep, resumed }) {
  const parts = keep ? await openParts(jobId) : null;
  const { handle, writable } = await openJobFile(jobId);
  let percent = 0;
  const source = hlsSource({
    onRetry: () => report(jobId, { stage: "retrying", percent }),
    cookies,
    parts,
    pageFetch: (u, range, signal) => pageFetch(jobId, u, range, signal),
  });
  diagnostics.set(jobId, source.diagnostic);
  for (const old of diagnostics.keys()) if (diagnostics.size > 5) diagnostics.delete(old);
  const input = new Input({ source: new UrlSource(url, sourceOptions(source.options)), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(writable, { chunked: true }) });
  let conversion;
  let cancelled = false;
  running.set(jobId, {
    cancel: () => {
      cancelled = true;
      conversion?.cancel().catch(() => {});
      source.stop();
      input.dispose(); // stops the requests, also one waiting to retry
    },
  });
  try {
    if (resumed) await checkAddress(url);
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
    if (cancelled) throw new Error("Cancelado");
    source.hurry();
    let last = 0;
    conversion.onProgress = (p) => {
      percent = Math.floor(p * 100);
      if (Date.now() - last > 400) {
        last = Date.now();
        report(jobId, { percent });
      }
    };
    await conversion.execute();
  } catch (e) {
    await writable.abort().catch(() => {});
    await removeEntry(`job-${jobId}`);
    if (cancelled) await removeParts(jobId);
    throw cancelled ? new Error("Cancelado") : e;
  } finally {
    running.delete(jobId);
    source.stop();
    input.dispose();
  }
  return { ...(await finishJobFile(jobId, handle, "video/mp4")), missing: source.missing(), lowered: source.lowered() };
}

// Runs a job that writes into its OPFS file; on failure removes it.
async function runJob(jobId, mime, work) {
  const { handle, writable } = await openJobFile(jobId);
  const abort = new AbortController();
  running.set(jobId, { cancel: () => abort.abort(), abort });
  let extra;
  try {
    extra = await work({ writable, signal: abort.signal, report: (d) => report(jobId, d) });
    if (!writable.locked) await writable.close(); // a StreamTarget closes it itself
  } catch (e) {
    if (!writable.locked) await writable.abort().catch(() => {});
    await removeEntry(`job-${jobId}`);
    throw abort.signal.aborted ? new Error("Cancelado") : e;
  } finally {
    running.delete(jobId);
  }
  return { ...(await finishJobFile(jobId, handle, mime(extra))), ...extra };
}

function downloadDashJob({ jobId, url, height, keep, resumed }) {
  return runJob(jobId, () => "video/mp4", async (ctx) => {
    try {
      if (resumed) await checkAddress(url, ctx.signal);
      return await downloadDash({ url, height, parts: await openParts(jobId), ...ctx });
    } catch (e) {
      if (!keep || ctx.signal.aborted) await removeParts(jobId);
      throw e;
    }
  });
}

// A video that was complete but not saved yet.
async function joined({ jobId }) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(`job-${jobId}`);
  if (!(await handle.getFile()).size) throw new Error("vacío");
  return finishJobFile(jobId, handle, "video/mp4");
}

// Stopping a recording is not an error: the file recorded so far is kept.
function recordLiveJob({ jobId, url, height }) {
  return runJob(jobId, (r) => (r.ext === "mp4" ? "video/mp4" : "video/mp2t"), async (ctx) => {
    const signal = ctx.signal;
    const stop = new AbortController();
    running.get(jobId).cancel = () => stop.abort(); // "cancel" = stop and keep
    const r = await recordLive({ url, height, ...ctx, signal: stop.signal });
    if (signal.aborted) throw new Error("Cancelado");
    if (!r.bytes) throw new Error("No se grabó nada.");
    return r;
  });
}

// `keepFile`: it could not be saved, and will be tried again.
async function cleanup({ jobId, keepFile }) {
  stopBeat(jobId);
  const u = blobUrls.get(jobId);
  if (u) URL.revokeObjectURL(u);
  blobUrls.delete(jobId);
  if (keepFile) return { ok: true };
  await removeParts(jobId);
  await removeEntry(`job-${jobId}`);
  return { ok: true };
}

async function cancel({ jobId }) {
  await running.get(jobId)?.cancel();
  return { ok: true };
}

// Chrome stops an idle service worker. A message every 20 s keeps it awake while there is work;
// if it stops anyway, the job goes on and the worker finds it again when it starts.
const beats = new Map(); // jobId -> interval
function startBeat(jobId) {
  beats.set(jobId, setInterval(() => report(jobId, { beat: true }), 20000));
}
function stopBeat(jobId) {
  clearInterval(beats.get(jobId));
  beats.delete(jobId);
}

function explain(e) {
  if (e?.name === "QuotaExceededError") return "No hay espacio suficiente en el disco para este video.";
  return String(e?.message || e || "error desconocido"); // the service worker looks for the exact word "Cancelado"
}

const handlers = { probe, fetch: fetchToFile, hls: downloadHls, dash: downloadDashJob, live: recordLiveJob, cleanup, cancel, status, joined, dropParts: async ({ jobId }) => removeParts(jobId), sweep: async ({ keep }) => sweep(keep), diagnostic: async ({ jobId }) => ({ job: diagnostics.get(jobId)?.() ?? null }) };

// Chrome may stop the service worker at any moment, so a job doesn't depend on it: the result is
// sent as a message, which starts the worker again, and repeated until the worker takes it.
const results = new Map(); // jobId -> result not taken yet
async function deliver(jobId, result) {
  results.set(jobId, result);
  while (results.has(jobId)) {
    const ack = await chrome.runtime.sendMessage({ type: "jobDone", jobId, result }).catch(() => null);
    if (ack?.taken) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  results.delete(jobId);
}

async function status({ jobId }) {
  return { alive: beats.has(jobId) || results.has(jobId) };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== "offscreen") return;
  const run = handlers[msg.type];
  if (!run) return;
  if (["fetch", "hls", "dash", "live"].includes(msg.type)) {
    startBeat(msg.jobId);
    run(msg).then(
      (r) => deliver(msg.jobId, { ok: true, ...r }),
      (e) => {
        stopBeat(msg.jobId);
        deliver(msg.jobId, { ok: false, error: explain(e) });
      }
    );
    reply({ ok: true });
    return;
  }
  run(msg).then(
    (r) => reply({ ok: true, ...r }),
    (e) => reply({ ok: false, error: explain(e) })
  );
  return true;
});
