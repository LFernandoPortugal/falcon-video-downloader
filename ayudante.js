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
async function showLastCheck() {
  const { lastCheck } = (await chrome.runtime.sendMessage({ type: "ytdlpState" })) || {};
  if (lastCheck) document.querySelector("#last").textContent = `Última revisión: ${new Date(lastCheck).toLocaleString("es", { dateStyle: "medium", timeStyle: "short" })}.`;
}
document.querySelector("#update").addEventListener("click", async () => {
  const out = document.querySelector("#uresult");
  out.textContent = " Actualizando…";
  const r = await chrome.runtime.sendMessage({ type: "updateYtdlp" }).catch((e) => ({ error: e.message }));
  if (!r?.ok) out.textContent = ` Error: ${r?.error || "no se pudo actualizar"}`;
  else out.textContent = r.updated ? ` ✓ Actualizado a la versión ${r.updated}.` : ` ✓ Ya tienes la última versión (${r.version || "?"}).`;
  showLastCheck();
});
showLastCheck();
