import { availableUpdate, ZIP_URL } from "./update.js";

const $ = (s) => document.querySelector(s);
const update = await availableUpdate();
const { version } = chrome.runtime.getManifest();
const reloaded = new URLSearchParams(location.search).has("reloaded"); // opened again after step 3

function result(text, cls) {
  $("#result").hidden = false;
  $("#result").textContent = text;
  $("#result").className = cls;
}

$("#versions").textContent = update ? `Tienes la ${version} y ya está la ${update.latest}.` : `Tienes la ${version}.`;
$("#steps").hidden = !update;
if (!update) result("✓ La extensión está al día.", "ok");
else if (reloaded) result(`Sigue cargada la ${version}. Comprueba que pegaste los archivos en la carpeta correcta, junto al manifest.json anterior.`, "err");

$("#zip").addEventListener("click", () => chrome.downloads.download({ url: ZIP_URL }));
$("#reload").addEventListener("click", async () => {
  await chrome.storage.local.set({ showUpdateResult: true });
  chrome.runtime.reload(); // reads the files again from the folder
});
