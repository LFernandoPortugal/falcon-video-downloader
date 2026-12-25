// Keeps the helper's yt-dlp up to date: once a day, and when a site stops working.
// The helper runs `yt-dlp -U`, which checks the official releases and verifies the download.

const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000; // after a failed check, and between checks caused by errors

let running = null;

export const isUpdatingYtdlp = () => !!running;

export async function ytdlpState() {
  return (await chrome.storage.local.get("ytdlp")).ytdlp || {};
}

// One request to the helper. A port keeps the service worker alive while yt-dlp downloads.
function askHelper(helper) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(helper);
    port.onMessage.addListener((m) => {
      if (m.type === "updated") resolve(m.output || "");
      else reject(new Error(m.error || "respuesta desconocida"));
      port.disconnect();
    });
    port.onDisconnect.addListener(() => reject(new Error(chrome.runtime.lastError?.message || "el ayudante se cerró")));
    port.postMessage({ type: "update" });
  });
}

async function doUpdate(helper) {
  const now = Date.now();
  try {
    const output = await askHelper(helper);
    const updated = /Updated yt-dlp to (?:\w+@)?([\d.]+)/.exec(output)?.[1] || null;
    // yt-dlp prints its errors elsewhere: without one of these two lines, it failed.
    if (!updated && !/is up to date/.test(output)) throw new Error("yt-dlp no pudo actualizarse");
    await chrome.storage.local.set({ ytdlp: { lastCheck: now, nextCheck: now + CHECK_EVERY_MS } });
    return { ok: true, updated };
  } catch (e) {
    console.warn("yt-dlp update failed", e);
    const { lastCheck } = await ytdlpState();
    await chrome.storage.local.set({ ytdlp: { lastCheck, lastTry: now, nextCheck: now + RETRY_MS } });
    return { ok: false, updated: null, error: String(e.message || e) };
  }
}

// reason: "daily" (when due), "error" (a site failed: at most once an hour) or "manual" (always).
// Returns { ok, updated: new version or null }, or null when it is not time to check.
export async function updateYtdlp(helper, reason) {
  if (running) return running;
  if (reason !== "manual") {
    const { nextCheck = 0, lastCheck = 0, lastTry = 0 } = await ytdlpState();
    const now = Date.now();
    const wait = nextCheck - now;
    if (reason === "daily" && wait > 0 && wait <= CHECK_EVERY_MS) return null; // a longer wait means the clock was changed
    if (reason === "error" && Math.abs(now - Math.max(lastCheck, lastTry)) < RETRY_MS) return null;
  }
  running ??= doUpdate(helper).finally(() => (running = null));
  return running;
}
