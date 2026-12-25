// Falcon Video Downloader: service worker.
// Detects media responses per tab, reads their duration/quality, and downloads them on request.

import { UPDATE_HOST, availableUpdate, checkForUpdate, dismissUpdate } from "./update.js";

const VIDEO_EXT = ["mp4", "m4v", "webm", "mkv", "mov", "flv", "avi", "3gp", "ogv", "wmv"];
const AUDIO_EXT = ["mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac", "weba"];
const SEGMENT_EXT = ["ts", "m4s", "m2ts", "cmfv", "cmfa"];
const MIN_DIRECT_SIZE = 150 * 1024; // ignore tiny clips (ads, previews, icons)
const HEADER_TTL_MS = 10 * 60 * 1000;
const SKIP_HOSTS = [/(^|\.)googlevideo\.com$/]; // YouTube serves chunks; needs a dedicated handler later
const REQUEST_TYPES = ["media", "xmlhttprequest", "other", "object", "sub_frame", "main_frame"];

// tabId -> Map(key -> item)
const tabs = new Map();
// requestId -> { time, headers }
const requestHeaders = new Map();

const restored = restoreState();

async function restoreState() {
  try {
    const { media = {} } = await chrome.storage.session.get("media");
    for (const [tabId, items] of Object.entries(media)) {
      tabs.set(Number(tabId), new Map(items.map((i) => [i.key, i])));
    }
  } catch (e) {
    console.warn("restore failed", e);
  }
}

let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const media = {};
    for (const [tabId, items] of tabs) media[tabId] = [...items.values()];
    chrome.storage.session.set({ media }).catch(() => {});
  }, 300);
}

// ---------- Detection ----------

function extOf(pathname) {
  const last = pathname.split("/").pop() || "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}

function header(list, name) {
  const h = list?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : null;
}

function totalSize(responseHeaders) {
  const range = header(responseHeaders, "content-range");
  if (range) {
    const m = /\/(\d+)\s*$/.exec(range);
    if (m) return Number(m[1]);
  }
  const len = header(responseHeaders, "content-length");
  return len ? Number(len) : null;
}

// Decide what a response is: { kind: "direct" | "hls" | "dash", ext, media: "video" | "audio" }
function classify(url, mime) {
  const ext = extOf(url.pathname);
  mime = (mime || "").toLowerCase().split(";")[0].trim();

  if (SEGMENT_EXT.includes(ext)) return null;
  if (mime.includes("mpegurl") || ext === "m3u8") return { kind: "hls", ext: "mp4", media: "video" };
  if (mime === "application/dash+xml" || ext === "mpd") return { kind: "dash", ext: "mp4", media: "video" };

  if (mime.startsWith("video/") && mime !== "video/mp2t") {
    const sub = { quicktime: "mov", "x-matroska": "mkv", "x-flv": "flv", "x-msvideo": "avi", "x-ms-wmv": "wmv" }[mime.slice(6)] || mime.slice(6);
    return { kind: "direct", ext: VIDEO_EXT.includes(ext) ? ext : sub, media: "video" };
  }
  if (mime.startsWith("audio/") && !mime.includes("mpegurl")) {
    const sub = { mpeg: "mp3", mp4: "m4a", "x-m4a": "m4a", "x-wav": "wav", webm: "weba" }[mime.slice(6)] || mime.slice(6);
    return { kind: "direct", ext: AUDIO_EXT.includes(ext) ? ext : sub, media: "audio" };
  }
  // Servers that answer with a generic type but a clear extension.
  if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream") {
    if (VIDEO_EXT.includes(ext)) return { kind: "direct", ext, media: "video" };
    if (AUDIO_EXT.includes(ext)) return { kind: "direct", ext, media: "audio" };
  }
  return null;
}

// Same file requested twice (new token, byte range...) should give one row.
function mediaKey(url, kind, size) {
  const u = new URL(url);
  for (const p of ["range", "bytestart", "byteend", "_", "t"]) u.searchParams.delete(p);
  if (kind === "direct" && size) return `${u.origin}${u.pathname}#${size}`;
  if (kind === "hls") return u.origin + u.pathname; // playlist tokens change on every request
  return u.origin + u.pathname + u.search;
}

