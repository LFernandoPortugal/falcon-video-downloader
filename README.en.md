<p align="center">
  <img src="docs/banner-en.webp" alt="Falcon Video Downloader: download the videos on the page you are watching, in one click" width="100%" />
</p>

<p align="center">
  <a href="README.md">Español</a> · <b>English</b>
</p>

# Falcon Video Downloader

A free, open source Chrome extension that finds the videos on the page you are watching and downloads them in one click. No accounts, no limits, no telemetry.

**[Download the zip](https://github.com/LFernandoPortugal/falcon-video-downloader/archive/refs/heads/main.zip)** · [How to install it](#install) · [How to use it](#use)

![The extension's window over a page with a video: it lists three files with their duration, resolution and a download button](docs/captura.webp)

> The extension's interface is in Spanish for now. This page gives the name of each button with its meaning.

## What it does

- Detects video and audio files (MP4, WebM, MKV, MOV, MP3, M4A and more), HLS (`.m3u8`) and DASH (`.mpd`).
- Downloads with a **right click** on a video, without opening the window.
- Shows the duration and resolution, and groups the qualities of one video in a single row.
- Downloads HLS and DASH in the quality you choose and joins them into an MP4 inside the browser, without re-encoding, fetching several segments at once. HLS with AES-128 encryption works too.
- Records live streams (HLS): press **Grabar** (Record), then ■ to stop and save.
- If an HLS or DASH download is cut, because the server failed or you closed Chrome, press **Continuar** (Continue) and it goes on from where it was.
- Remembers what you downloaded: it tells you when a video is a repeat and takes you to the file from **Historial** (History).
- Saves everything in a folder inside Downloads (`Falcon`, or the one you choose in **Ajustes**, Settings), with one subfolder per site if you like.
- Plays a sound when a download finishes, even if you are in another tab or window. You can turn it off in **Ajustes** (Settings).

All of that works without installing anything else. Only YouTube, other sites that need yt-dlp, and MP3 audio extraction require the [optional Windows helper](#windows-helper-optional).

| Download in the quality you choose | Record live streams |
|:---:|:---:|
| <img src="docs/descarga.webp" alt="An HLS video downloading at 1080p, 38% done" width="400" /> | <img src="docs/en-vivo.webp" alt="A live stream being recorded, with the button to stop and save" width="400" /> |

It does not download DRM-protected videos (Netflix, Disney+ and similar).

## Install

1. Download the [latest version as a zip](https://github.com/LFernandoPortugal/falcon-video-downloader/archive/refs/heads/main.zip) and extract it to a folder you will keep.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.
4. Pin the orange icon to the toolbar with the puzzle piece button.

### Update

When there is a new version, the icon shows an arrow (↑) and the window shows a notice. Press **Actualizar** (Update) and follow the steps: download the zip, replace the files in the folder and reload. Press ✕ to stop seeing the notice for that version.

Versions 0.4.0 and earlier do not show the notice. If you have one of those, replace the files and press the extension's reload button (↻) in `chrome://extensions`.

## Use

1. Open a page and **play the video** for a few seconds.
2. The icon shows how many videos it found.
3. Open the window and press **Descargar** (Download). The ⋯ menu has **Guardar como…** (Save as…) and **Copiar enlace** (Copy link).

### Several downloads

The **Descargas** (Downloads) tab of the window lists them all, whatever tab they came from, with their progress and a button to cancel each one. They download one at a time and the rest wait in a queue; in **Ajustes** (Settings) you can raise it to 2 or 3 at once. You can add a video and move on to another page. For some sites, keep a page of the same site open, because the server only gives the video to its own pages. If you close Chrome or reload the extension, the videos waiting in the queue are lost; the one being downloaded stays in the list with the **Continuar** (Continue) button, if it is HLS or DASH.

### With a right click

Right-click the video, or a link to a video, and choose **Descargar con Falcon** (Download with Falcon). It downloads the best quality, and a notice on the page shows the progress. If there are several videos and it is not clear which one you want, the window opens so you can choose.

On YouTube (with the helper), the first right click on the player opens YouTube's own menu: right-click **again** to get Chrome's. On thumbnails, once is enough.

## Windows helper (optional)

You only need it for **YouTube**, for other sites that yt-dlp reads from the page address, and to **extract audio as MP3**. It is also a fallback if a DASH video or a live stream fails in the browser.

Open the `ayudante` subfolder and double-click `Instalar ayudante.bat`. It downloads [yt-dlp](https://github.com/yt-dlp/yt-dlp), ffmpeg and Deno (about 200 MB) to `%LOCALAPPDATA%\FalconDL`, without administrator rights. If you installed it before version 0.7.0, run the installer again so it uses the folder chosen in **Ajustes** (Settings). To remove it, use `Desinstalar ayudante.bat`.

yt-dlp keeps itself up to date: the extension asks it to look for a new version once a day and when a video fails. It is downloaded from the official releases on GitHub.

## Permissions and privacy

The extension asks for access to all sites because it looks for videos on any page you open. What it detects stays in your browser: there is no server of ours, and no data about what you watch is sent. The download history is also kept only there; you can empty it or turn it off, and it leaves out incognito windows. What a cut download already has is kept for up to 7 days so it can go on, without cookies, and deleted when it finishes or you cancel or discard it.

Once a day, the extension reads this repository's `manifest.json` on GitHub to check for a new version. It is a normal read of a public file: GitHub sees your IP address, as with any visit.

## Development

It is JavaScript with no framework. Only `offscreen.js` is compiled; the steps are in [src/COMPILAR.md](src/COMPILAR.md) (in Spanish).

| File | Purpose |
|---|---|
| `background.js` | Detects videos and coordinates downloads |
| `page.js` | On the page: which video was right-clicked, and the progress notice |
| `library.js` | Download history and destination folder |
| `queue.js`, `downloads.js` | The queue and the Descargas tab |
| `resume.js` | Remembers cut downloads so they can go on |
| `sound.js` | Sounds when a download ends |
| `ytdlp.js` | Keeps the helper's yt-dlp up to date |
| `popup.html`, `popup.js`, `views.js`, `format.js`, `popup.css` | The extension's window |
| `update.js`, `actualizar.html`, `actualizar.js` | New version notice and update steps |
| `src/offscreen.src.js` | Reads the videos and joins HLS into MP4 |
| `src/dash.js`, `src/live.js` | Downloads DASH and records live streams |
| `src/net.js` | Retries when the server fails briefly |
| `src/parts.js` | Keeps the segments already downloaded until the video is complete |
| `src/gaps.js` | Downloads HLS segments, pausing when the server fails, and finishes even if one is missing |
| `ayudante/` | Optional Windows helper |

Bug reports and ideas are welcome in [Issues](https://github.com/LFernandoPortugal/falcon-video-downloader/issues), in Spanish or English.

## Responsible use

Only download content that is yours, free to use, or that you have permission for, and respect each site's terms.

## License

[MIT](LICENSE). Includes Mediabunny, under the MPL-2.0 license; see [TERCEROS.md](TERCEROS.md) (in Spanish).
