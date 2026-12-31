<p align="center">
  <img src="docs/banner-es.webp" alt="Falcon Video Downloader: descarga los videos de la página que estás viendo, con un clic" width="100%" />
</p>

<p align="center">
  <b>Español</b> · <a href="README.en.md">English</a>
</p>

# Falcon Video Downloader

Extensión de Chrome, libre y de código abierto, que detecta los videos de la página que estás viendo y los descarga con un clic. Sin cuentas, sin límites y sin telemetría.

**[Descargar el zip](https://github.com/LFernandoPortugal/falcon-video-downloader/archive/refs/heads/main.zip)** · [Cómo instalarla](#instalar) · [Cómo usarla](#usar)

![Ventana de la extensión sobre una página con un video: muestra tres archivos con su duración, su resolución y el botón Descargar](docs/captura.webp)

## Qué hace

- Detecta archivos de video y audio (MP4, WebM, MKV, MOV, MP3, M4A y más), HLS (`.m3u8`) y DASH (`.mpd`).
- Descarga con **clic derecho** sobre un video, sin abrir la ventana.
- Muestra la duración y la resolución, y une las calidades de un mismo video en una fila.
- Descarga HLS y DASH en la calidad que elijas y los une en un MP4 dentro del navegador, sin recodificar, con varios fragmentos a la vez. También HLS con cifrado AES-128.
- Graba transmisiones en vivo (HLS): pulsa **Grabar** y luego ■ para detener y guardar.
- Si una descarga HLS o DASH se corta, porque falló el servidor o cerraste Chrome, pulsa **Continuar** y sigue desde donde quedó.
- Recuerda lo que ya bajaste: te avisa si un video se repite y te lleva al archivo desde **Historial**.
- Guarda todo en una carpeta dentro de Descargas (`Falcon`, o la que elijas en **Ajustes**), con una subcarpeta por sitio si quieres.
- Suena cuando termina una descarga, aunque estés en otra pestaña o ventana. Puedes quitarlo en **Ajustes**.

Todo eso funciona sin instalar nada más. Solo YouTube, otros sitios que necesitan yt-dlp y el audio en MP3 requieren el [ayudante opcional para Windows](#ayudante-para-windows-opcional).

| Descarga en la calidad que elijas | Graba transmisiones en vivo |
|:---:|:---:|
| <img src="docs/descarga.webp" alt="Descarga de un video HLS a 1080p, al 38 %" width="400" /> | <img src="docs/en-vivo.webp" alt="Grabación de una transmisión en vivo, con el botón para detener y guardar" width="400" /> |

No descarga videos protegidos con DRM (Netflix, Disney+ y similares).

## Instalar

1. Descarga la [última versión en zip](https://github.com/LFernandoPortugal/falcon-video-downloader/archive/refs/heads/main.zip) y descomprímela en una carpeta que no vayas a borrar.
2. En Chrome abre `chrome://extensions` y activa **Modo de desarrollador** (arriba a la derecha).
3. Pulsa **Cargar descomprimida** y elige la carpeta que contiene `manifest.json`.
4. Fija el icono naranja en la barra con el botón de la pieza de rompecabezas.

### Actualizar

Cuando hay una versión nueva, el icono muestra una flecha (↑) y la ventana un aviso. Pulsa **Actualizar** y sigue los pasos: descargar el zip, reemplazar los archivos de la carpeta y recargar. Con ✕ dejas de ver el aviso de esa versión.

Si tienes la 0.4.0 o una anterior, que todavía no avisan, reemplaza los archivos y pulsa el botón de recargar (↻) de la extensión en `chrome://extensions`.

## Usar

1. Abre una página y **reproduce el video** unos segundos.
2. El icono muestra cuántos videos encontró.
3. Abre la ventana y pulsa **Descargar**. El menú ⋯ tiene **Guardar como…** y **Copiar enlace**.

### Varias descargas

La pestaña **Descargas** de la ventana reúne todas, vengan de la pestaña que vengan, con su avance y un botón para cancelar cada una. Se descargan de una en una y las demás esperan en la cola; en **Ajustes** puedes subirlo a 2 o 3 a la vez. Puedes añadir un video y pasar a otra página. En algunos sitios conviene dejar abierta alguna página del mismo sitio, porque el servidor solo entrega el video a sus propias páginas. Si cierras Chrome o recargas la extensión, los videos que esperaban en la cola se pierden; el que se estaba bajando queda en la lista con el botón **Continuar**, si es HLS o DASH.

### Con clic derecho

Haz clic derecho sobre el video, o sobre un enlace a un video, y elige **Descargar con Falcon**. Baja en la mejor calidad y un aviso en la página muestra el avance. Si hay varios videos y no está claro cuál es, se abre la ventana para que elijas.

En YouTube (con el ayudante), el primer clic derecho sobre el reproductor abre el menú de YouTube: haz clic derecho **otra vez** para ver el de Chrome. En las miniaturas basta con uno.

## Ayudante para Windows (opcional)

Solo hace falta para **YouTube**, para otros sitios que yt-dlp entiende desde la dirección de la página y para **sacar el audio en MP3**. También sirve de respaldo si un DASH o un directo falla en el navegador.

Abre la subcarpeta `ayudante` y haz doble clic en `Instalar ayudante.bat`. Descarga [yt-dlp](https://github.com/yt-dlp/yt-dlp), ffmpeg y Deno (unos 200 MB) en `%LOCALAPPDATA%\FalconDL`, sin permisos de administrador. Si lo instalaste antes de la versión 0.7.0, ejecuta el instalador otra vez para que use la carpeta elegida en **Ajustes**. Para quitarlo, usa `Desinstalar ayudante.bat`.

yt-dlp se mantiene al día solo: la extensión le pide que busque una versión nueva una vez al día y cuando un video falla. Lo descarga de las versiones oficiales en GitHub.

## Permisos y privacidad

La extensión pide acceso a todos los sitios porque busca videos en cualquier página que abras. Lo que detecta se queda en tu navegador: no hay servidor propio ni se envían datos sobre lo que ves. El historial de descargas también se guarda solo ahí; puedes vaciarlo o desactivarlo, y no incluye las ventanas de incógnito. Lo ya bajado de una descarga cortada se guarda hasta 7 días para poder continuarla, sin cookies, y se borra al terminar, cancelar o descartar.

Una vez al día, la extensión lee el `manifest.json` de este repositorio en GitHub para saber si hay una versión nueva. Es una lectura normal de un archivo público: GitHub ve tu dirección IP, como en cualquier visita.

## Desarrollo

Es JavaScript sin framework. Solo `offscreen.js` se compila; los pasos están en [src/COMPILAR.md](src/COMPILAR.md).

| Archivo | Función |
|---|---|
| `background.js` | Detecta los videos y coordina las descargas |
| `page.js` | En la página: qué video recibió el clic derecho y el aviso de avance |
| `library.js` | Historial y carpeta de destino |
| `queue.js`, `downloads.js` | La cola y la pestaña Descargas |
| `resume.js` | Recuerda las descargas cortadas para poder continuarlas |
| `sound.js` | Sonidos al terminar una descarga |
| `ytdlp.js` | Mantiene al día el yt-dlp del ayudante |
| `popup.html`, `popup.js`, `views.js`, `format.js`, `popup.css` | Ventana de la extensión |
| `update.js`, `actualizar.html`, `actualizar.js` | Aviso de versión nueva y pasos para actualizar |
| `src/offscreen.src.js` | Lee los videos y une HLS en MP4 |
| `src/dash.js`, `src/live.js` | Descarga DASH y graba transmisiones en vivo |
| `src/net.js` | Reintenta cuando el servidor falla un momento |
| `src/parts.js` | Guarda los fragmentos ya bajados hasta que el video está completo |
| `src/gaps.js` | Baja los fragmentos HLS, varios a la vez, con pausas si el servidor falla, y termina aunque falte alguno |
| `ayudante/` | Ayudante opcional para Windows |

Los errores y las ideas son bienvenidos en [Issues](https://github.com/LFernandoPortugal/falcon-video-downloader/issues).

## Uso responsable

Descarga solo contenido propio, de libre uso o para el que tengas permiso, y respeta las condiciones de cada sitio.

## Licencia

[MIT](LICENSE). Incluye Mediabunny, con licencia MPL-2.0; ver [TERCEROS.md](TERCEROS.md).