function samePlaylist(a, b) {
  try {
    const x = new URL(a), y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

function updateBadge(tabId) {
  const n = visibleItems(tabId).length;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : null }).catch(() => {}); // null: show the update mark, if any
  if (n) chrome.action.setBadgeBackgroundColor({ tabId, color: "#e8452f" }).catch(() => {});
}

// Hide quality/audio playlists that already belong to a master playlist in the same tab.
function visibleItems(tabId) {
  const all = [...(tabs.get(tabId)?.values() || [])];
  const children = all.flatMap((i) => i.children || []);
  return all.filter((i) => !(i.kind === "hls" && children.some((c) => samePlaylist(c, i.url))));
}

// Remove a tab's items. With `before`, only items seen before that time
// (events from different APIs can arrive slightly out of order).
function clearTab(tabId, before = Infinity) {
  const list = tabs.get(tabId);
  if (list) {
    for (const [key, item] of list) if (item.time < before) list.delete(key);
    if (!list.size) tabs.delete(tabId);
    saveState();
  }
  updateBadge(tabId);
}

async function addMedia(tabId, item) {
  await restored;
  let list = tabs.get(tabId);
  if (!list) tabs.set(tabId, (list = new Map()));
  const prev = list.get(item.key);
  if (prev) {
    // Keep the largest size we have seen and the freshest URL and headers.
    prev.size = Math.max(prev.size || 0, item.size || 0) || null;
    prev.headers = item.headers || prev.headers;
    prev.url = item.url;
  } else {
    try {
      const tab = await chrome.tabs.get(tabId);
      item.title = tab.title || "";
      item.pageUrl = tab.url || item.pageUrl;
    } catch {}
    list.set(item.key, item);
    queueProbe(tabId, item);
  }
  updateBadge(tabId);
  saveState();
}

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    const now = Date.now();
    requestHeaders.set(d.requestId, { time: now, headers: d.requestHeaders || [] });
    if (requestHeaders.size > 2000) {
      for (const [id, v] of requestHeaders) if (now - v.time > HEADER_TTL_MS) requestHeaders.delete(id);
    }
  },
  { urls: ["<all_urls>"], types: REQUEST_TYPES },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    const sent = requestHeaders.get(d.requestId);
    requestHeaders.delete(d.requestId);
    if (d.tabId < 0 || d.statusCode < 200 || d.statusCode > 299) return;

    let url;
    try {
      url = new URL(d.url);
    } catch {
      return;
    }
    if (!url.protocol.startsWith("http")) return;
    if (SKIP_HOSTS.some((re) => re.test(url.hostname))) return;

    const mime = header(d.responseHeaders, "content-type");
    const info = classify(url, mime);
    if (!info) return;

    const size = totalSize(d.responseHeaders);
    if (info.kind === "direct" && size !== null && size < MIN_DIRECT_SIZE) return;

    const keep = {};
    for (const name of ["referer", "origin"]) {
      const v = header(sent?.headers, name);
      if (v) keep[name] = v;
    }
    const disposition = header(d.responseHeaders, "content-disposition");
    const fromHeader = disposition && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
    let fileName = url.pathname.split("/").pop() || "";
    try {
      fileName = decodeURIComponent(fileName);
    } catch {}

    addMedia(d.tabId, {
      key: mediaKey(d.url, info.kind, size),
      url: d.url,
      kind: info.kind,
      media: info.media,
      ext: info.ext,
      mime: mime || "",
      size,
      serverName: fromHeader ? decodeURIComponent(fromHeader[1]) : null,
      fileName,
      headers: keep,
      pageUrl: d.initiator || "",
      time: d.timeStamp,
    });
  },
  { urls: ["<all_urls>"], types: REQUEST_TYPES },
  ["responseHeaders", "extraHeaders"]
);

// New page in the tab: start a fresh list.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0) restored.then(() => clearTab(d.tabId, d.timeStamp));
});
chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

// ---------- Offscreen helper and page headers ----------

let offscreenReady = null;
function ensureOffscreen() {
  offscreenReady ??= chrome.offscreen
    .createDocument({ url: "offscreen.html", reasons: ["BLOBS"], justification: "Leer y unir videos descargados." })
    .catch((e) => {
      if (!/single offscreen/i.test(String(e.message))) {
        offscreenReady = null;
        throw e;
      }
    });
  return offscreenReady;
}

async function offscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: "offscreen", ...msg });
}

