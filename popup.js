import { fmtDuration, fmtSize, fmtWhen } from "./format.js";
import { setupViews } from "./views.js";
import { setupDownloads } from "./downloads.js";

const $ = (s) => document.querySelector(s);
const listEl = $("#list");
const statusEl = $("#status");
let tabId = null;
let helperOk = false;
let helperFolders = false; // the installed helper accepts a destination folder
const chosenQuality = new Map(); // item key -> quality index picked in this popup

function qualityLabel(q, all) {
  const kbps = q.bitrate ? `${Math.round(q.bitrate / 1000)} kbps` : "";
  if (!q.height) return kbps || `Calidad ${q.index + 1}`;
  // Show the bitrate only when two qualities share a height.
  const twin = all.filter((x) => x.height === q.height).length > 1;
  return twin && kbps ? `${q.height}p ${kbps}` : `${q.height}p`;
}

function label(item) {
  if (item.media === "audio") return item.kind === "direct" ? item.ext.toUpperCase() : "AUDIO";
  if (item.kind === "hls") return item.live ? "EN VIVO" : "HLS";
  if (item.kind === "dash") return "DASH";
  return item.ext.toUpperCase();
}

function status(text, cls = "") {
  statusEl.textContent = text;
  statusEl.className = cls;
}

function send(msg) {
  return chrome.runtime.sendMessage({ tabId, ...msg });
}

async function download(item, saveAs) {
  status("Iniciando descarga…");
  const quality = chosenQuality.get(item.key) ?? item.cut?.quality ?? item.qualities?.[0]?.index ?? null;
  const res = await send({ type: "download", key: item.key, saveAs, quality });
  if (!res?.ok) return status(res?.error || "No se pudo descargar.", "err");
  status(item.live ? "Grabando. Pulsa ■ para detener y guardar." : res.queued ? QUEUED : "Descargando. Puedes cerrar esta ventana y seguirla en la pestaña Descargas.", "ok");
  refresh(true);
}

const QUEUED = "En cola: empezará cuando termine la anterior.";

function showProgress(el, text, saved, key) {
  el.hidden = false;
  el.replaceChildren(text);
  el.classList.toggle("err", text.startsWith("Error"));
  if (saved) {
    const a = document.createElement("button");
    a.className = "link";
    a.textContent = "Mostrar en la carpeta";
    a.addEventListener("click", () => send({ type: "openFile", key }));
    el.append(" ", a);
  }
  if (text.startsWith("Error") || text.startsWith("Listo, pero")) {
    const b = document.createElement("button");
    b.className = "link";
    b.textContent = "Copiar diagnóstico";
    b.title = "Copia los detalles técnicos del fallo, sin cookies ni claves, para poder pegarlos";
    b.addEventListener("click", async () => {
      const r = await send({ type: "diagnostic", key });
      await navigator.clipboard.writeText(r.text);
      b.textContent = "Copiado ✓";
    });
    el.append(" ", b);
  }
}

// "Already downloaded" note, with a way to reach the file.
function repeatNote(repeat) {
  const el = document.createElement("div");
  el.className = "repeat";
  const quality = repeat.quality ? ` en ${repeat.quality}` : "";
  el.append(`Ya lo descargaste${quality} (${fmtWhen(repeat.time)}). `);
  if (repeat.missing) {
    el.append("El archivo ya no está en su carpeta.");
    return el;
  }
  const a = document.createElement("button");
  a.className = "link";
  a.textContent = "Mostrar en la carpeta";
  a.addEventListener("click", async () => {
    const res = await send({ type: "openHistory", id: repeat.id });
    if (res?.missing) status("El archivo se movió o se borró.", "err");
  });
  el.append(a);
  return el;
}

// "It was cut" note. The button of the row goes on with it.
function cutNote(cut) {
  const el = document.createElement("div");
  el.className = "repeat";
  el.append(cut.percent >= 100 ? "Ya está completo, solo falta guardarlo. " : cut.percent ? `Se cortó en ${cut.percent}%${cut.height ? ` (${cut.height}p)` : ""}. Puedes continuar desde ahí. ` : "Se cortó al empezar. ");
  const b = document.createElement("button");
  b.className = "link";
  b.textContent = "Descartar";
  b.title = "Borra lo descargado para liberar espacio";
  b.addEventListener("click", async () => {
    await send({ type: "discardCut", id: cut.id });
    refresh(true);
  });
  el.append(b);
  return el;
}

const isBusy = (text) => !!text && !/^(Listo|Error|Grabación detenida)/.test(text);

