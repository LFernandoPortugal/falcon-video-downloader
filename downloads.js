// The popup's Descargas view: every download, from any tab, in the order it runs.

const $ = (s) => document.querySelector(s);

export function setupDownloads(send, refresh, showProgress) {
  const rows = new Map(); // entry id -> { el, sig, ... }, updated in place so that a click is never lost

  function button(text, title, run) {
    const b = document.createElement("button");
    b.className = "ghost";
    b.textContent = text;
    b.title = title;
    b.addEventListener("click", async () => {
      const res = await run();
      $("#downloads-status").textContent = res?.error || "";
      refresh();
    });
    return b;
  }

  function actionsFor(d) {
    if (d.state !== "ended") {
      if (/^(Deteniendo|Guardando)/.test(d.text) && d.live) return [];
      const [text, title] = d.live ? ["■", "Detener y guardar la grabación"] : ["✕", d.state === "queued" ? "Quitar de la cola" : "Cancelar"];
      return [button(text, title, () => send({ type: "cancel", key: d.key }))];
    }
    const out = [];
    if (d.file) out.push(button("Carpeta", "Mostrar en la carpeta", () => send({ type: "showDownload", id: d.id })));
    if (d.cut) {
      out.push(button("Continuar", "Seguir desde donde se cortó", () => send({ type: "resume", id: d.cut })));
      out.push(button("✕", "Descartar: borra lo ya descargado", () => send({ type: "removeDownload", id: d.id, cut: d.cut })));
      return out;
    }
    if (d.text.startsWith("Error")) out.push(button("Reintentar", "Volver a intentar la descarga", () => send({ type: "retryDownload", id: d.id })));
    out.push(button("✕", "Quitar de la lista (no borra el archivo)", () => send({ type: "removeDownload", id: d.id })));
    return out;
  }

  function newRow(d) {
    const part = (cls) => Object.assign(document.createElement("div"), { className: cls });
    const row = { el: part("item"), text: part("progress"), actions: part("actions"), bar: part("bar"), fill: document.createElement("div") };
    const info = part("info"), name = part("name"), source = part("source");
    name.textContent = name.title = d.title || "Video";
    source.textContent = [d.site, d.detail].filter(Boolean).join(" · ");
    info.append(name, source, row.text);
    row.bar.append(row.fill);
    row.el.append(info, row.actions, row.bar);
    return row;
  }

  function fill(row, d) {
    const buttons = `${d.state} ${d.text.startsWith("Error")} ${d.file} ${d.cut} ${/^(Deteniendo|Guardando)/.test(d.text)}`;
    if (row.buttons !== buttons) {
      row.buttons = buttons;
      row.actions.replaceChildren(...actionsFor(d));
    }
    if (row.shown !== d.text) {
      row.shown = d.text;
      showProgress(row.text, d.text, false, d.key);
      const percent = /(\d+)%/.exec(d.text)?.[1];
      row.bar.hidden = d.state !== "active" || percent == null;
      row.fill.style.width = `${percent || 0}%`;
    }
    row.text.classList.toggle("waiting", d.state === "queued" || (!!d.cut && !d.text.startsWith("Error")));
  }

  $("#downloads-clear").addEventListener("click", async () => {
    await send({ type: "clearDownloads" });
    refresh();
  });

  return {
    update(list) {
      const ids = new Set(list.map((d) => d.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        row.el.remove();
        rows.delete(id);
      }
      for (const d of list) {
        if (!rows.has(d.id)) {
          rows.set(d.id, newRow(d));
          $("#downloads-list").append(rows.get(d.id).el);
        }
        fill(rows.get(d.id), d);
      }
      const pending = list.filter((d) => d.state !== "ended" || d.cut).length; // waiting for Chrome or for the user
      $("#downloads-count").textContent = pending || "";
      $("#downloads-none").hidden = list.length > 0;
      $("#downloads-clear").hidden = pending === list.length;
    },
  };
}