// The extension's own requests carry no page Referer/Origin, and many sites refuse them.
// Session rules add the page's headers to requests made by the extension (tab -1):
// a specific rule for the media's host, and, while downloading, a general one for
// segment and key hosts. Host rules win over the general one.
async function addHeaderRules(item, general) {
  const set = Object.entries(item.headers || {}).map(([header, value]) => ({ header, operation: "set", value }));
  if (!set.length) return [];
  const base = { action: { type: "modifyHeaders", requestHeaders: set } };
  const cond = { tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ["xmlhttprequest", "media", "other"] };
  const rules = [{ ...base, id: newRuleId(), priority: 2, condition: { ...cond, requestDomains: [new URL(item.url).hostname] } }];
  if (general) rules.push({ ...base, id: newRuleId(), priority: 1, condition: { ...cond, excludedRequestDomains: [UPDATE_HOST] } });
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    return rules.map((r) => r.id);
  } catch (e) {
    console.warn("header rule failed", e);
    return [];
  }
}

let ruleSeq = 0;
function newRuleId() {
  ruleSeq = (ruleSeq % 1e6) + 1;
  return Math.floor(Date.now() / 1000) % 1e3 * 1e6 + ruleSeq;
}

async function removeHeaderRules(ids) {
  if (ids?.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }).catch(() => {});
}

// Start clean: rules left by a previous run would send stale headers.
chrome.declarativeNetRequest.getSessionRules().then((r) => removeHeaderRules(r.map((x) => x.id)));

// ---------- Probing (duration, resolution, qualities) ----------

const probeQueue = [];
let probing = 0;

function queueProbe(tabId, item) {
  probeQueue.push({ tabId, key: item.key });
  pumpProbes();
}

async function pumpProbes() {
  while (probing < 2 && probeQueue.length) {
    const { tabId, key } = probeQueue.shift();
    const item = tabs.get(tabId)?.get(key);
    if (!item || item.probed) continue;
    probing++;
    (async () => {
      const ruleIds = await addHeaderRules(item, false);
      try {
        const res = await offscreen({ type: "probe", url: item.url, kind: item.kind });
        if (res?.ok) {
          const { ok, ...info } = res;
          Object.assign(item, info);
          if (info.audioOnly) item.media = "audio";
        }
        // DASH qualities come from the manifest; yt-dlp picks the matching stream by height.
      } catch (e) {
        console.warn("probe failed", e);
      } finally {
        item.probed = true;
        await removeHeaderRules(ruleIds);
        probing--;
        updateBadge(tabId);
        saveState();
        pumpProbes();
      }
    })();
  }
}

// ---------- Downloads ----------

function safeName(s) {
  return (
    (s || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "")
      .slice(0, 120) || "video"
  );
}

function buildFilename(item, quality) {
  if (item.serverName && item.kind === "direct") return safeName(item.serverName);
  const base = safeName(item.title || item.fileName.replace(/\.[^.]+$/, ""));
  const tag = quality?.height ? ` (${quality.height}p)` : "";
  return `${base}${tag}.${item.ext}`;
}

// Some systems reject names with accents or symbols: fall back to plain ASCII.
function asciiName(name) {
  const ext = name.split(".").pop();
  const plain = name.normalize("NFD").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
  return /^[^.]/.test(plain) ? plain : `video.${ext}`;
}

async function startDownload(opts) {
  try {
    return await chrome.downloads.download(opts);
  } catch (e) {
    if (!/filename/i.test(String(e.message))) throw e;
    return chrome.downloads.download({ ...opts, filename: asciiName(opts.filename) });
  }
}

// downloadId -> { item, saveAs, mode: "direct" | "blob", jobId }
const jobs = new Map();
// item key -> { text, jobId }
const progress = new Map();
// offscreen jobId -> item key
const jobKeys = new Map();

function setProgress(key, text, jobId) {
  if (text) progress.set(key, { text, jobId: jobId ?? progress.get(key)?.jobId ?? null });
  else progress.delete(key);
}

// 1) Direct files: let Chrome download the URL itself (fast, resumable, in Chrome's download bar).
async function downloadDirect(item, saveAs) {
  const id = await startDownload({ url: item.url, filename: buildFilename(item), saveAs: !!saveAs, conflictAction: "uniquify" });
  jobs.set(id, { item, saveAs, mode: "direct" });
  return id;
}