function renderHelper(helper) {
  const el = $("#helper");
  helperOk = !!helper?.ok;
  helperFolders = !!helper?.folders;
  el.replaceChildren();
  if (helper == null) return;
  if (helper.ok) {
    el.className = "ok";
    el.textContent = `Ayudante conectado · yt-dlp ${helper.ytdlp || "?"}`;
    if (helper.updating) el.textContent += " · actualizando…";
    if (!helper.deno) el.textContent += " · falta Deno (YouTube puede fallar)";
    if (!helper.folders) {
      el.append(" · guarda en Descargas, sin tu carpeta. ");
      const a = document.createElement("button");
      a.className = "link";
      a.textContent = "Reinstálalo";
      a.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("ayudante.html") }));
      el.append(a);
    }
  } else {
    el.className = "missing";
    el.append("Opcional: para YouTube y audio MP3 instala el ayudante. ");
    const a = document.createElement("button");
    a.className = "link";
    a.textContent = "Cómo instalarlo";
    a.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("ayudante.html") }));
    el.append(a);
  }
}

function renderUpdate(update) {
  $("#update").hidden = !update || update.dismissed;
  if (update) $(".update-text").textContent = `Hay una versión nueva: ${update.latest} (tienes la ${update.current}).`;
}

function renderPage(page, pageUrl) {
  const box = $("#page");
  const body = box.querySelector(".page-body");
  const show = helperOk && /^https?:/.test(pageUrl || "");
  box.hidden = !show;
  if (!show) return;
  body.replaceChildren();
  const title = box.querySelector(".page-title");
  if (!page || page.state === "error") {
    title.textContent = page?.state === "error" ? "yt-dlp no encontró un video aquí" : "Buscar el video de esta página";
    if (page?.error) {
      const e = document.createElement("div");
      e.className = "progress err";
      e.textContent = page.error;
      body.append(e);
    }
    const b = document.createElement("button");
    b.textContent = page?.state === "error" ? "Reintentar" : "Analizar con yt-dlp";
    b.addEventListener("click", async () => {
      await send({ type: "analyze", force: true });
      refresh(true);
    });
    body.append(b);
    return;
  }
  if (page.state === "loading") {
    title.textContent = "Analizando la página…";
    return;
  }
  const info = page.info;
  title.textContent = info.title || "Video de la página";
  title.title = info.title || "";
  const meta = document.createElement("div");
  meta.className = "meta";
  const badge = document.createElement("span");
  badge.className = "badge" + (info.isLive ? " live" : "");
  badge.textContent = info.isLive ? "EN VIVO" : info.extractor || "yt-dlp";
  const dur = document.createElement("span");
  dur.className = "duration";
  dur.textContent = fmtDuration(info.duration);
  meta.append(badge, dur);
  const row = document.createElement("div");
  row.className = "page-actions";
  const select = document.createElement("select");
  if (!info.isLive) {
    for (const h of info.heights || []) select.add(new Option(`${h}p`, `v:${h}`));
    if (!(info.heights || []).length) select.add(new Option("Mejor calidad", "v:0"));
    if (info.hasAudio) select.add(new Option("Solo audio (MP3)", "a:0"));
    if (chosenQuality.has("page")) select.value = chosenQuality.get("page");
    select.addEventListener("change", () => chosenQuality.set("page", select.value));
  } else select.hidden = true;
  const dl = document.createElement("button");
  dl.textContent = info.isLive ? "Grabar" : "Descargar";
  const busy = isBusy(page.progress);
  if (page.repeat && !info.isLive) dl.textContent = "Descargar otra vez";
  dl.disabled = busy;
  select.disabled = busy;
  dl.addEventListener("click", async () => {
    const [mode, h] = (select.value || "v:0").split(":");
    const res = await send({ type: "pageDownload", mode: mode === "a" ? "audio" : "video", height: Number(h) });
    status(res?.queued ? QUEUED : res?.ok ? `Descargando con el ayudante en ${["Descargas", helperFolders && res.folder].filter(Boolean).join("/")}.` : res?.error || "Error", res?.ok ? "ok" : "err");
    refresh(true);
  });
  row.append(select, dl);
  if (busy) {
    const c = document.createElement("button");
    c.className = "ghost";
    c.textContent = "✕";
    c.title = info.isLive ? "Detener la grabación" : "Cancelar";
    c.addEventListener("click", async () => {
      await send({ type: "cancel", key: page.key });
      refresh(true);
    });
    row.append(c);
  }
  const top = document.createElement("div");
  top.className = "page-line";
  top.append(meta, row);
  body.append(top);
  if (page.progress) {
    const p = document.createElement("div");
    p.className = "progress";
    showProgress(p, page.progress, page.saved, page.key);
    body.append(p);
  }
  if (page.repeat && !busy && !page.saved) body.append(repeatNote(page.repeat));
}

