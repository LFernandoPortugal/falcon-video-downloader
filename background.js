// Falcon Video Downloader: service worker.
// Detects media responses per tab, reads their duration/quality, and downloads them on request.

import { UPDATE_HOST, availableUpdate, checkForUpdate, dismissUpdate } from "./update.js";
import * as library from "./library.js";
import * as cuts from "./resume.js";
import * as queue from "./queue.js";
import { fmtWhen } from "./format.js";
import { isUpdatingYtdlp, updateYtdlp, ytdlpState } from "./ytdlp.js";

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

// item key -> { text, jobId }
const progress = new Map();

// Downloads in progress, also kept in session storage because Chrome can stop this worker at any moment.
// offscreen jobId -> { item, saveAs, q, ruleIds }
const running = new Map();
// downloadId -> { item, saveAs, mode: "direct" | "blob", jobId }
const jobs = new Map();
// item key -> { tabId, live }: downloads whose progress is shown on the page
const follows = new Map();

function saveWork() {
  const work = { running: [...running], jobs: [...jobs], follows: [...follows] };
  return chrome.storage.session.set({ work }).catch((e) => console.warn("could not keep the downloads", e));
}

const VERSION = `(versión ${chrome.runtime.getManifest().version})`; // in error messages, to know which one is running
let savedFinals = "{}";
const isBusy = (text) => !!text && !/^(Listo|Error|Grabación detenida)/.test(text);

queue.setupQueue({ start: startEntry, textOf: (key) => progress.get(key)?.text, isBusy });

const restored = restoreState();

