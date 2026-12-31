// The popup's Historial and Ajustes views.

import { cleanFolder } from "./library.js";
import { fmtSize, fmtWhen } from "./format.js";
import { playSound } from "./sound.js";

const $ = (s) => document.querySelector(s);
const PAGE_SIZE = 100;
const TITLES = { videos: "Videos en esta página", downloads: "Todas las descargas", history: "Historial de descargas", settings: "Ajustes" };

export function setupViews(send) {
  let entries = [];
  let limit = PAGE_SIZE;

  function show(view) {
    for (const b of document.querySelectorAll("nav button")) {
      const on = b.dataset.view === view;
      b.classList.toggle("on", on);
      $(`#view-${b.dataset.view}`).hidden = !on;
    }
    $("h1").textContent = TITLES[view];
    $("#clear").hidden = view !== "videos";
    if (view === "history") loadHistory();
    if (view === "settings") loadSettings();
  }
  for (const b of document.querySelectorAll("nav button")) b.addEventListener("click", () => show(b.dataset.view));

  // ---------- History ----------

  const note = (text) => ($("#history-status").textContent = text);

  async function loadHistory() {
    entries = (await send({ type: "history" }))?.entries || [];
    limit = PAGE_SIZE;
    note("");
    resetClear();
    renderHistory();
  }

  function button(text, title, run) {
    const b = document.createElement("button");
    b.className = "ghost";
    b.textContent = text;
    b.title = title;
    b.addEventListener("click", run);
    return b;
  }

  function historyRow(h) {
    const row = document.createElement("div");
    row.className = "item";
    const info = document.createElement("div");
    info.className = "info";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = h.title || "Video";
    name.title = h.file || h.title || "";
    const meta = document.createElement("div");
    meta.className = "source";
    meta.textContent = [fmtWhen(h.time), h.site, h.live ? "Grabación" : h.quality, fmtSize(h.size)].filter(Boolean).join(" · ");
    info.append(name, meta);
    if (h.missing) {
      const gone = document.createElement("div");
      gone.className = "progress err";
      gone.textContent = "El archivo ya no está en su carpeta";
      info.append(gone);
    }
    const actions = document.createElement("div");
    actions.className = "actions";
    if (!h.missing) {
      actions.append(
        button("Carpeta", "Mostrar en la carpeta", async () => {
          const res = await send({ type: "openHistory", id: h.id });
          note(res?.missing ? "El archivo se movió o se borró." : res?.error || "");
        })
      );
    }
    if (/^https?:/.test(h.pageUrl || "")) actions.append(button("Página", "Abrir la página del video", () => chrome.tabs.create({ url: h.pageUrl })));
    actions.append(
      button("✕", "Quitar del historial (no borra el archivo)", async () => {
        await send({ type: "removeHistory", id: h.id });
        entries = entries.filter((x) => x !== h);
        renderHistory();
      })
    );
    row.append(info, actions);
    return row;
  }

  function renderHistory() {
    const q = $("#history-search").value.trim().toLowerCase();
    const found = q ? entries.filter((h) => `${h.title} ${h.site}`.toLowerCase().includes(q)) : entries;
    const list = $("#history-list");
    list.replaceChildren(...found.slice(0, limit).map(historyRow));
    if (found.length > limit) {
      list.append(
        button("Ver más", "", () => {
          limit += PAGE_SIZE;
          renderHistory();
        })
      );
    }
    if (!found.length) {
      const p = document.createElement("p");
      p.className = "none";
      p.textContent = entries.length ? "Nada coincide con la búsqueda." : "Aquí aparecerán los videos que descargues.";
      list.append(p);
    }
    $("#history-clear").hidden = !entries.length;
  }
  $("#history-search").addEventListener("input", () => {
    limit = PAGE_SIZE;
    renderHistory();
  });

  // Emptying asks for a second click.
  const clear = $("#history-clear");
  let sure = false;
  function resetClear() {
    sure = false;
    clear.textContent = "Vaciar";
  }
  clear.addEventListener("click", async () => {
    if (!sure) {
      sure = true;
      clear.textContent = "Sí, vaciar";
      note("Se borra la lista, no los archivos.");
      return;
    }
    await send({ type: "clearHistory" });
    loadHistory();
  });

  // ---------- Settings ----------

  function showDestination() {
    const parts = ["Descargas", cleanFolder($("#folder").value), $("#by-site").checked && "youtube.com"];
    $("#destination").textContent = parts.filter(Boolean).join("/");
    $("#settings-status").textContent = "";
  }

  function fill(s) {
    $("#folder").value = s.folder;
    $("#by-site").checked = s.bySite;
    $("#keep-history").checked = s.keepHistory;
    $("#sound").checked = s.sound;
    $("#parallel").value = s.parallel;
    showDestination();
  }
  const loadSettings = async () => fill(await send({ type: "settings" }));

  $("#try-sound").addEventListener("click", () => playSound("done"));
  $("#view-settings").addEventListener("input", showDestination);
  $("#view-settings").addEventListener("submit", async (e) => {
    e.preventDefault();
    const settings = { folder: $("#folder").value, bySite: $("#by-site").checked, keepHistory: $("#keep-history").checked, sound: $("#sound").checked, parallel: Number($("#parallel").value) };
    fill(await send({ type: "saveSettings", settings }));
    $("#settings-status").textContent = "Guardado ✓";
  });
}