// 2) Through the offscreen document: direct files the server refused, and HLS streams.
async function downloadInOffscreen(item, saveAs, quality) {
  const jobId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const q = item.qualities?.find((x) => x.index === quality) || item.qualities?.[0] || null;
  setProgress(item.key, "Preparando…", jobId);
  jobKeys.set(jobId, item.key);
  const ruleIds = await addHeaderRules(item, true);
  let res;
  try {
    if (item.live) res = await offscreen({ type: "live", jobId, url: item.url, height: q?.height || 0 });
    else if (item.kind === "dash") res = await offscreen({ type: "dash", jobId, url: item.url, height: q?.height || 0 });
    else if (item.kind === "hls") res = await offscreen({ type: "hls", jobId, url: item.url, quality: q?.index ?? null });
    else res = await offscreen({ type: "fetch", jobId, url: item.url, mime: item.mime.split(";")[0] });
  } finally {
    await removeHeaderRules(ruleIds);
    jobKeys.delete(jobId);
  }
  if (!res?.ok) {
    setProgress(item.key, res?.error === "Cancelado" ? null : `Error: ${res?.error || "no se pudo descargar"}`);
    if (res?.error !== "Cancelado") throw new Error(res?.error || "No se pudo descargar.");
    return null;
  }
  setProgress(item.key, "Guardando…", jobId);
  let filename = buildFilename(item, item.kind !== "direct" ? (res.height ? { height: res.height } : q) : null);
  if (res.ext) filename = filename.replace(/\.[^.]+$/, `.${res.ext}`);
  const id = await startDownload({ url: res.blobUrl, filename, saveAs: !!saveAs, conflictAction: "uniquify" });
  jobs.set(id, { item, saveAs, mode: "blob", jobId });
  return id;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "progress") return;
  const key = jobKeys.get(msg.jobId);
  if (!key) return;
  const mb = (n) => (n / 1048576).toFixed(1);
  let text;
  if (msg.recorded != null) {
    const t = msg.recorded, mm = Math.floor(t / 60), ss = String(t % 60).padStart(2, "0");
    text = `Grabando… ${mm}:${ss} · ${mb(msg.bytes || 0)} MB`;
  } else if (msg.stage === "merging") text = "Uniendo audio y video…";
  else if (msg.percent != null) text = `Descargando ${msg.percent}%`;
  else if (msg.total) text = `Descargando ${Math.floor((100 * msg.done) / msg.total)}%`;
  else text = `Descargando ${mb(msg.done)} MB`;
  setProgress(key, text, msg.jobId);
});

// Errors where retrying with the page's headers can help.
const RETRY_ERRORS = /^(SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|SERVER_BAD_CONTENT|SERVER_FAILED|SERVER_CERT_PROBLEM|NETWORK_FAILED|FILE_FAILED)$/;

chrome.downloads.onChanged.addListener(async (delta) => {
  const job = jobs.get(delta.id);
  const state = delta.state?.current;
  if (!job || (state !== "complete" && state !== "interrupted")) return;
  jobs.delete(delta.id);
  if (job.mode === "blob") {
    setProgress(job.item.key, state === "complete" ? "Listo ✓" : null);
    offscreen({ type: "cleanup", jobId: job.jobId }).catch(() => {});
    return;
  }
  const error = delta.error?.current || "";
  if (state === "interrupted" && RETRY_ERRORS.test(error)) {
    chrome.downloads.erase({ id: delta.id }).catch(() => {});
    downloadInOffscreen(job.item, job.saveAs).catch(() => {});
  }
});

// ---------- Helper app (yt-dlp + ffmpeg on the computer) ----------
// Covers what the browser alone can't: YouTube and other sites read from the page URL,
// DASH (.mpd) and live streams.

const HELPER = "com.falcon.videodl";
let helperStatus = null; // { ok, ytdlp, deno, ... } or { ok: false, error }

async function checkHelper() {
  try {
    const r = await chrome.runtime.sendNativeMessage(HELPER, { type: "ping" });
    helperStatus = { ok: true, ...r };
  } catch (e) {
    helperStatus = { ok: false, error: String(e.message || e) };
  }
  return helperStatus;
}

async function helperCall(msg) {
  const r = await chrome.runtime.sendNativeMessage(HELPER, msg);
  if (r?.type === "error") throw new Error(r.error);
  return r;
}

