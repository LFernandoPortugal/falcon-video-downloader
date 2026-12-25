# Falcon Video Downloader

Extensión de Chrome, libre y de código abierto, que detecta los videos de la página que estás viendo y los descarga con un clic. Sin cuentas, sin límites y sin telemetría.

## Qué hace

- Detecta archivos de video y audio (MP4, WebM, MKV, MOV, MP3, M4A y más), HLS (`.m3u8`) y DASH (`.mpd`).
- Muestra la duración y la resolución, y une las calidades de un mismo video en una fila.
- Descarga HLS y lo une en un MP4 dentro del navegador, también con cifrado AES-128.
- Con el [ayudante opcional para Windows](#ayudante-para-windows-opcional): YouTube y miles de sitios más, DASH, solo audio en MP3 y grabación de transmisiones en vivo.

No descarga videos protegidos con DRM (Netflix, Disney+ y similares).

## Instalar

1. Descarga la [última versión en zip](https://github.com/LFernandoPortugal/falcon-video-downloader/archive/refs/heads/main.zip) y descomprímela en una carpeta que no vayas a borrar.
2. En Chrome abre `chrome://extensions` y activa **Modo de desarrollador** (arriba a la derecha).
3. Pulsa **Cargar descomprimida** y elige la carpeta que contiene `manifest.json`.
4. Fija el icono naranja en la barra con el botón de la pieza de rompecabezas.

Para actualizar, reemplaza los archivos de la carpeta y pulsa el botón de recargar (↻) de la extensión en `chrome://extensions`.

## Usar

1. Abre una página y **reproduce el video** unos segundos.
2. El icono muestra cuántos videos encontró.
3. Abre la ventana y pulsa **Descargar**. El menú ⋯ tiene **Guardar como…** y **Copiar enlace**.

## Ayudante para Windows (opcional)

Abre la subcarpeta `ayudante` y haz doble clic en `Instalar ayudante.bat`. Descarga [yt-dlp](https://github.com/yt-dlp/yt-dlp), ffmpeg y Deno (unos 200 MB) en `%LOCALAPPDATA%\FalconDL`, sin permisos de administrador. Para quitarlo, usa `Desinstalar ayudante.bat`.

## Permisos y privacidad

La extensión pide acceso a todos los sitios porque busca videos en cualquier página que abras. Lo que detecta se queda en tu navegador: no hay servidor propio ni se envían datos a terceros.

## Desarrollo

Es JavaScript sin framework. Solo `offscreen.js` se compila; los pasos están en [src/COMPILAR.md](src/COMPILAR.md).

| Archivo | Función |
|---|---|
| `background.js` | Detecta los videos y coordina las descargas |
| `popup.html`, `popup.js`, `popup.css` | Ventana de la extensión |
| `src/offscreen.src.js` | Lee los videos y une HLS en MP4 |
| `ayudante/` | Ayudante opcional para Windows |

Los errores y las ideas son bienvenidos en [Issues](https://github.com/LFernandoPortugal/falcon-video-downloader/issues).

## Uso responsable

Descarga solo contenido propio, de libre uso o para el que tengas permiso, y respeta las condiciones de cada sitio.

## Licencia

[MIT](LICENSE). Incluye Mediabunny, con licencia MPL-2.0; ver [TERCEROS.md](TERCEROS.md).
