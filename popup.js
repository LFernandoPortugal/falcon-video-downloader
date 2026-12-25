const $ = (s) => document.querySelector(s);
const listEl = $("#list");
const statusEl = $("#status");
let tabId = null;
let helperOk = false;
const chosenQuality = new Map(); // item key -> quality index picked in this popup

function fmtSize(n) {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 2 ? 1 : 0)} ${u[i]}`;
}

function fmtDuration(s) {
  if (s == null || !isFinite(s) || s <= 0) return "";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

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
  const quality = chosenQuality.get(item.key) ?? item.qualities?.[0]?.index ?? null;
  const res = await send({ type: "download", key: item.key, saveAs, quality });
  if (!res?.ok) return status(res?.error || "No se pudo descargar.", "err");
  status(res.background ? (item.live ? "Grabando. Pulsa ■ para detener y guardar." : "Descargando y uniendo el video. Puedes cerrar esta ventana.") : "Descarga iniciada. Mírala en la barra de descargas de Chrome.", "ok");
  refresh(true);
}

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
}

function renderHelper(helper) {
  const el = $("#helper");
  helperOk = !!helper?.ok;
  el.replaceChildren();
  if (helper == null) return;
  if (helper.ok) {
    el.className = "ok";
    el.textContent = `Ayudante conectado · yt-dlp ${helper.ytdlp || "?"}`;
    if (helper.updating) el.textContent += " · actualizando…";
    if (!helper.deno) el.textContent += " · falta Deno (YouTube puede fallar)";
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
  const busy = page.progress && !/^(Listo|Error|Grabación detenida)/.test(page.progress);
  dl.disabled = busy;
  select.disabled = busy;
  dl.addEventListener("click", async () => {
    const [mode, h] = (select.value || "v:0").split(":");
    const res = await send({ type: "pageDownload", mode: mode === "a" ? "audio" : "video", height: Number(h) });
    status(res?.ok ? "Descargando con el ayudante. El archivo irá a tu carpeta de Descargas." : res?.error || "Error", res?.ok ? "ok" : "err");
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
      if (chosenQuality.has(item.key)) select.value = chosenQuality.get(item.key);
      select.addEventListener("change", () => chosenQuality.set(item.key, Number(select.value)));
    }

    const busy = item.progress && !/^(Listo|Error)/.test(item.progress);
    if (item.progress) showProgress(row.querySelector(".progress"), item.progress, item.saved, item.key);
    if (busy) {
      dl.disabled = true;
      select.disabled = true;
      if (item.kind !== "direct") {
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
  const items = res?.items || [];
  const p = res?.page;
  const sig = JSON.stringify([
    items.map((i) => [i.key, i.size, i.title, i.progress, i.probed, i.duration, i.saved]),
    res?.helper?.ok, res?.helper?.ytdlp, res?.helper?.updating, res?.update, res?.pageUrl, p && [p.state, p.progress, p.saved, p.url],
  ]);
  if (sig === lastSig && !force) return; // avoid redrawing (and closing menus) when nothing changed
  lastSig = sig;
  renderUpdate(res?.update);
  renderHelper(res?.helper);
  renderPage(p, res?.pageUrl);
  render(items);
  $("#empty").hidden = items.length > 0 || !$("#page").hidden;
}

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
