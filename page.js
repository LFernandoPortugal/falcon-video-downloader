// Content script (every frame): tells the service worker which video was right-clicked,
// and shows the progress of a right-click download on the page itself.

(() => {
  // ---------- Which video was right-clicked ----------

  let clicked = null; // <video> or <audio> under the last right click

  // Media elements of the page, including those inside open shadow roots of custom elements.
  function mediaElements(root = document) {
    const found = [...root.querySelectorAll("video, audio")];
    for (const el of root.querySelectorAll("*")) {
      if (el.localName.includes("-") && el.shadowRoot) found.push(...mediaElements(el.shadowRoot));
    }
    return found;
  }

  function area(el) {
    const r = el.getBoundingClientRect();
    return r.width * r.height;
  }

  // Players often cover the <video> with their own layers, so look by position, not by event target.
  window.addEventListener(
    "contextmenu",
    (e) => {
      const { clientX: x, clientY: y } = e;
      const under = mediaElements().filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width && r.height && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom && el.checkVisibility({ visibilityProperty: true });
      });
      const stack = document.elementsFromPoint(x, y);
      clicked = stack.find((el) => under.includes(el)) || under.at(-1) || null;
    },
    true
  );

  // Right click outside any video: the one that is playing, or else the largest visible one.
  function mainVideo() {
    const videos = mediaElements().filter((el) => el.localName === "video" && area(el) > 0 && el.readyState > 0);
    const playing = videos.filter((v) => !v.paused && !v.ended);
    return (playing.length ? playing : videos).sort((a, b) => area(b) - area(a))[0] || null;
  }

  function describe() {
    const atPoint = !!clicked?.isConnected;
    const el = atPoint ? clicked : mainVideo();
    if (!el) return null;
    return {
      atPoint,
      audio: el.localName === "audio",
      src: el.currentSrc || el.src || "",
      live: el.duration === Infinity,
      duration: Number.isFinite(el.duration) ? el.duration : null,
      aspect: el.videoWidth && el.videoHeight ? el.videoWidth / el.videoHeight : null,
    };
  }

  // ---------- Notice on the page ----------

  const STYLE = `
    :host { all: initial !important; position: fixed !important; inset: auto 16px 16px auto !important; margin: 0 !important;
      border: 0 !important; padding: 0 !important; background: none !important; z-index: 2147483647 !important; }
    div { display: flex; align-items: center; gap: 10px; box-sizing: border-box; max-width: 340px; padding: 10px 12px; border-radius: 10px;
      background: #202127; color: #ecedf0; border: 1px solid #3a3c45; border-left: 4px solid #f0662a;
      box-shadow: 0 6px 24px rgb(0 0 0 / 40%); font: 13px/1.4 "Segoe UI", system-ui, sans-serif; }
    div.ok { border-left-color: #3fb67a; } div.err { border-left-color: #d9a23a; }
    span { flex: 1; overflow-wrap: anywhere; }
    button { all: unset; cursor: pointer; padding: 4px 8px; border-radius: 6px; color: #9a9ca6; font-weight: 600; white-space: nowrap; }
    button:hover, button:focus-visible { background: #3a3c45; color: #ecedf0; }`;
  let toast = null; // { host, box, text, button }
  let hideTimer = null;

  function buildToast() {
    const host = document.createElement("falcon-dl-notice");
    const root = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet(); // not blocked by the page's CSP
    sheet.replaceSync(STYLE);
    root.adoptedStyleSheets = [sheet];
    const box = document.createElement("div");
    box.setAttribute("role", "status");
    const text = document.createElement("span");
    const button = document.createElement("button");
    button.type = "button";
    box.append(text, button);
    root.append(box);
    host.popover = "manual"; // top layer: visible over full-screen players
    return { host, box, text, button };
  }

  function hideToast() {
    clearTimeout(hideTimer);
    toast?.host.remove();
    toast = null;
  }

  // { text, state: "busy" | "ok" | "err", cancel: { key, label, type } | null }. The button sends "cancel" unless it has another type.
  function showToast(msg) {
    clearTimeout(hideTimer);
    toast ??= buildToast();
    if (!toast.host.isConnected) (document.body || document.documentElement).append(toast.host);
    if (!toast.host.matches(":popover-open")) toast.host.showPopover();
    toast.box.className = msg.state;
    toast.text.textContent = msg.text;
    toast.button.textContent = msg.cancel ? msg.cancel.label : "✕";
    toast.button.title = msg.cancel ? "" : "Cerrar";
    toast.button.onclick = (e) => {
      if (!e.isTrusted) return;
      if (msg.cancel) chrome.runtime.sendMessage({ type: msg.cancel.type || "cancel", key: msg.cancel.key }).catch(() => {});
      else hideToast();
    };
    if (msg.state !== "busy") hideTimer = setTimeout(hideToast, msg.state === "err" ? 10000 : 5000);
  }

  // ---------- Segments the server only gives to the page ----------

  async function fetchFile(url, range) {
    const res = await fetch(url, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(50000) });
    if (!res.ok) return { status: res.status };
    const reader = new FileReader();
    const done = new Promise((resolve, reject) => ((reader.onload = resolve), (reader.onerror = reject)));
    reader.readAsDataURL(await res.blob());
    await done;
    return { data: reader.result.slice(reader.result.indexOf(",") + 1) };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === "fetchFile") {
      fetchFile(msg.url, msg.range).then(reply, () => reply(null));
      return true;
    }
    if (msg.type === "clickedVideo") reply(describe());
    else if (msg.type === "notice") {
      if (msg.text) showToast(msg);
      else hideToast();
      reply(true);
    }
  });
})();