async function restoreState() {
  try {
    await cuts.loaded;
    const { media = {}, finals = {}, work = {}, queue: waiting } = await chrome.storage.session.get(["media", "finals", "work", "queue"]);
    queue.restoreQueue(waiting);
    savedFinals = JSON.stringify(finals);
    for (const [key, text] of Object.entries(finals)) if (!progress.has(key)) setProgress(key, text);
    for (const [id, job] of work.jobs || []) jobs.set(id, job);
    for (const [key, f] of work.follows || []) follows.set(key, f);
    const hasOffscreen = (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0;
    for (const [jobId, job] of work.running || []) {
      const r = hasOffscreen && (await chrome.runtime.sendMessage({ target: "offscreen", type: "status", jobId }).catch(() => null));
      if (r?.alive) {
        running.set(jobId, job);
        if (!progress.has(job.item.key)) setProgress(job.item.key, "Descargando…", jobId);
      } else {
        setProgress(job.item.key, `Error: Chrome cerró la extensión a mitad de la descarga. ${cuts.get(jobId) ? "Pulsa Continuar." : "Prueba de nuevo."} ${VERSION}`);
      }
    }
    for (const job of jobs.values()) if (job.mode === "blob" && !progress.has(job.item.key)) setProgress(job.item.key, "Guardando…", job.jobId);
    for (const job of jobs.values()) if (job.mode === "direct" && !progress.has(job.item.key)) setProgress(job.item.key, "Descargando…");
    for (const e of queue.entries()) {
      if (!e.started) setProgress(e.key, "En cola");
      else if (!progress.has(e.key)) setProgress(e.key, `Error: Chrome cerró la extensión a mitad de la descarga. Prueba de nuevo. ${VERSION}`);
    }
    queue.pumpSoon();
    for (const [key, f] of follows) followOnPage(f.tabId, key, jobEnd(key), f.live);
    saveWork();
    for (const [tabId, items] of Object.entries(media)) {
      tabs.set(Number(tabId), new Map(items.map((i) => [i.key, i])));
      for (const i of items) if (!i.probed) queueProbe(Number(tabId), i); // cut short when the worker stopped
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

// Headers that belong to one request or that the browser must write itself.
const PER_REQUEST = /^(referer|origin|range|if-.*|host|connection|content-.*|accept-encoding|user-agent|cache-control|pragma|priority|te|upgrade.*|proxy-.*|access-control-.*|purpose|sec-purpose)$/;

// Some servers answer differently when a request doesn't look like the player's, so ours repeat its headers.
// `own` (session cookies, site-specific headers) goes only to the host that received them.
function pageHeaders(sent) {
  if (!sent?.length) return {};
  const shared = {}, own = {};
  for (const { name, value } of sent) {
    const n = name.toLowerCase();
    if (!value || PER_REQUEST.test(n)) continue;
    (/^(sec-|accept)/.test(n) ? shared : own)[n] = value;
  }
  return { shared, own };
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
  item.tabId = tabId;
  let list = tabs.get(tabId);
  if (!list) tabs.set(tabId, (list = new Map()));
  const prev = list.get(item.key);
  if (prev) {
    // Keep the largest size we have seen and the freshest URL and headers.
    prev.size = Math.max(prev.size || 0, item.size || 0) || null;
    Object.assign(prev, { headers: item.headers, shared: item.shared, own: item.own, frameId: item.frameId, origin: item.origin });
    prev.url = item.url;
  } else {
    try {
      const tab = await chrome.tabs.get(tabId);
      item.title = tab.title || "";
      item.pageUrl = tab.url || item.pageUrl;
      item.incognito = tab.incognito;
    } catch {}
    list.set(item.key, item);
    queueProbe(tabId, item);
  }
  updateBadge(tabId);
  saveState();
}

// ---------- Diagnostic ----------
// The latest segment requests of each side, to compare what the page's player and the extension send
// and get. Kept only in memory, without cookies or access keys, until the user copies the report.

const segmentLog = { page: [], extension: [] };
const SECRET = /^(cookie|set-cookie|authorization|.*(token|secret|key|auth).*)$/i;

// Hides the values of queries and path tokens.
function redact(text) {
  return String(text).replace(/([\w-]+)=([^&\s"',/]+)/g, (all, name, value) => (/token|sig|key|auth|expires|policy|hash|session|user|id/i.test(name) || value.length > 24 ? `${name}=…` : all));
}

function noteSegment(d, sent) {
  if (!SEGMENT_EXT.includes(extOf(d.url.split(/[?#]/)[0]))) return;
  const side = d.tabId >= 0 ? "page" : d.initiator === `chrome-extension://${chrome.runtime.id}` ? "extension" : null;
  if (!side) return;
  const list = segmentLog[side];
  const plain = (headers) => Object.fromEntries((headers || []).map((h) => [h.name.toLowerCase(), SECRET.test(h.name) ? "(oculto)" : redact(h.value || "")]));
  list.push({ at: new Date(d.timeStamp).toISOString().slice(11, 19), url: redact(d.url), status: d.statusCode, cache: d.fromCache, type: d.type, sent: plain(sent), got: plain(d.responseHeaders) });
  // Keep the last good ones and the last failures.
  const same = list.filter((x) => x.status >= 400 === d.statusCode >= 400);
  if (same.length > 6) list.splice(list.indexOf(same[0]), 1);
}

async function diagnostic(tabId, key) {
  const item = queue.byKey(key)?.item || tabs.get(tabId)?.get(key);
  const jobId = progress.get(key)?.jobId;
  const r = jobId && (await offscreen({ type: "diagnostic", jobId }).catch(() => null));
  const report = {
    version: chrome.runtime.getManifest().version,
    browser: navigator.userAgent,
    message: progress.get(key)?.text,
    item: item && { url: item.url, kind: item.kind, mime: item.mime, live: item.live, isMaster: item.isMaster, qualities: item.qualities, frameId: item.frameId, cookies: !!item.own?.cookie, own: Object.keys(item.own || {}) },
    job: r?.job ?? null,
    page: segmentLog.page,
    extension: segmentLog.extension,
  };
  return JSON.stringify(report, (_, v) => (typeof v === "string" ? redact(v) : v), 1);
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
    noteSegment(d, sent?.headers);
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
      ...pageHeaders(sent?.headers),
      pageUrl: d.initiator || "",
      frameId: d.frameId,
      origin: d.initiator,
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
    .then(async () => {
      // The first thing it does: delete the files of downloads that won't continue.
      await cuts.loaded;
      const keep = [...cuts.all().map((c) => c.id), ...running.keys(), ...[...jobs.values()].map((j) => j.jobId)].filter(Boolean);
      await chrome.runtime.sendMessage({ target: "offscreen", type: "sweep", keep });
    })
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
  await rulesCleaned;
  const ops = (headers) => Object.entries(headers || {}).map(([header, value]) => ({ header, operation: "set", value }));
  const shared = ops({ ...item.headers, ...item.shared });
  const own = [...shared, ...ops(item.own)];
  // Headers the browser adds to the extension's requests but the page never sent.
  if (item.shared) {
    const drop = (list, header) => list.some((h) => h.header === header) || list.push({ header, operation: "remove" });
    for (const list of [shared, own]) for (const h of ["origin", "sec-fetch-storage-access"]) drop(list, h);
    if (!item.browserCookies) drop(own, "cookie");
  }
  if (!own.length) return [];
  const action = (requestHeaders) => ({ action: { type: "modifyHeaders", requestHeaders } });
  const cond = { tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ["xmlhttprequest", "media", "other"] };
  const rules = [{ ...action(own), id: newRuleId(), priority: 2, condition: { ...cond, requestDomains: [new URL(item.url).hostname] } }];
  if (general && shared.length) rules.push({ ...action(shared), id: newRuleId(), priority: 1, condition: { ...cond, excludedRequestDomains: [UPDATE_HOST] } });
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

// Start clean: rules left by a previous run would send stale headers. Downloads still running keep theirs.
const rulesCleaned = restored.then(async () => {
  const used = new Set([...running.values()].flatMap((j) => j.ruleIds));
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  await removeHeaderRules(rules.map((x) => x.id).filter((id) => !used.has(id)));
});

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
        const res = await offscreen({ type: "probe", url: item.url, kind: item.kind, cookies: !!item.own?.cookie });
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

const pickQuality = (item, index) => item.qualities?.find((x) => x.index === index) || item.qualities?.[0] || null;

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
function asciiPath(path) {
  const parts = path.split("/").map((p) => p.normalize("NFD").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim());
  const name = parts.pop();
  return [...parts.filter(Boolean), /^[^.]/.test(name) ? name : `video.${path.split(".").pop()}`].join("/");
}

// Saves into the chosen folder and, when it finishes, into the history.
async function startDownload(opts, item, height) {
  const folder = await library.targetFolder(item.pageUrl);
  const filename = folder ? `${folder}/${opts.filename}` : opts.filename;
  let id;
  try {
    id = await chrome.downloads.download({ ...opts, filename });
  } catch (e) {
    if (!/filename/i.test(String(e.message))) throw e;
    id = await chrome.downloads.download({ ...opts, filename: asciiPath(filename) });
  }
  library.trackDownload(id, historyEntry(item, height));
  return id;
}

function historyEntry(item, height) {
  return {
    key: item.key,
    title: (item.kind === "direct" && item.serverName) || item.title || item.fileName,
    pageUrl: item.pageUrl,
    media: item.media,
    quality: height ? `${height}p` : "",
    duration: item.live ? null : item.duration || null,
    live: !!item.live,
    incognito: !!item.incognito,
  };
}

function setProgress(key, text, jobId) {
  if (text) progress.set(key, { text, jobId: jobId ?? progress.get(key)?.jobId ?? null });
  else progress.delete(key);
  if (!text) queue.remove(queue.byKey(key)); // cancelled
  else if (!isBusy(text)) queue.pumpSoon();
  // The final messages outlive this worker.
  const finals = Object.fromEntries([...progress].filter(([, p]) => !isBusy(p.text)).map(([k, p]) => [k, p.text]));
  const next = JSON.stringify(finals);
  if (next === savedFinals) return;
  savedFinals = next;
  chrome.storage.session.set({ finals }).catch(() => {});
}

// Says which parts the server never delivered, or came in another quality, if any.
function doneText({ missing, lowered }) {
  const clock = (s) => [s / 3600, (s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":").replace(/^00:/, "");
  const parts = (list) => list.map((m) => `${clock(m.start)}–${clock(Math.ceil(m.end))}${m.height ? ` (${m.height}p)` : ""}`).join(", ");
  const other = lowered?.length ? `en otra calidad ${parts(lowered)}` : "";
  if (missing?.length) return `Listo, pero falta ${parts(missing)}: el servidor no entregó esa parte.${other && ` Va ${other}.`}`;
  return other ? `Listo ✓ Completo, con un tramo ${other}: el servidor lo tiene dañado en la elegida.` : "Listo ✓";
}

// A sound when a download ends, because the user is often in another tab waiting to start the next one.
// Cancelled downloads leave no final message, so they are silent.
async function announce(text) {
  if (!/^(Listo|Error)/.test(text || "") || !(await library.getSettings()).sound) return;
  await offscreen({ type: "sound", name: text.startsWith("Error") ? "error" : "done" }).catch((e) => console.warn("sound failed", e));
}

function saveError(code) {
  if (code === "USER_CANCELED") return null;
  if (code === "FILE_NO_SPACE") return "Error: no hay espacio suficiente en el disco.";
  return `Error: Chrome no pudo guardar el archivo (${code || "motivo desconocido"}).`;
}

// 1) Direct files: let Chrome download the URL itself (fast, resumable, in Chrome's download bar).
async function downloadDirect(item, saveAs) {
  const id = await startDownload({ url: item.url, filename: buildFilename(item), saveAs: !!saveAs, conflictAction: "uniquify" }, item, item.height);
  if (!progress.has(item.key)) return chrome.downloads.cancel(id).catch(() => {}); // cancelled meanwhile
  jobs.set(id, { item, saveAs, mode: "direct" });
  setProgress(item.key, "Descargando…");
  await saveWork();
  await checkSaved(id);
}

// Chrome downloads these files itself, so their progress is read from it.
async function refreshDirect() {
  for (const [id, job] of jobs) {
    if (job.mode !== "direct") continue;
    const [d] = await chrome.downloads.search({ id });
    if (!jobs.has(id) || d?.state !== "in_progress") continue; // its end comes in onChanged
    const mb = (d.bytesReceived / 1048576).toFixed(1);
    const how = d.totalBytes > 0 ? `${Math.floor((100 * d.bytesReceived) / d.totalBytes)}%` : `${mb} MB`;
    setProgress(job.item.key, d.paused ? `En pausa en las descargas de Chrome (${how})` : `Descargando ${how}`);
  }
}

// ---------- The queue ----------

// Adds a detected video to the queue. The entry's `started` says whether it had to wait.
function enqueueItem(item, saveAs, quality, followTab) {
  const q = pickQuality(item, quality);
  const { title, pageUrl, quality: detail } = historyEntry(item, item.kind === "direct" ? item.height : q?.height);
  setProgress(item.key, "En cola");
  return queue.enqueue({ key: item.key, title, pageUrl, detail, live: !!item.live, now: !!item.live || (item.kind === "direct" && !!saveAs), followTab, item, saveAs, quality });
}

function enqueuePage(key, req, history, followTab) {
  setProgress(key, "En cola");
  return queue.enqueue({ key, title: history.title, pageUrl: history.pageUrl, detail: history.quality, live: !!req.live, now: !!req.live, followTab, req, history });
}

function startEntry(entry) {
  const { key, saveAs, quality } = entry;
  setProgress(key, "Preparando…");
  let work;
  if (entry.req) work = helperDownload(key, entry.req, entry.history);
  else {
    // While it waited, the page may have renewed the address or the cookies.
    entry.item = tabs.get(entry.item.tabId)?.get(key) || entry.item;
    if (entry.item.kind === "direct") work = downloadDirect(entry.item, saveAs);
    else work = downloadStream(entry.item, saveAs, quality);
  }
  work.catch((e) => {
    const cancelled = /cancel/i.test(String(e.message)); // closed the "save as" window
    setProgress(key, cancelled ? null : `Error: ${e.message || e}`);
    announce(progress.get(key)?.text);
  });
  const { followTab } = entry;
  if (followTab != null && ![...follows.values()].some((f) => f.tabId === followTab)) followOnPage(followTab, key, work, entry.live, true);
}

function listDownloads() {
  const shown = new Set(); // cuts that already have a row
  const rows = queue.entries().map((e) => {
    const state = queue.stateOf(e);
    const cut = e.item && state !== "active" && cutOf(e.item, pickQuality(e.item, e.quality));
    if (cut) shown.add(cut.id);
    return {
      id: e.id, key: e.key, title: e.title, site: library.siteOf(e.pageUrl), detail: e.live ? "Grabación" : e.detail, live: e.live,
      state, text: progress.get(e.key)?.text || "", file: e.downloadId != null || savedFiles.has(e.key), cut: (state === "ended" && cut?.id) || null,
    };
  });
  // Those from before Chrome was closed are not in the queue.
  for (const c of cuts.all()) {
    if (shown.has(c.id) || isActive(c.id)) continue;
    const { title, pageUrl, quality } = historyEntry(c.item, c.q?.height);
    const text = c.joined ? "Completo, solo falta guardarlo" : c.percent ? `Se cortó en ${c.percent}%` : "Se cortó al empezar";
    rows.push({ id: c.id, key: c.item.key, title, site: library.siteOf(pageUrl), detail: quality, live: false, state: "ended", text, file: false, cut: c.id });
  }
  return rows;
}

// Forgets a finished download. The file stays.
function forgetEntry(entry) {
  if (!entry || queue.stateOf(entry) !== "ended") return;
  dropParts(entry);
  setProgress(entry.key, null);
}

// Parts kept from a download that was cut, when the user gives it up.
function dropParts({ item, quality }) {
  const cut = item && cutOf(item, pickQuality(item, quality));
  if (cut) discardCut(cut.id);
}

async function cancelDownload(key) {
  const entry = queue.byKey(key);
  if (entry && !entry.started) return setProgress(key, null); // what it had from before a cut stays
  const helperJob = cancelHelper(key);
  if (helperJob) {
    setProgress(key, helperJob.live ? "Grabación detenida ✓" : null);
    if (helperJob.live) {
      savedFiles.set(key, true); // the recording stays in its folder
      library.addEntry(helperJob.entry);
    }
    return;
  }
  const saving = [...jobs].find(([, job]) => job.item.key === key);
  if (saving) return chrome.downloads.cancel(saving[0]).catch(() => {}); // onChanged does the rest
  const jobId = progress.get(key)?.jobId;
  if (jobId && [...running].some(([id, job]) => id === jobId && job.item.live)) setProgress(key, "Deteniendo y guardando…", jobId); // the recording so far is saved
  else setProgress(key, null);
  if (jobId) await offscreen({ type: "cancel", jobId }).catch(() => {});
}

// 2) Through the offscreen document: direct files the server refused, and HLS streams.
// Resolves when the file starts being saved. If this worker stops before that, finishJob goes on without the waiter.
const waiters = new Map(); // jobId -> { resolve, reject }

async function downloadInOffscreen(item, saveAs, quality) {
  const q = pickQuality(item, quality);
  const cut = cutOf(item, q); // goes on from what it has
  const jobId = cut?.id ?? `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const byParts = !item.live && item.kind !== "direct";
  setProgress(item.key, "Preparando…", jobId);
  const ruleIds = await addHeaderRules(item, true);
  running.set(jobId, { item, saveAs, q, ruleIds });
  await saveWork();
  if (byParts) await cuts.start(jobId, { item, q, saveAs });
  const more = { keep: !!cuts.get(jobId), resumed: !!cut };
  const cookies = !!item.own?.cookie || !!item.browserCookies;
  const cancelled = progress.get(item.key)?.jobId !== jobId;
  const end = new Promise((resolve, reject) => waiters.set(jobId, { resolve, reject }));
  try {
    if (cancelled) throw new Error("Cancelado");
    let r;
    if (cut?.joined) {
      // It was complete, only saving it failed.
      const file = await offscreen({ type: "joined", jobId });
      if (file?.ok) {
        finishJob(jobId, { ...cut.joined, ...file });
        return end;
      }
      await cuts.update(jobId, { joined: null, percent: 0 });
    }
    if (item.live) r = await offscreen({ type: "live", jobId, url: item.url, height: q?.height || 0 });
    else if (item.kind === "dash") r = await offscreen({ type: "dash", jobId, url: item.url, height: q?.height || 0, ...more });
    else if (item.kind === "hls") r = await offscreen({ type: "hls", jobId, url: item.url, quality: q?.index ?? null, cookies, ...more });
    else r = await offscreen({ type: "fetch", jobId, url: item.url, mime: item.mime.split(";")[0] });
    if (!r?.ok) throw new Error(r?.error || "no se pudo empezar");
  } catch (e) {
    finishJob(jobId, { ok: false, error: String(e.message || e) });
  }
  return end;
}

// ---------- Downloads that were cut ----------

const isActive = (jobId) => running.has(jobId) || [...jobs.values()].some((j) => j.jobId === jobId);

// The latest one of this video that is not being downloaded; with `q`, only in that quality.
function cutOf(item, q) {
  const same = cuts.all().filter((c) => !isActive(c.id) && cuts.isSame(c, item) && (!q || !c.q || cuts.qualityIn({ qualities: [q] }, c.q)));
  return same.sort((a, b) => b.time - a.time)[0] || null;
}

async function discardCut(id) {
  const cut = cuts.get(id);
  if (!cut || isActive(id)) return;
  if (progress.get(cut.item.key)?.text.startsWith("Error")) setProgress(cut.item.key, null);
  await cuts.remove(id);
  await offscreen({ type: "cleanup", jobId: id }).catch(() => {});
}

// Goes on with a cut download. If its video is in some open tab, uses that address, which is newer.
function resumeCut(id) {
  const cut = cuts.get(id);
  if (!cut || isActive(id)) return false;
  const seen = [...tabs.values()].flatMap((list) => [...list.values()]).filter((i) => cuts.isSame(cut, i) && (!cut.q || cuts.qualityIn(i, cut.q)));
  const item = seen.sort((a, b) => b.time - a.time)[0] || cut.item;
  if (isBusy(progress.get(item.key)?.text)) return false; // the same video in another quality
  if (item.key !== cut.item.key && progress.get(cut.item.key)?.text.startsWith("Error")) setProgress(cut.item.key, null);
  enqueueItem(item, cut.saveAs, cuts.qualityIn(item, cut.q)?.index ?? null);
  return true;
}

async function finishJob(jobId, res) {
  const job = running.get(jobId);
  if (!job || job.finishing) return; // the same result can arrive twice
  job.finishing = true;
  const waiter = waiters.get(jobId);
  waiters.delete(jobId);
  let id = null, error = null;
  try {
    await removeHeaderRules(job.ruleIds);
    id = await saveJob(jobId, job, res);
  } catch (e) {
    error = e;
  }
  running.delete(jobId);
  await saveWork();
  if (waiter) return error ? waiter.reject(error) : waiter.resolve(id);
  if (error) helperFallback(job.item, job.q);
}

async function saveJob(jobId, { item, saveAs, q }, res) {
  if (!res?.ok) {
    if (res?.error === "Cancelado") {
      await letGo(jobId, null);
      if (progress.get(item.key)?.jobId === jobId) setProgress(item.key, null); // not a newer download of the same video
      return null;
    }
    await cuts.update(jobId, { error: res?.error || "no se pudo descargar" });
    setProgress(item.key, `Error: ${res?.error || "no se pudo descargar"} ${VERSION}`);
    throw new Error(res?.error || "No se pudo descargar.");
  }
  setProgress(item.key, "Guardando…", jobId);
  const { height, missing, lowered } = res;
  await cuts.update(jobId, { percent: 100, joined: { height, missing, lowered } });
  offscreen({ type: "dropParts", jobId }).catch(() => {}); // the joined file has everything
  let filename = buildFilename(item, item.kind !== "direct" ? (res.height ? { height: res.height } : q) : null);
  if (res.ext) filename = filename.replace(/\.[^.]+$/, `.${res.ext}`);
  let id;
  try {
    id = await startDownload({ url: res.blobUrl, filename, saveAs: !!saveAs, conflictAction: "uniquify" }, item, res.height || q?.height || item.height);
  } catch (e) {
    const cancelled = /cancel/i.test(String(e.message)); // closed the "save as" window
    await letGo(jobId, cancelled ? null : String(e.message || e));
    setProgress(item.key, cancelled ? null : `Error: no se pudo guardar el archivo (${e.message || e}).`);
    if (cancelled) return null;
    throw e;
  }
  jobs.set(id, { item, saveAs, mode: "blob", jobId, missing: res.missing, lowered: res.lowered });
  await saveWork();
  await checkSaved(id);
  return id;
}

// The file was saved, or could not be: with an `error` it is kept, to try to save it again.
async function letGo(jobId, error) {
  if (error) await cuts.update(jobId, { error });
  else await cuts.remove(jobId);
  offscreen({ type: "cleanup", jobId, keepFile: !!cuts.get(jobId) }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type !== "jobDone") return;
  restored.then(() => finishJob(msg.jobId, msg.result)).finally(() => reply({ taken: true }));
  return true;
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "progress" && !msg.beat) restored.then(() => showJobProgress(msg)); // returns nothing: a promise would count as an answer
});

function showJobProgress(msg) {
  const job = running.get(msg.jobId);
  if (!job || job.finishing) return;
  const key = job.item.key;
  const mb = (n) => (n / 1048576).toFixed(1);
  let text;
  const before = cuts.get(msg.jobId)?.percent || 0;
  if (msg.percent > before) cuts.update(msg.jobId, { percent: msg.percent });
  if (msg.recorded != null) {
    const t = msg.recorded, mm = Math.floor(t / 60), ss = String(t % 60).padStart(2, "0");
    text = `Grabando… ${mm}:${ss} · ${mb(msg.bytes || 0)} MB`;
  } else if (msg.stage === "merging") text = "Uniendo audio y video…";
  else if (msg.stage === "retrying") text = `El servidor falló, reintentando…${msg.percent ? ` (va en ${msg.percent}%)` : ""}`;
  else if (msg.percent < before) text = `Retomando lo ya descargado… ${msg.percent}%`;
  else if (msg.percent != null) text = `Descargando ${msg.percent}%`;
  else if (msg.total) text = `Descargando ${Math.floor((100 * msg.done) / msg.total)}%`;
  else text = `Descargando ${mb(msg.done)} MB`;
  setProgress(key, text, msg.jobId);
}

// The frame that played the video or, if its tab was closed or moved to another page, any open one of the same site.
async function siteFrame({ tabId, frameId = 0, origin, incognito }) {
  const own = tabId == null ? null : { tabId, frameId }; // unknown when it goes on after closing Chrome
  if (!origin || origin === "null") return own;
  const fits = (f) => URL.canParse(f?.url || "") && new URL(f.url).origin === origin;
  if (own && fits(await chrome.webNavigation.getFrame(own).catch(() => null))) return own;
  for (const tab of await chrome.tabs.query({})) {
    if (tab.incognito !== !!incognito) continue;
    const frame = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null))?.find(fits);
    if (frame) return { tabId: tab.id, frameId: frame.frameId };
  }
  return own;
}

// A segment the server refuses to the extension is asked for by the page that plays it.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type !== "pageFetch" || sender.tab) return; // only our own offscreen document
  (async () => {
    await restored;
    const item = running.get(msg.jobId)?.item;
    const frame = item && (await siteFrame(item));
    if (!frame) return null;
    const { tabId, frameId } = frame;
    return chrome.tabs.sendMessage(tabId, { type: "fetchFile", url: msg.url, range: msg.range }, { frameId });
  })().then(reply, () => reply(null));
  return true;
});

// Errors where retrying with the page's headers can help.
const RETRY_ERRORS = /^(SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|SERVER_BAD_CONTENT|SERVER_FAILED|SERVER_CERT_PROBLEM|NETWORK_FAILED|FILE_FAILED)$/;

chrome.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  await restored;
  if (state === "complete") library.finishDownload(delta.id);
  downloadEnded(delta.id, state, delta.error?.current || "");
});

// A small file can end before it is in `jobs`, and then onChanged misses it.
async function checkSaved(id) {
  const [d] = await chrome.downloads.search({ id });
  if (d && d.state !== "in_progress") downloadEnded(id, d.state, d.error || "");
}

function downloadEnded(id, state, error) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  saveWork();
  const { key } = job.item;
  const text = state === "complete" ? doneText(job) : saveError(error);
  if (job.mode === "blob") letGo(job.jobId, text?.startsWith("Error") ? text.replace(/^Error: /, "") : null);
  else if (state === "interrupted" && RETRY_ERRORS.test(error)) {
    chrome.downloads.erase({ id }).catch(() => {});
    downloadInOffscreen(job.item, job.saveAs).catch(() => helperFallback(job.item));
    return;
  }
  if (state === "complete") queue.update(key, { downloadId: id });
  setProgress(key, text);
  announce(text);
}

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

// HLS, DASH and live. In the browser first; if DASH or live fails there and the helper is installed, let yt-dlp try.
async function downloadStream(item, saveAs, quality) {
  try {
    await downloadInOffscreen(item, saveAs, quality);
  } catch {
    await helperFallback(item, item.qualities?.find((x) => x.index === quality) || item.qualities?.[0]);
  }
}

// The browser could not download it: the last try, or the end.
async function helperFallback(item, q) {
  if ((item.kind === "dash" || item.live) && !/ya venció/.test(progress.get(item.key)?.text) && (await checkHelper()).ok) {
    await helperDownload(item.key, {
      url: item.url,
      headers: helperHeaders(item),
      height: q?.height || 0,
      live: !!item.live,
      filename: safeName(item.title || "video") + (q?.height ? ` (${q.height}p)` : ""),
    }, historyEntry(item, q?.height));
    const cut = progress.get(item.key)?.text?.startsWith("Listo") && cutOf(item, q);
    if (cut) {
      await cuts.remove(cut.id);
      offscreen({ type: "cleanup", jobId: cut.id }).catch(() => {});
    }
  } else announce(progress.get(item.key)?.text);
}

// Daily yt-dlp update. Skipped while the helper is downloading.
async function refreshYtdlp() {
  if (!helperStatus?.ok || helperPorts.size) return;
  if ((await updateYtdlp(HELPER, "daily"))?.updated) await checkHelper();
}

// After a yt-dlp error: true when there was a newer version and it is now installed.
async function updatedAfterError() {
  if (helperPorts.size) return false;
  const res = await updateYtdlp(HELPER, "error");
  if (res?.updated) await checkHelper();
  return !!res?.updated;
}

async function readPage(url, headers) {
  try {
    return await helperCall({ type: "info", url, headers });
  } catch (e) {
    if (!(await updatedAfterError())) throw e;
    return helperCall({ type: "info", url, headers });
  }
}

// tabId -> { url, state: "loading" | "ready" | "error", info, error }
const pageInfo = new Map();
// progress key -> { port, live, entry, end }: to cancel, with the entry for the history
const helperPorts = new Map();
// progress key -> saved file path
const savedFiles = new Map();

const AUTO_ANALYZE = [/(^|\.)youtube\.com$/, /^youtu\.be$/];

async function analyzePage(tabId, url, incognito) {
  const cur = pageInfo.get(tabId);
  if (cur && cur.url === url && cur.state !== "error") return cur;
  const entry = { url, incognito, state: "loading" };
  pageInfo.set(tabId, entry);
  try {
    entry.info = await readPage(url);
    entry.state = "ready";
  } catch (e) {
    entry.state = "error";
    entry.error = String(e.message || e);
  }
  return entry;
}

// Sites change and break yt-dlp: after an error, update it and try once more.
// `entry` describes the video for the history.
async function helperDownload(key, req, entry) {
  setProgress(key, "Preparando…");
  entry.folder = req.folder = await library.targetFolder(entry.pageUrl);
  if ((await runHelperDownload(key, req, entry)).failed) await retryHelperDownload(key, req, entry);
  announce(progress.get(key)?.text);
}

async function retryHelperDownload(key, req, entry) {
  const error = progress.get(key)?.text;
  setProgress(key, "Buscando una versión nueva de yt-dlp…");
  const updated = await updatedAfterError();
  if (!progress.has(key)) return; // cancelled meanwhile
  if (updated) await runHelperDownload(key, req, entry);
  else setProgress(key, error);
}

function pageRequest(url, info, { mode, height = 0, headers } = {}) {
  const tag = mode !== "audio" && height ? ` (${height}p)` : "";
  return { url, headers, height, mode, live: info.isLive, filename: safeName(info.title || "video") + tag };
}

function pageEntry(url, info, { mode, height = 0, incognito } = {}) {
  return {
    key: `page:${library.pageId(url)}`,
    title: info.title || "Video",
    pageUrl: url,
    media: mode === "audio" ? "audio" : "video",
    quality: mode === "audio" ? "MP3" : height ? `${height}p` : "",
    duration: info.isLive ? null : info.duration || null,
    live: !!info.isLive,
    incognito: !!incognito,
  };
}

// Resolves when it ends: { failed: true } only if yt-dlp gave an error.
function runHelperDownload(key, req, entry) {
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(HELPER);
    let failed = false;
    helperPorts.set(key, { port, live: !!req.live, entry, end: () => resolve({ failed: false }) });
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
        library.addEntry({ ...entry, file: m.file, size: m.size || null });
      } else if (m.type === "error") {
        finished = failed = true;
        setProgress(key, `Error: ${m.error}`);
      }
    });
    port.onDisconnect.addListener(() => {
      if (helperPorts.get(key)?.port === port) helperPorts.delete(key);
      if (!finished && progress.get(key)?.text && !/^(Listo|Error|Grabación detenida)/.test(progress.get(key).text)) {
        const err = chrome.runtime.lastError?.message;
        setProgress(key, err ? `Error: ${err}` : null);
      }
      resolve({ failed });
    });
    port.postMessage({ type: "download", ...req });
  });
}

function cancelHelper(key) {
  const job = helperPorts.get(key);
  if (!job) return null;
  job.port.disconnect(); // the helper stops yt-dlp when the port closes
  helperPorts.delete(key);
  job.end(); // closing the port here doesn't fire its onDisconnect
  return job;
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

// ---------- History ----------

library.settlePending().catch((e) => console.warn("pending downloads check failed", e));

// The previous download of a listed video, for the "already downloaded" note.
async function repeatOf(history, video) {
  const h = library.findRepeat(history, video);
  if (!h) return null;
  const record = await library.chromeRecord(h);
  return { id: h.id, time: h.time, quality: h.quality, missing: record?.exists === false };
}

// Shows the file in its folder. Chrome can do it for its own downloads; the helper, for any file.
async function openEntry(entry) {
  const record = await library.chromeRecord(entry);
  if (record && record.exists !== false) {
    chrome.downloads.show(record.id);
    return { ok: true };
  }
  if (!record && (await checkHelper()).ok) {
    const r = await helperCall({ type: "open", file: entry.file || null, folder: entry.folder || "" });
    return { ok: true, missing: !!entry.file && r?.found === false };
  }
  chrome.downloads.showDefaultFolder();
  return { ok: true, missing: true };
}

// ---------- Right click: "Descargar con Falcon" ----------

// One entry only: Chrome groups several into a submenu. "page" and "link" are needed because
// many players cover the video with their own layers.
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "download",
    title: "Descargar con Falcon",
    contexts: ["video", "audio", "link", "page", "frame"],
    documentUrlPatterns: ["http://*/*", "https://*/*"],
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(test, ms) {
  for (const end = Date.now() + ms; !test() && Date.now() < end; ) await sleep(200);
}

// The notice lives in the page's top frame. Pages opened before the extension was installed have none.
// The progress of a running download must not cover at once a notice about another video.
const noticeHold = new Map(); // tabId -> time until which it stays

function notice(tabId, text, state = "busy", cancel = null) {
  if (state !== "busy") noticeHold.set(tabId, Date.now() + (state === "err" ? 10000 : 4000));
  return chrome.tabs.sendMessage(tabId, { type: "notice", text, state, cancel }, { frameId: 0 }).catch(() => {});
}

// Shows a download's progress on the page until `work` ends and the file is saved.
// Resolves when a download that was running before this worker started has ended.
async function jobEnd(key) {
  while (isBusy(progress.get(key)?.text)) await sleep(500);
}

async function followOnPage(tabId, key, work, live, keep) {
  if (keep) {
    follows.set(key, { tabId, live });
    saveWork();
  }
  let ended = false;
  work.catch(() => {}).finally(() => (ended = true));
  let last;
  for (;;) {
    const finished = ended; // read first: the text must be at least as new
    await refreshDirect();
    const text = progress.get(key)?.text || null;
    if (finished && !isBusy(text)) {
      if (follows.delete(key)) saveWork();
      const failed = text?.startsWith("Error");
      return notice(tabId, text || "Descarga cancelada.", failed ? "err" : "ok");
    }
    if (isBusy(text) && text !== last && !(noticeHold.get(tabId) > Date.now())) {
      const stopping = text.startsWith("Deteniendo") || text.startsWith("Guardando");
      await notice(tabId, text, "busy", stopping ? null : { key, label: live ? "Detener y guardar" : "Cancelar" });
      last = text;
    }
    await sleep(500);
  }
}

function youTubeVideo(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.length > 1;
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(u.hostname)) return false;
    return (u.pathname === "/watch" && u.searchParams.has("v")) || /^\/(shorts|live|embed)\/[\w-]+/.test(u.pathname);
  } catch {
    return false;
  }
}

const isYouTube = (url) => URL.canParse(url) && AUTO_ANALYZE.some((re) => re.test(new URL(url).hostname));

// Of the detected media, the one a <video> is playing. Players that feed the video by pieces (blob:)
// don't reveal its address, so compare duration and shape. Returns null when it is not clear.
function matchElement(items, el, frameId) {
  let list = items.filter((i) => el.audio || i.media === "video");
  const sameFrame = list.filter((i) => i.frameId === frameId);
  if (sameFrame.length) list = sameFrame;
  if (el.live) list = list.filter((i) => i.live);
  else if (el.duration) {
    const diff = (i) => Math.abs(i.duration - el.duration);
    const known = list.filter((i) => i.duration && diff(i) <= Math.max(1.5, el.duration * 0.005)).sort((a, b) => diff(a) - diff(b));
    if (known.length) list = known.filter((i) => diff(i) - diff(known[0]) <= 0.3);
    else list = list.length === 1 && !list[0].duration ? list : []; // live players may report the length so far
  }
  if (list.length > 1 && el.aspect) {
    const same = list.filter((i) => i.height && Math.abs(i.width / i.height / el.aspect - 1) < 0.03);
    if (same.length) list = same;
  }
  // The same video can be offered in several formats.
  for (const kind of ["hls", "dash", "direct"]) {
    const some = list.filter((i) => i.kind === kind);
    if (some.length) return some.length === 1 ? some[0] : null;
  }
  return null;
}

// A media address that was not detected in the tab (a link to a file, or a file loaded from the cache).
async function itemFromUrl(tab, url, info, sure) {
  const u = new URL(url);
  let mime = "";
  try {
    const res = await fetch(url, { method: "HEAD", credentials: "include", signal: AbortSignal.timeout(8000) });
    if (res.ok) mime = res.headers.get("content-type") || "";
  } catch {}
  // Some wikis and file hosts have pages whose address ends in .mp4.
  const type = classify(/^text\/html/i.test(mime) ? new URL(u.origin) : u, mime);
  if (/^text\/html/i.test(mime) || (!type && !sure)) return null;
  const { kind, ext, media } = type || { kind: "direct", ext: "mp4", media: "video" };
  const from = info.frameUrl || tab.url;
  let fileName = u.pathname.split("/").pop() || "";
  try {
    fileName = decodeURIComponent(fileName);
  } catch {}
  const item = {
    key: mediaKey(url, kind, null), url, kind, media, ext, mime, size: null, serverName: null, fileName,
    headers: { referer: new URL(from).origin + "/" }, pageUrl: tab.url, origin: new URL(from).origin, tabId: tab.id, frameId: info.frameId, time: Date.now(),
    incognito: tab.incognito,
  };
  if (kind === "direct") {
    // A link points to another file: name it after the file, not after this page.
    item.title = sure ? tab.title : "";
    return item;
  }
  await addMedia(tab.id, item);
  return tabs.get(tab.id)?.get(item.key) || item;
}

// A right click starts at once, so a repeated video asks first. tabId -> what to do if the user says yes
const repeatRequests = new Map();

async function askIfRepeated(tabId, video, run) {
  const repeat = await repeatOf(await library.getHistory(), video);
  if (!repeat || repeat.missing) return false;
  repeatRequests.set(tabId, run);
  await notice(tabId, `Ya descargaste este video (${fmtWhen(repeat.time)}).`, "err", { type: "downloadAgain", label: "Descargar otra vez" });
  return true;
}

async function downloadItem(tabId, item, again = false) {
  if (item.drm) return notice(tabId, "Este video está protegido con DRM y no se puede descargar.", "err");
  if (isBusy(progress.get(item.key)?.text)) return notice(tabId, "Este video ya se está descargando.", "ok");
  const cut = cutOf(item);
  if (!again && !cut && (await askIfRepeated(tabId, item, () => downloadItem(tabId, item, true)))) return;
  // Best quality, which is the first one, or the one that was cut.
  const quality = cuts.qualityIn(item, cut?.q)?.index ?? item.qualities?.[0]?.index ?? null;
  return noticeQueued(tabId, await enqueueItem(item, false, quality, tabId));
}

// One that starts at once shows its progress on the page instead.
function noticeQueued(tabId, entry) {
  if (!entry.started) return notice(tabId, "En cola. Empezará cuando termine la descarga anterior.", "ok", { key: entry.key, label: "Cancelar" });
}

// Reads a page with yt-dlp and downloads its video in the best quality. False if there is none.
async function downloadPage(tab, url, headers, again = false) {
  const key = `page:${url}`;
  if (isBusy(progress.get(key)?.text)) {
    await notice(tab.id, "Este video ya se está descargando.", "ok");
    return true;
  }
  const video = { key: `page:${library.pageId(url)}` };
  if (!again && (await askIfRepeated(tab.id, video, () => downloadPage(tab, url, headers, true)))) return true;
  await notice(tab.id, "Buscando el video…");
  let info;
  if (url === tab.url) {
    const page = await analyzePage(tab.id, url, tab.incognito); // shared with the popup
    await waitUntil(() => page.state !== "loading", 90000);
    info = page.info;
  } else info = await readPage(url, headers).catch(() => null);
  // Without formats it is a list of videos (a channel, a home page): don't download them all.
  if (!info || !(info.heights?.length || info.hasAudio || info.isLive)) return false;
  await noticeQueued(tab.id, await enqueuePage(key, pageRequest(url, info, { headers }), pageEntry(url, info, { incognito: tab.incognito }), tab.id));
  return true;
}

async function chooseInPopup(tabId, text) {
  await notice(tabId, text, "err");
  await chrome.action.openPopup().catch(() => {}); // not possible if the window lost the focus
}

async function onDownloadMenu(info, tab) {
  await restored;
  const inFrame = info.frameId > 0 && /^https?:/.test(info.frameUrl || "");
  const docUrl = inFrame ? info.frameUrl : tab.url;
  const link = /^https?:/.test(info.linkUrl || "") ? info.linkUrl : null;
  let el = await chrome.tabs.sendMessage(tab.id, { type: "clickedVideo" }, { frameId: info.frameId || 0 }).catch(() => null);
  if (info.srcUrl && info.mediaType !== "image" && !el?.atPoint) el = { atPoint: true, audio: info.mediaType === "audio", src: info.srcUrl };

  // 1) YouTube: only yt-dlp can read it.
  const youTube = [link, !link && docUrl, !link && tab.url].find((u) => u && youTubeVideo(u));
  if (youTube || (isYouTube(docUrl) && !link)) {
    if (!youTube) return notice(tab.id, "Haz clic derecho sobre la miniatura o el título de un video.", "err");
    if (!(await checkHelper()).ok) return notice(tab.id, "Para YouTube hace falta el ayudante. Abre Falcon para ver cómo instalarlo.", "err");
    if (await downloadPage(tab, youTube)) return;
    return notice(tab.id, "yt-dlp no pudo leer este video de YouTube.", "err");
  }

  // 2) A link away from any video: what the link points to.
  if (link && !el?.atPoint) {
    const item = await itemFromUrl(tab, link, info, false);
    if (item) {
      await waitUntil(() => item.probed || item.kind === "direct", 16000);
      return downloadItem(tab.id, item);
    }
    if ((await checkHelper()).ok && (await downloadPage(tab, link))) return;
    return notice(tab.id, "No encontré un video en ese enlace.", "err");
  }

  // 3) The video under the pointer, or the main one of the page.
  let items = visibleItems(tab.id);
  if (el && /^https?:/.test(el.src)) {
    const src = el.src.split("#")[0];
    let item = items.find((i) => i.url === src);
    if (!item && !classify(new URL(src), "")) item = matchElement(items, el, info.frameId); // the address redirects
    item ??= await itemFromUrl(tab, src, info, true);
    if (item) {
      await waitUntil(() => item.probed || item.kind === "direct", 16000);
      return downloadItem(tab.id, item);
    }
  }
  if (items.some((i) => !i.probed)) {
    await notice(tab.id, "Buscando el video…");
    await waitUntil(() => visibleItems(tab.id).every((i) => i.probed), 16000);
    items = visibleItems(tab.id);
  }
  const match = el ? matchElement(items, el, info.frameId) : items.length === 1 ? items[0] : null;
  if (match) return downloadItem(tab.id, match);

  // 4) Not clear: let the user choose, or try yt-dlp with the page.
  if (items.length > 1) return chooseInPopup(tab.id, "Hay varios videos. Elige cuál descargar en la ventana de Falcon.");
  if ((await checkHelper()).ok && (await downloadPage(tab, docUrl, inFrame ? { referer: tab.url } : undefined))) return;
  if (items.length) return chooseInPopup(tab.id, "No estoy seguro de cuál es el video. Míralo en la ventana de Falcon.");
  return notice(tab.id, "No encontré ningún video. Reprodúcelo unos segundos y prueba otra vez.", "err");
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "download" || !(tab?.id >= 0)) return;
  onDownloadMenu(info, tab).catch((e) => {
    console.warn("right-click download failed", e);
    notice(tab.id, `Error: ${e.message || e}`, "err");
  });
});

// ---------- Popup messages ----------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === "offscreen" || ["progress", "jobDone", "pageFetch"].includes(msg.type)) return;
  msg.tabId ??= sender.tab?.id; // from the notice on the page
  (async () => {
    await restored;
    if (msg.type === "list") {
      await refreshDirect();
      const history = await library.getHistory();
      const items = visibleItems(msg.tabId)
        .sort((a, b) => (b.duration || 0) - (a.duration || 0) || (b.size || 0) - (a.size || 0))
        .map((i) => ({ ...i, progress: progress.get(i.key)?.text || null, saved: savedFiles.get(i.key) || null }));
      for (const i of items) {
        i.repeat = await repeatOf(history, i);
        const cut = !isBusy(i.progress) && cutOf(i);
        if (cut) i.cut = { id: cut.id, percent: cut.percent, height: cut.q?.height, quality: cuts.qualityIn(i, cut.q)?.index ?? null };
      }
      const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      let page = pageInfo.get(msg.tabId);
      if (page && page.url !== tab?.url) page = null; // the tab moved to another video
      const pageKey = page ? `page:${page.url}` : null;
      return {
        items,
        downloads: listDownloads(),
        helper: helperStatus && { ...helperStatus, updating: isUpdatingYtdlp() },
        update: await availableUpdate(),
        pageUrl: tab?.url || "",
        page: page
          ? {
              ...page,
              key: pageKey,
              progress: progress.get(pageKey)?.text || null,
              saved: savedFiles.get(pageKey) || null,
              repeat: await repeatOf(history, { key: `page:${library.pageId(page.url)}`, pageUrl: page.url, duration: page.info?.duration, live: page.info?.isLive }),
            }
          : null,
      };
    }
    if (msg.type === "helperStatus") {
      const status = await checkHelper();
      refreshYtdlp();
      return status;
    }
    if (msg.type === "ytdlpState") return ytdlpState();
    if (msg.type === "updateYtdlp") {
      if (helperPorts.size) return { ok: false, error: "Hay una descarga en curso. Prueba cuando termine." };
      const res = await updateYtdlp(HELPER, "manual");
      return { ...res, version: (await checkHelper()).ytdlp };
    }
    if (msg.type === "checkUpdate") {
      await refreshUpdate();
      return { ok: true };
    }
    if (msg.type === "dismissUpdate") {
      await dismissUpdate();
      await showUpdateMark();
      return { ok: true };
    }
    if (msg.type === "downloadAgain") {
      const run = repeatRequests.get(msg.tabId);
      repeatRequests.delete(msg.tabId);
      // Only a page can turn out to have no video: then run() gives false.
      run?.().then(
        (done) => done === false && notice(msg.tabId, "No encontré ningún video.", "err"),
        (e) => notice(msg.tabId, `Error: ${e.message || e}`, "err")
      );
      return { ok: true };
    }
    if (msg.type === "history") {
      const history = await library.getHistory();
      const records = await Promise.all(history.map(library.chromeRecord));
      return { entries: history.map((h, i) => ({ ...h, missing: records[i]?.exists === false })) };
    }
    if (msg.type === "openHistory") {
      const entry = (await library.getHistory()).find((h) => h.id === msg.id);
      return entry ? openEntry(entry) : { ok: false, error: "Esa descarga ya no está en el historial." };
    }
    if (msg.type === "removeHistory") {
      await library.removeEntry(msg.id);
      return { ok: true };
    }
    if (msg.type === "clearHistory") {
      await library.clearHistory();
      return { ok: true };
    }
    if (msg.type === "resume") return resumeCut(msg.id) ? { ok: true, background: true } : { ok: false, error: "Ese video ya se está descargando o ya no se puede continuar." };
    if (msg.type === "discardCut") {
      await discardCut(msg.id);
      return { ok: true };
    }
    if (msg.type === "settings") return library.getSettings();
    if (msg.type === "saveSettings") {
      const settings = await library.saveSettings(msg.settings);
      queue.pump();
      return settings;
    }
    if (msg.type === "retryDownload") {
      const entry = queue.byId(msg.id);
      if (!entry || queue.stateOf(entry) !== "ended") return { ok: false };
      entry.started = false;
      setProgress(entry.key, "En cola");
      await queue.pump();
      return { ok: true };
    }
    if (msg.type === "removeDownload") {
      forgetEntry(queue.byId(msg.id));
      if (msg.cut) await discardCut(msg.cut);
      return { ok: true };
    }
    if (msg.type === "clearDownloads") {
      const unfinished = new Set(listDownloads().filter((d) => d.cut).map((d) => d.id)); // they can go on
      for (const entry of [...queue.entries()]) if (!unfinished.has(entry.id)) forgetEntry(entry);
      return { ok: true };
    }
    if (msg.type === "showDownload") {
      const entry = queue.byId(msg.id);
      const [d] = entry?.downloadId != null ? await chrome.downloads.search({ id: entry.downloadId }) : [];
      if (d && d.exists !== false) chrome.downloads.show(d.id);
      else if (savedFiles.has(entry?.key)) {
        const file = savedFiles.get(entry.key);
        await helperCall({ type: "open", file: typeof file === "string" ? file : null, folder: entry.history?.folder || "" }).catch(() => {});
      } else return { ok: false, error: "El archivo se movió o se borró." };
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
      analyzePage(msg.tabId, tab.url, tab.incognito);
      return { ok: true };
    }
    if (msg.type === "pageDownload") {
      const page = pageInfo.get(msg.tabId);
      if (page?.state !== "ready") return { ok: false, error: "Primero analiza la página." };
      const key = `page:${page.url}`;
      const opts = { mode: msg.mode, height: msg.height || 0 };
      if (isBusy(progress.get(key)?.text)) return { ok: false, error: "Este video ya se está descargando." };
      const entry = await enqueuePage(key, pageRequest(page.url, page.info, opts), pageEntry(page.url, page.info, { ...opts, incognito: page.incognito }));
      return { ok: true, queued: !entry.started, folder: await library.targetFolder(page.url) };
    }
    if (msg.type === "openFile") {
      const file = savedFiles.get(msg.key);
      const page = pageInfo.get(msg.tabId);
      const pageUrl = /^page:/.test(msg.key) ? page?.url : tabs.get(msg.tabId)?.get(msg.key)?.pageUrl;
      await helperCall({ type: "open", file: typeof file === "string" ? file : null, folder: await library.targetFolder(pageUrl) }).catch(() => {});
      return { ok: true };
    }
    const item = tabs.get(msg.tabId)?.get(msg.key);
    if (msg.type === "diagnostic") return { text: await diagnostic(msg.tabId, msg.key) };
    if (msg.type === "cancel") {
      await cancelDownload(msg.key);
      return { ok: true };
    }
    if (msg.type === "download") {
      if (!item) return { ok: false, error: "El video ya no está en la lista." };
      if (item.drm) return { ok: false, error: "Este video está protegido con DRM y no se puede descargar." };
      if (isBusy(progress.get(item.key)?.text)) return { ok: false, error: "Este video ya se está descargando." };
      const entry = await enqueueItem(item, msg.saveAs, msg.quality);
      return { ok: true, queued: !entry.started };
    }
    return { ok: false, error: "unknown message" };
  })().then(reply);
  return true;
});

checkHelper().then(refreshYtdlp);
refreshUpdate().catch((e) => console.warn("update notice failed", e));
