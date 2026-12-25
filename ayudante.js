const HELPER = "com.falcon.videodl";
const result = document.querySelector("#result");
document.querySelector("#check").addEventListener("click", async () => {
  result.textContent = "Comprobando…";
  try {
    const r = await chrome.runtime.sendNativeMessage(HELPER, { type: "ping" });
    result.textContent = `✓ Conectado. yt-dlp ${r.ytdlp || "?"}, ffmpeg ${r.ffmpeg ? "sí" : "no"}, Deno ${r.deno ? "sí" : "no"}. Descargas en ${r.downloads}.`;
    result.style.color = "var(--ok)";
  } catch (e) {
    result.textContent = `No se encontró el ayudante (${e.message}).`;
    result.style.color = "var(--warn)";
  }
});
document.querySelector("#update").addEventListener("click", async () => {
  const out = document.querySelector("#uresult");
  out.textContent = " Actualizando…";
  try {
    const r = await chrome.runtime.sendNativeMessage(HELPER, { type: "update" });
    out.textContent = " " + (r.output || "Hecho.").split("\n").pop();
  } catch (e) {
    out.textContent = ` Error: ${e.message}`;
  }
});