// tabId -> { url, state: "loading" | "ready" | "error", info, error }
const pageInfo = new Map();
// progress key -> native port (to cancel)
const helperPorts = new Map();
// progress key -> saved file path
const savedFiles = new Map();

const AUTO_ANALYZE = [/(^|\.)youtube\.com$/, /^youtu\.be$/];

async function analyzePage(tabId, url) {
  const cur = pageInfo.get(tabId);
  if (cur && cur.url === url && cur.state !== "error") return cur;
  const entry = { url, state: "loading" };
  pageInfo.set(tabId, entry);
  try {
    entry.info = await helperCall({ type: "info", url });
    entry.state = "ready";
  } catch (e) {
    entry.state = "error";
    entry.error = String(e.message || e);
  }
  return entry;
}

function helperDownload(key, req) {
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(HELPER);
    helperPorts.set(key, port);
    savedFiles.delete(key);
    setProgress(key, req.live ? "Grabando…" : "Preparando…");
    let finished = false;
    port.onMessage.addListener((m) => {
      if (m.type === "progress") {
        if (m.stage === "merging") setProgress(key, "Uniendo audio y video…");
        else if (req.live) setProgress(key, `Grabando… ${m.bytes ? (m.bytes / 1048576).toFixed(1) + " MB" : ""}`);
        else if (m.percent != null) setProgress(key, `Descargando ${Math.floor(m.percent)}%${m.speed && !/unknown/i.test(m.speed) ? " · " + m.speed : ""}`);
      } else if (m.type === "done") {
        finished = true;
        savedFiles.set(key, m.file);
        setProgress(key, "Listo ✓");
      } else if (m.type === "error") {
        finished = true;
        setProgress(key, `Error: ${m.error}`);
      }
    });
    port.onDisconnect.addListener(() => {
      helperPorts.delete(key);
      if (!finished && progress.get(key)?.text && !/^(Listo|Error|Grabación detenida)/.test(progress.get(key).text)) {
        const err = chrome.runtime.lastError?.message;
        setProgress(key, err ? `Error: ${err}` : null);
      }
      resolve();
    });
    port.postMessage({ type: "download", ...req });
  });
}

function cancelHelper(key) {
  const port = helperPorts.get(key);
  if (!port) return false;
  port.disconnect(); // the helper stops yt-dlp when the port closes
  helperPorts.delete(key);
  return true;
}

const HEADER_NAMES = { referer: "Referer", origin: "Origin" };
function helperHeaders(item) {
  const out = {};
  for (const [k, v] of Object.entries(item.headers || {})) out[HEADER_NAMES[k] || k] = v;
  return out;
}

// ---------- New version notice ----------

