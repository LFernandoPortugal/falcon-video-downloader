# Compilar offscreen.js

`offscreen.js` es `src/offscreen.src.js` (con `src/dash.js`, `src/live.js`, `src/net.js`, `src/gaps.js` y `src/parts.js`) empaquetado con la librería Mediabunny (licencia MPL-2.0, ver [TERCEROS.md](../TERCEROS.md)),
que lee HLS y DASH, descifra AES-128 y une los fragmentos en un MP4 sin volver a codificar.
El resto de los archivos no necesita compilación.

Con [Node.js](https://nodejs.org) instalado, desde la raíz del repositorio:

```
npm ci
npm run build
```

Las versiones están fijadas en `package-lock.json`, así que el resultado es idéntico al `offscreen.js` del repositorio.
