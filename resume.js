// What each download by pieces (HLS, DASH) was doing, kept on disk from its start until the file is saved,
// so that it can go on after a failure, or after closing Chrome or reloading the extension.
// The pieces themselves are in the offscreen document's storage (src/parts.js), under the same id.

import { pageId, sameKey } from "./library.js";

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // they take disk space
const records = new Map(); // id -> { id, item, q, saveAs, percent, time, error, joined }

const save = () => chrome.storage.local.set({ cuts: [...records.values()] }).catch((e) => console.warn("could not keep the cut downloads", e));

export const loaded = chrome.storage.local.get("cuts").then(({ cuts = [] }) => {
  for (const r of cuts) if (Date.now() - r.time < MAX_AGE_MS) records.set(r.id, r);
  if (records.size < cuts.length) return save();
});

// Neither cookies nor the site's own headers go to disk: on return the browser sends its current cookies.
function plain({ own, tabId, frameId, ...item }) {
  return { ...item, browserCookies: !!own?.cookie || !!item.browserCookies };
}

export const all = () => [...records.values()];
export const get = (id) => records.get(id);

export async function start(id, { item, q, saveAs }) {
  if (item.incognito) return;
  const before = records.get(id);
  records.set(id, { percent: 0, joined: null, ...before, id, item: plain(item), q, saveAs, error: null, time: Date.now() });
  await save();
}

export async function update(id, patch) {
  const r = records.get(id);
  if (!r) return;
  Object.assign(r, patch, { time: Date.now() });
  await save();
}

export async function remove(id) {
  if (records.delete(id)) await save();
}

// The same video, maybe seen again with another address. Many sites use one address for every video,
// changing only its parameters, so the length must be the same too.
export function isSame(record, item) {
  const a = record.item;
  if (a.kind !== item.kind || item.live || item.incognito) return false;
  if (a.url === item.url) return true;
  if (!(a.duration > 0 && item.duration > 0) || Math.abs(a.duration - item.duration) >= 0.05) return false;
  return sameKey(a.key, item.key) || (a.title === item.title && a.fileName === item.fileName && pageId(a.pageUrl) === pageId(item.pageUrl));
}

// Where that quality is in the list of `item`, which may come from another visit.
export function qualityIn(item, q) {
  if (!q) return null;
  const same = (item.qualities || []).filter((x) => x.height === q.height);
  return same.find((x) => x.bitrate === q.bitrate) || same.find((x) => (!x.bitrate || !q.bitrate) && x.index === q.index) || null;
}
