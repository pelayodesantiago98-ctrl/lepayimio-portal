# Portal de lepayimio

Pantalla de inicio de `lepayimio.es`: un índice de los servicios propios con
aspecto de escritorio de móvil — fondo, reloj, rejilla de iconos y dock.

Node/Express sin motor de plantillas: el HTML se arma en `server.js` y el
aspecto vive entero en `public/styles.css`.

<p align="center"><img src="assets/screenshots/inicio.jpg" width="850" alt="Pantalla de inicio"></p>

## Qué hay dentro

| Fichero | Para qué |
|---|---|
| `server.js` | Servidor, montaje del HTML, paleta de colores e iconos |
| `auth.js` | Sesión firmada y emisión del SSO que comparten las demás apps |
| `usuario.js` | Cuentas del portal |
| `clima.js` | Widget del tiempo (Open-Meteo, sin clave) |
| `propagar.js` | Reparte la sesión a los subdominios |
| `public/styles.css` | Todo el aspecto: iconos, dock, animaciones |
| `data/entries.json` | Las entradas de la rejilla. Se relee en cada petición |

## Puesta en marcha

```bash
npm install
cp data/entries.example.json data/entries.json
node server.js          # escucha en 127.0.0.1:3000
```

Detrás va nginx con TLS. La configuración del servidor (vhost, unit de systemd,
certificados) vive aparte, en el repositorio de infraestructura.

## Entradas

Cada entrada de `data/entries.json` acepta:

```json
{
  "title": "L-notes",
  "etiqueta": "Notas",
  "description": "Vault de notas personal.",
  "url": "https://l-notes.lepayimio.es",
  "imagen": "grimorio.webp",
  "icon": "notas",
  "color": "cuero",
  "dock": false
}
```

`icon` elige uno de los trazados de `server.js`; `imagen` lo sustituye por un
PNG o WebP de `public/iconos/`. `color` es una de las parejas de la paleta, que
es el degradado del icono. Con `dock: true` la entrada baja al dock.

El fichero se relee en cada petición: añadir una entrada no necesita reinicio.

## Datos que no están aquí

Las cuentas (`data/usuarios.json`), los ajustes, el fondo y las fotos del
widget quedan fuera del repositorio a propósito: son datos, no código.
