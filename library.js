// Download history and destination folder. Everything stays in chrome.storage.local.
// Only the service worker changes the data; the popup asks for it with messages.

const MAX_ENTRIES = 1000;
const PENDING_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SETTINGS = { folder: "Falcon", bySite: false, keepHistory: true, sound: true, parallel: 1 };

// Changes run one after another, so two downloads that finish together don't overwrite each other.
let queue = Promise.resolve();
function inOrder(work) {
  const run = queue.then(work);
  queue = run.catch((e) => console.warn("library update failed", e));
  return run;
}

async function read(name, fallback) {
  return (await chrome.storage.local.get(name))[name] ?? fallback;
}

// ---------- Settings and destination ----------

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

// "Mis videos\\2026/" -> "Mis videos/2026". Chrome only accepts folders inside Downloads.
export function cleanFolder(text) {
  return String(text || "")
    .split(/[\\/]+/)
    .map((p) => p.replace(/[:*?"<>|%~\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 60).trim())
    .filter(Boolean)
    .map((p) => (RESERVED.test(p) ? `_${p}` : p))
    .slice(0, 5)
    .join("/");
}

export function siteOf(pageUrl) {
  try {
    const u = new URL(pageUrl);
    if (!/^https?:$/.test(u.protocol)) return "";
    const host = u.hostname.replace(/^(www|m|mobile)\.(?=.+\.)/, "");
    return host === "youtu.be" ? "youtube.com" : host;
  } catch {
    return "";
  }
}

export async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(await read("settings", {})) };
}

export function saveSettings(patch) {
  return inOrder(async () => {
    const next = { ...(await getSettings()), ...patch };
    next.folder = cleanFolder(next.folder);
    next.parallel = Math.min(3, Math.max(1, Math.floor(next.parallel) || 1));
    await chrome.storage.local.set({ settings: next });
    return next;
  });
}

// Folder for a download of this page, relative to Downloads ("" is Downloads itself).
export async function targetFolder(pageUrl) {
  const { folder, bySite } = await getSettings();
  return [folder, bySite && cleanFolder(siteOf(pageUrl))].filter(Boolean).join("/");
}

// ---------- History ----------

// The same video can be opened from links with different extra parameters.
export function pageId(url) {
  try {
    const u = new URL(url);
    const site = siteOf(url);
    if (site === "youtube.com" || site.endsWith(".youtube.com")) {
      const id = u.hostname === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v") || /^\/(?:shorts|live|embed)\/([^/]+)/.exec(u.pathname)?.[1];
      if (id) return `youtube:${id}`;
    }
    for (const p of [...u.searchParams.keys()]) if (/^(utm_.*|fbclid|gclid|si|igsh)$/.test(p)) u.searchParams.delete(p);
    u.hash = "";
    return u.href;
  } catch {
    return url || "";
  }
}

export const getHistory = () => read("history", []);

// A file opened from a link has no "#size" in its key, because its size was not known.
export const sameKey = (a, b) => a === b || a.replace(/#\d+$/, "") === b || a === b.replace(/#\d+$/, "");

// The latest download of this video. Media links often change on every visit,
// so the same page with exactly the same duration also counts.
export function findRepeat(history, { key, pageUrl, duration, live }) {
  if (live) return null; // each recording is different
  const page = pageUrl && pageId(pageUrl);
  return (
    history.find(
      (h) => !h.live && (sameKey(h.key, key) || (page && duration > 0 && h.duration > 0 && h.page === page && Math.abs(h.duration - duration) < 0.05))
    ) || null
  );
}

async function insert(entry) {
  if (!(await getSettings()).keepHistory) return;
  const { incognito, ...data } = entry;
  if (incognito) return;
  const list = (await getHistory()).filter((h) => !(h.key === data.key && h.file && h.file === data.file));
  list.unshift({ id: crypto.randomUUID(), time: Date.now(), ...data, site: siteOf(data.pageUrl), page: pageId(data.pageUrl) });
  await chrome.storage.local.set({ history: list.slice(0, MAX_ENTRIES) });
}

export const addEntry = (entry) => inOrder(() => insert(entry));

// Chrome's downloads can outlive the service worker, so what they are is saved until they finish.
export function trackDownload(downloadId, entry) {
  if (entry.incognito) return Promise.resolve();
  return inOrder(async () => {
    const pending = await read("pendingDownloads", {});
    pending[downloadId] = { ...entry, started: Date.now() };
    await chrome.storage.local.set({ pendingDownloads: pending });
    await settle(downloadId); // a small file can finish before this point
  });
}

export const finishDownload = (downloadId) => inOrder(() => settle(downloadId));

// Moves a finished download to the history, and forgets one that can't finish.
async function settle(downloadId) {
  const pending = await read("pendingDownloads", {});
  const entry = pending[downloadId];
  if (!entry) return;
  const [d] = await chrome.downloads.search({ id: Number(downloadId) });
  const { started, ...data } = entry;
  const alive = d && (d.state === "in_progress" || (d.state === "interrupted" && d.canResume && Date.now() - started < PENDING_MAX_MS));
  if (alive) return;
  if (d?.state === "complete") {
    await insert({ ...data, downloadId: d.id, file: d.filename, size: d.fileSize > 0 ? d.fileSize : null });
  }
  delete pending[downloadId];
  await chrome.storage.local.set({ pendingDownloads: pending });
}

// Downloads that ended while the service worker was not running.
export async function settlePending() {
  for (const id of Object.keys(await read("pendingDownloads", {}))) await finishDownload(id);
}

export const removeEntry = (id) =>
  inOrder(async () => chrome.storage.local.set({ history: (await getHistory()).filter((h) => h.id !== id) }));

export const clearHistory = () => inOrder(() => chrome.storage.local.set({ history: [] }));

// Chrome's record of the file, if it still has it. Ids can be reused after clearing browser data.
export async function chromeRecord(entry) {
  if (entry.downloadId == null) return null;
  const [d] = await chrome.downloads.search({ id: entry.downloadId });
  return d && d.filename === entry.file ? d : null;
}
