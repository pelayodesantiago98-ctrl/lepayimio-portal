# Portal de lepayimio

Pantalla de inicio de `lepayimio.es`: un índice de los servicios propios con
aspecto de escritorio de móvil — fondo, reloj, rejilla de iconos y dock.

Node/Express sin motor de plantillas: el HTML se arma en `server.js` y el
aspecto vive entero en `public/styles.css`.

<p align="center"><img src="assets/screenshots/inicio.jpg" width="850" alt="Pantalla de inicio"></p>

El fondo es agua de verdad: un shader que refracta la foto siguiendo la
**pendiente** de las olas —no un dibujo de ondas encima— con reflejo especular
sobre la normal de la superficie. Cada toque levanta dos trenes, uno largo y
otro corto, que se abren en abanico porque en agua honda las ondas largas
corren más que las cortas; el corto se apaga antes, como hace la viscosidad con
las ondas pequeñas.

Kirbo flota encima y se comporta como un disco de air hockey: quieto donde lo
dejes, meciéndose con el oleaje, hasta que el ratón lo golpea. Sale con la
fuerza del golpe —de 55 px/s con un roce a 1.462 con un manotazo—, va frenando
y rebota en los bordes. Pasa por debajo de los iconos, del reloj y del dock.

Nada de esto se enciende sin WebGL, sin la imagen de fondo o con
`prefers-reduced-motion`: entonces queda el degradado de siempre y la página
funciona igual.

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

## Licencia

Este proyecto se distribuye bajo la **GNU General Public License v3.0**. El texto
completo está en [LICENSE](LICENSE).

    Portal de lepayimio — pantalla de inicio de los servicios propios
    Copyright (C) 2026 Lepayo (@pelayodesantiago98-ctrl)

    Este programa es software libre: puedes redistribuirlo y/o modificarlo
    bajo los términos de la GNU General Public License, en su versión 3,
    tal y como la publica la Free Software Foundation.

    Se distribuye con la esperanza de que resulte útil, pero SIN NINGUNA
    GARANTÍA; ni siquiera la garantía implícita de COMERCIABILIDAD o
    IDONEIDAD PARA UN PROPÓSITO PARTICULAR. Consulta la GNU General Public
    License para más detalles.

    Deberías haber recibido una copia de la GNU General Public License junto
    a este programa. Si no es así, mírala en <https://www.gnu.org/licenses/>.

Qué significa en la práctica: puedes usarlo, estudiarlo, modificarlo y
redistribuirlo; si distribuyes una versión modificada, tienes que publicar su
código con esta misma licencia.
