// Tells the user when the repository's main branch has a newer version.
// An unpacked extension never updates itself, so this only notifies; the user replaces the files.

const REPO = "LFernandoPortugal/falcon-video-downloader";
export const UPDATE_HOST = "raw.githubusercontent.com";
const MANIFEST_URL = `https://${UPDATE_HOST}/${REPO}/main/manifest.json`;
export const ZIP_URL = `https://github.com/${REPO}/archive/refs/heads/main.zip`;
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000; // after a failed check

export function isNewer(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

async function load() {
  return (await chrome.storage.local.get("update")).update || {};
}

async function save(patch) {
  await chrome.storage.local.set({ update: { ...(await load()), ...patch } });
}

// { current, latest, dismissed } when main has a newer version; null otherwise.
export async function availableUpdate() {
  const { latest, dismissed } = await load();
  const current = chrome.runtime.getManifest().version;
  return latest && isNewer(latest, current) ? { current, latest, dismissed: dismissed === latest } : null;
}

// Asks GitHub at most once a day. The service worker calls it often; the saved time decides.
let checking = null;
export function checkForUpdate() {
  checking ??= doCheck().finally(() => (checking = null));
  return checking;
}

async function doCheck() {
  const { nextCheck = 0 } = await load();
  const wait = nextCheck - Date.now();
  if (wait > 0 && wait <= CHECK_EVERY_MS) return; // a longer wait means the clock was changed
  try {
    const res = await fetch(MANIFEST_URL, { cache: "no-store", credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { version } = await res.json();
    if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new Error("invalid version");
    await save({ latest: version, nextCheck: Date.now() + CHECK_EVERY_MS });
  } catch (e) {
    console.warn("update check failed", e);
    await save({ nextCheck: Date.now() + RETRY_MS });
  }
}

export async function dismissUpdate() {
  await save({ dismissed: (await load()).latest });
}