function render(items) {
  listEl.replaceChildren();
  $("#empty").hidden = items.length > 0;
  const tpl = $("#row");
  for (const item of items) {
    const row = tpl.content.firstElementChild.cloneNode(true);
    const name = (item.kind === "direct" && item.serverName) || item.title || item.fileName || item.url;
    row.querySelector(".name").textContent = name;
    row.querySelector(".name").title = item.url;

    const badge = row.querySelector(".badge");
    badge.textContent = label(item);
    badge.classList.add(item.kind, item.media);
    if (item.live) badge.classList.add("live");

    row.querySelector(".duration").textContent = item.probed ? fmtDuration(item.duration) : "…";
    row.querySelector(".res").textContent = item.height ? `${item.width}×${item.height}` : "";
    row.querySelector(".size").textContent = item.kind === "direct" ? fmtSize(item.size) : "";
    const host = new URL(item.url).hostname;
    row.querySelector(".source").textContent = item.fileName ? `${item.fileName} · ${host}` : host;

    const dl = row.querySelector(".dl");
    const supported = !item.drm;
    if (item.live) dl.textContent = "Grabar";
    if (!supported) {
      dl.disabled = true;
      dl.textContent = "DRM";
      dl.title = "Este video está protegido con DRM y no se puede descargar.";
    }

    const select = row.querySelector(".quality");
    if (item.kind !== "direct" && item.qualities?.length > 1) {
      select.hidden = false;
      for (const q of item.qualities) select.add(new Option(qualityLabel(q, item.qualities), q.index));
      const picked = chosenQuality.get(item.key) ?? item.cut?.quality;
      if (picked != null) select.value = picked;
      select.addEventListener("change", () => {
        chosenQuality.set(item.key, Number(select.value));
        refresh(true);
      });
    }

    const busy = isBusy(item.progress);
    const goesOn = item.cut && [undefined, null, item.cut.quality].includes(chosenQuality.get(item.key));
    if (item.cut) {
      if (goesOn) dl.textContent = "Continuar";
      row.querySelector(".info").append(cutNote(item.cut));
    } else if (item.repeat && supported) {
      dl.textContent = "Otra vez";
      dl.title = "Descargar otra vez";
      if (!busy && !item.saved) row.querySelector(".info").append(repeatNote(item.repeat));
    }
    if (item.progress) showProgress(row.querySelector(".progress"), item.progress, item.saved, item.key);
    if (busy) {
      dl.disabled = true;
      select.disabled = true;
      const cancel = row.querySelector(".cancel");
      cancel.hidden = false;
      if (item.live) {
        cancel.textContent = "■";
        cancel.title = "Detener y guardar la grabación";
      }
      cancel.addEventListener("click", async () => {
        await send({ type: "cancel", key: item.key });
        status(item.live ? "Guardando lo grabado…" : "Descarga cancelada.");
        refresh(true);
      });
    }
    dl.addEventListener("click", () => download(item, false));

    const menu = row.querySelector(".menu");
    row.querySelector(".more").addEventListener("click", () => (menu.hidden = !menu.hidden));
    const saveas = row.querySelector(".saveas");
    saveas.disabled = !supported || busy;
    saveas.addEventListener("click", () => download(item, true));
    row.querySelector(".copy").addEventListener("click", async () => {
      await navigator.clipboard.writeText(item.url);
      status("Enlace copiado.", "ok");
    });
    listEl.append(row);
  }
}

let lastSig = null;
async function refresh(force) {
  const res = await send({ type: "list" });
  downloads.update(res?.downloads || []);
  const items = res?.items || [];
  const p = res?.page;
  const sig = JSON.stringify([
    items.map((i) => [i.key, i.size, i.title, i.progress, i.probed, i.duration, i.saved, i.repeat, i.cut]),
    res?.helper?.ok, res?.helper?.folders, res?.helper?.ytdlp, res?.helper?.updating, res?.update, res?.pageUrl,
    p && [p.state, p.progress, p.saved, p.url, p.repeat],
  ]);
  if (sig === lastSig && !force) return; // avoid redrawing (and closing menus) when nothing changed
  lastSig = sig;
  renderUpdate(res?.update);
  renderHelper(res?.helper);
  renderPage(p, res?.pageUrl);
  render(items);
  $("#empty").hidden = items.length > 0 || !$("#page").hidden;
}

setupViews(send);
const downloads = setupDownloads(send, () => refresh(), showProgress);

$("#clear").addEventListener("click", async () => {
  await send({ type: "clear" });
  status("");
  refresh(true);
});

$(".update-how").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("actualizar.html") }));
$(".update-skip").addEventListener("click", async () => {
  await send({ type: "dismissUpdate" });
  refresh(true);
});

(async () => {
  const forced = new URLSearchParams(location.search).get("tab"); // for testing outside the popup
  const [tab] = forced ? [{ id: Number(forced) }] : await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;
  await refresh();
  send({ type: "checkUpdate" }); // the list shows the notice when it arrives
  const helper = await send({ type: "helperStatus" });
  if (helper?.ok) await send({ type: "analyze" }); // automatic on YouTube
  refresh(true);
  // Keep the list live while the popup is open.
  setInterval(refresh, 1000);
})();