// A mark on the icon for tabs without videos; the video count wins where there is one.
async function showUpdateMark() {
  const update = await availableUpdate();
  const on = update && !update.dismissed;
  await chrome.action.setBadgeText({ text: on ? "↑" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#2f6fe8" });
  await chrome.action.setTitle({ title: on ? `Falcon Video Downloader: hay una versión nueva (${update.latest})` : chrome.runtime.getManifest().action.default_title });
}

async function refreshUpdate() {
  await checkForUpdate();
  await showUpdateMark();
}

// After the reload button in actualizar.html: show whether the new files were loaded.
chrome.storage.local.get("showUpdateResult").then(async ({ showUpdateResult }) => {
  if (!showUpdateResult) return;
  await chrome.storage.local.remove("showUpdateResult");
  chrome.tabs.create({ url: chrome.runtime.getURL("actualizar.html?reloaded") });
});

// ---------- Popup messages ----------

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target === "offscreen" || msg.type === "progress") return;
  (async () => {
    await restored;
    if (msg.type === "list") {
      const items = visibleItems(msg.tabId)
        .sort((a, b) => (b.duration || 0) - (a.duration || 0) || (b.size || 0) - (a.size || 0))
        .map((i) => ({ ...i, progress: progress.get(i.key)?.text || null, saved: savedFiles.get(i.key) || null }));
      const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      let page = pageInfo.get(msg.tabId);
      if (page && page.url !== tab?.url) page = null; // the tab moved to another video
      const pageKey = page ? `page:${page.url}` : null;
      return {
        items,
        helper: helperStatus,
        update: await availableUpdate(),
        pageUrl: tab?.url || "",
        page: page ? { ...page, key: pageKey, progress: progress.get(pageKey)?.text || null, saved: savedFiles.get(pageKey) || null } : null,
      };
    }
    if (msg.type === "helperStatus") return checkHelper();
    if (msg.type === "checkUpdate") {
      await refreshUpdate();
      return { ok: true };
    }
    if (msg.type === "dismissUpdate") {
      await dismissUpdate();
      await showUpdateMark();
      return { ok: true };
    }
    if (msg.type === "clear") {
      clearTab(msg.tabId);
      pageInfo.delete(msg.tabId);
      return { ok: true };
    }
    if (msg.type === "analyze") {
      const tab = await chrome.tabs.get(msg.tabId);
      if (!/^https?:/.test(tab.url || "")) return { ok: false, error: "Esta página no se puede analizar." };
      if (!msg.force && !AUTO_ANALYZE.some((re) => re.test(new URL(tab.url).hostname))) return { ok: true, skipped: true };
      if (msg.force && pageInfo.get(msg.tabId)?.url === tab.url) pageInfo.delete(msg.tabId);
      analyzePage(msg.tabId, tab.url);
      return { ok: true };
    }
    if (msg.type === "pageDownload") {
      const page = pageInfo.get(msg.tabId);
      if (page?.state !== "ready") return { ok: false, error: "Primero analiza la página." };
      const key = `page:${page.url}`;
      const tag = msg.mode === "audio" ? "" : msg.height ? ` (${msg.height}p)` : "";
      helperDownload(key, {
        url: page.url,
        height: msg.height || 0,
        mode: msg.mode,
        live: page.info.isLive,
        filename: safeName(page.info.title || "video") + tag,
      });
      return { ok: true, background: true };
    }
    if (msg.type === "openFile") {
      const file = savedFiles.get(msg.key);
      await helperCall({ type: "open", file: typeof file === "string" ? file : null }).catch(() => {});
      return { ok: true };
    }
    const item = tabs.get(msg.tabId)?.get(msg.key);
    if (msg.type === "cancel") {
      if (cancelHelper(msg.key)) {
        const live = /^page:/.test(msg.key) ? pageInfo.get(msg.tabId)?.info?.isLive : item?.live;
        setProgress(msg.key, live ? "Grabación detenida ✓" : null);
        if (live) savedFiles.set(msg.key, true); // the recording stays in Downloads
        return { ok: true };
      }
      const jobId = progress.get(msg.key)?.jobId;
      if (item?.live && jobId) {
        setProgress(msg.key, "Deteniendo y guardando…", jobId); // the recording so far is saved
        await offscreen({ type: "cancel", jobId }).catch(() => {});
        return { ok: true };
      }
      if (jobId) await offscreen({ type: "cancel", jobId }).catch(() => {});
      setProgress(msg.key, null);
      return { ok: true };
    }
    if (msg.type === "download") {
      if (!item) return { ok: false, error: "El video ya no está en la lista." };
      try {
        if (item.kind === "dash" || item.live) {
          if (item.drm) return { ok: false, error: "Este video está protegido con DRM y no se puede descargar." };
          // In the browser first; if that fails and the helper is installed, let yt-dlp try.
          downloadInOffscreen(item, msg.saveAs, msg.quality).catch(async () => {
            if (!(await checkHelper()).ok) return;
            const q = item.qualities?.find((x) => x.index === msg.quality) || item.qualities?.[0];
            helperDownload(item.key, {
              url: item.url,
              headers: helperHeaders(item),
              height: q?.height || 0,
              live: !!item.live,
              filename: safeName(item.title || "video") + (q?.height ? ` (${q.height}p)` : ""),
            });
          });
          return { ok: true, background: true };
        }
        if (item.kind === "hls") {
          // Runs in the background; the popup follows the progress.
          downloadInOffscreen(item, msg.saveAs, msg.quality).catch(() => {});
          return { ok: true, background: true };
        }
        return { ok: true, id: await downloadDirect(item, msg.saveAs) };
      } catch (e) {
        return { ok: false, error: String(e.message || e) };
      }
    }
    return { ok: false, error: "unknown message" };
  })().then(reply);
  return true;
});

checkHelper();
refreshUpdate().catch((e) => console.warn("update notice failed", e));
