// The downloads list: what is waiting, running or finished, whatever tab it came from.
// It only orders the work. How each download is going is the text in the service worker's `progress` map.
// Kept in session storage, because Chrome can stop the worker at any moment and entries carry the page's cookies.

import { getSettings } from "./library.js";

const MAX_ENDED = 50;

// Each entry: { id, key, title, pageUrl, detail, live, now, started, followTab, downloadId } and what `start` needs:
// { item, saveAs, quality } for detected media, or { req, history } for a page read by yt-dlp.
// `now` entries (live recordings, files that ask where to save) don't wait and don't take a turn.
let list = [];
let hooks = null; // { start(entry), textOf(key), isBusy(text) }

export function setupQueue(h) {
  hooks = h;
}

const save = () => chrome.storage.session.set({ queue: list }).catch((e) => console.warn("could not keep the queue", e));

export function restoreQueue(saved) {
  list = saved || [];
}

export const entries = () => list;
export const byKey = (key) => list.find((e) => e.key === key);
export const byId = (id) => list.find((e) => e.id === id);

export function stateOf(entry) {
  if (!entry.started) return "queued";
  return hooks.isBusy(hooks.textOf(entry.key)) ? "active" : "ended";
}

// One entry per video: downloading it again replaces the finished one.
export async function enqueue(data) {
  const entry = { id: crypto.randomUUID(), started: false, ...data };
  list = list.filter((e) => e.key !== entry.key);
  list.push(entry);
  const ended = list.filter((e) => e !== entry && stateOf(e) === "ended");
  if (ended.length > MAX_ENDED) list = list.filter((e) => !ended.slice(0, -MAX_ENDED).includes(e));
  save();
  await pump();
  return entry;
}

export function update(key, patch) {
  const entry = byKey(key);
  if (!entry) return;
  Object.assign(entry, patch);
  save();
}

export function remove(entry) {
  if (!list.includes(entry)) return;
  list = list.filter((e) => e !== entry);
  save();
  pumpSoon();
}

// Starts the next ones, in order, while there are free turns.
export async function pump() {
  const { parallel } = await getSettings();
  let active = list.filter((e) => !e.now && stateOf(e) === "active").length;
  for (const entry of [...list]) {
    if (entry.started || (!entry.now && active >= parallel)) continue;
    entry.started = true;
    if (!entry.now) active++;
    hooks.start(entry); // sets a busy text at once
  }
  save();
}

// A short wait: some errors are followed at once by another try of the same download.
let timer = null;
export function pumpSoon() {
  clearTimeout(timer);
  timer = setTimeout(pump, 1000);
}
