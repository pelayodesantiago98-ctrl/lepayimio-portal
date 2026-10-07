'use strict';
/*
 * Índice de lepayimio.es.
 *
 * La pantalla de inicio de un móvil: fondo, reloj, una rejilla de iconos y un
 * dock abajo. Cada servicio del vault es una "app". Todo sale de
 * data/entries.json, así que añadir un sitio nuevo es añadir un objeto ahí y
 * recargar: ni tocar este fichero ni reiniciar el servicio.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');

const { tiempo } = require('./clima');
const auth = require('./auth');
const propagar = require('./propagar');
const terminal = require('./lib/terminal');

const app = express();

/* Parseo de cookies a mano: son cuatro líneas y evitan una dependencia más en
   un servicio que hasta ahora solo necesitaba express. */
function cookiesDe(req) {
  const out = {};
  for (const trozo of (req.headers.cookie || '').split(';')) {
    const i = trozo.indexOf('=');
    if (i > 0) {
      try { out[trozo.slice(0, i).trim()] = decodeURIComponent(trozo.slice(i + 1).trim()); }
      catch { /* cookie con codificación rota: se ignora */ }
    }
  }
  return out;
}

app.use((req, res, next) => { req.cookies = cookiesDe(req); next(); });
app.use(express.urlencoded({ extended: false, limit: '4kb' }));
/* Solo actúa sobre application/json, así que las imágenes que llegan por PUT
   con su propio tipo pasan de largo y se leen a mano. */
app.use(express.json({ limit: '8kb' }));
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ENTRIES_FILE = path.join(__dirname, 'data', 'entries.json');
const AJUSTES_FILE = path.join(__dirname, 'data', 'ajustes.json');
const FOTOS_DIR = path.join(__dirname, 'public', 'widget');

/*
 * Lo que se puede cambiar sin tocar código: el sitio del que dar el tiempo y
 * cada cuánto pasa la foto. Se relee por fecha, igual que las entradas, así que
 * editar el fichero basta para que cambie al recargar.
 */
const AJUSTES_POR_DEFECTO = {
  clima: { lugar: 'Madrid', lat: 40.4168, lon: -3.7038 },
  fotos: { segundos: 12 },
};

let cacheAjustes = null;

function cargarAjustes() {
  try {
    const mtime = fs.statSync(AJUSTES_FILE).mtimeMs;
    if (cacheAjustes && cacheAjustes.mtime === mtime) return cacheAjustes.ajustes;
    const leido = JSON.parse(fs.readFileSync(AJUSTES_FILE, 'utf8'));
    const ajustes = {
      clima: { ...AJUSTES_POR_DEFECTO.clima, ...(leido.clima || {}) },
      fotos: { ...AJUSTES_POR_DEFECTO.fotos, ...(leido.fotos || {}) },
    };
    cacheAjustes = { mtime, ajustes };
    return ajustes;
  } catch {
    return cacheAjustes ? cacheAjustes.ajustes : AJUSTES_POR_DEFECTO;
  }
}

/*
 * Las fotos del widget son las que haya en public/widget/. Se listan en cada
 * visita —son unas pocas entradas de directorio— para que añadir o quitar una
 * sea copiarla o borrarla, sin reiniciar ni tocar ninguna lista.
 */
const EXT_FOTO = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif']);

function listarFotos() {
  try {
    return fs.readdirSync(FOTOS_DIR)
      .filter((n) => !n.startsWith('.') && EXT_FOTO.has(path.extname(n).toLowerCase()))
      .sort()
      .map((n) => {
        const mtime = Math.floor(fs.statSync(path.join(FOTOS_DIR, n)).mtimeMs);
        return `/widget/${encodeURIComponent(n)}?v=${mtime}`;
      });
  } catch {
    return [];
  }
}

// Versión de los estáticos por fecha del fichero: permite cachearlos un año
// sin que un cambio de estilos se quede atrapado en el navegador.
function versionEstaticos() {
  try {
    return String(Math.floor(fs.statSync(path.join(__dirname, 'public', 'styles.css')).mtimeMs));
  } catch {
    return '0';
  }
}

/*
 * El fondo de pantalla es opcional: basta con dejar un fichero llamado "fondo"
 * en public/ y se usa. Si no hay ninguno, el CSS cae en su degradado, así que
 * la página nunca depende de que la imagen exista.
 *
 * Se mira en cada visita porque cuesta poco (unas pocas llamadas a stat) y
 * evita tener que reiniciar el servicio al cambiar de fondo.
 */
const FORMATOS_FONDO = ['avif', 'webp', 'jpg', 'jpeg', 'png'];

/*
 * Sobre un fondo oscuro los nombres van en blanco; sobre uno claro, en negro.
 * Elegirlo a mano significa acordarse de cambiarlo cada vez que se cambia el
 * fondo, y olvidarse deja la pantalla ilegible, así que se mide.
 *
 * ffprobe ya está instalado para Jellyfin y sabe dar el brillo medio de una
 * imagen (YAVG del filtro signalstats, de 0 a 255). Cuesta unos milisegundos y
 * solo se hace cuando el fichero cambia. Si falla —formato raro, ffprobe que
 * no está—, se asume oscuro, que es el caso que trae velo y siempre se lee.
 */
const FFPROBE = ['/usr/lib/jellyfin-ffmpeg/ffprobe', '/usr/bin/ffprobe'].find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
});

// Por encima de esto la imagen se considera clara. 255 es blanco puro; 140
// deja del lado oscuro los azules medios, que con texto blanco aún se leen.
const UMBRAL_CLARO = 140;

let cacheBrillo = null;

function esFondoClaro(ruta, mtime) {
  if (cacheBrillo && cacheBrillo.ruta === ruta && cacheBrillo.mtime === mtime) {
    return cacheBrillo.claro;
  }
  let claro = false;
  if (FFPROBE) {
    try {
      const salida = require('child_process').execFileSync(FFPROBE, [
        '-v', 'error',
        '-f', 'lavfi',
        '-i', `movie=${ruta},signalstats`,
        '-show_entries', 'frame_tags=lavfi.signalstats.YAVG',
        '-of', 'csv=p=0',
      ], { timeout: 5000 }).toString().trim().split('\n')[0];
      const yavg = parseFloat(salida);
      if (Number.isFinite(yavg)) claro = yavg > UMBRAL_CLARO;
    } catch (err) {
      console.error(`No he podido medir el brillo del fondo: ${err.message}`);
    }
  }
  cacheBrillo = { ruta, mtime, claro };
  return claro;
}

function buscarFondo(base) {
  for (const ext of FORMATOS_FONDO) {
    const f = path.join(__dirname, 'public', `${base}.${ext}`);
    try {
      const mtime = Math.floor(fs.statSync(f).mtimeMs);
      return { ruta: f, url: `/${base}.${ext}?v=${mtime}`, mtime };
    } catch { /* ese formato no está, se prueba el siguiente */ }
  }
  return null;
}

/*
 * Puede haber dos fondos: el normal y uno para pantallas verticales.
 *
 * Hace falta porque un recorte no siempre sirve para las dos formas. Con esta
 * imagen, el contenido ocupa una diagonal de proporción 1,31 y una pantalla de
 * móvil pide 0,46: no hay forma de recortarla en vertical sin partirla, así
 * que "fondo-movil" es una composición aparte. Si no existe, el vertical usa
 * el mismo de siempre y no pasa nada.
 */
function fondoDePantalla() {
  const normal = buscarFondo('fondo');
  if (!normal) return null;
  const movil = buscarFondo('fondo-movil');
  return {
    url: normal.url,
    movil: movil ? movil.url : null,
    // El tema lo decide el fondo principal: los dos salen de la misma imagen.
    claro: esFondoClaro(normal.ruta, normal.mtime),
  };
}

/* Fecha de un estático, para versionar su URL igual que la de la hoja de
   estilos. Si el fichero no está, se devuelve 0 y la imagen fallará a la vista
   en vez de tumbar la página. */
function versionDe(...partes) {
  try {
    return String(Math.floor(fs.statSync(path.join(__dirname, 'public', ...partes)).mtimeMs));
  } catch {
    return '0';
  }
}

const versionIcono = (nombre) => versionDe('iconos', nombre);
const versionPerfil = (nombre) => versionDe('perfil', nombre);

// Escapado mínimo: el contenido de entries.json acaba dentro del HTML.
const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);

/*
 * Los iconos van aquí y no en el JSON de datos: son dibujo, no contenido, y
 * meterlos en entries.json obligaría a pegar SVG a mano cada vez que se añade
 * un sitio. Cada entrada elige el suyo por nombre; si pide uno que no existe,
 * se lleva el genérico y la página no se rompe.
 *
 * Todos están dibujados sobre una caja de 24×24 y con `fill`, para que hereden
 * el color del icono sin más.
 */
const ICONOS = {
  /* Chispa: la de "se me ha ocurrido algo". Dos estrellas de cuatro puntas
     con los brazos hacia dentro, la grande y una pequena detras. */
  chispa: 'M10 1.5C10 6.6 6.6 10 1.5 10 6.6 10 10 13.4 10 18.5 10 13.4 13.4 10 18.5 10 13.4 10 10 6.6 10 1.5zM18.5 14.5c0 2.2-1.8 4-4 4 2.2 0 4 1.8 4 4 0-2.2 1.8-4 4-4-2.2 0-4-1.8-4-4z',
  /* Olla: tapa con pomo, cuerpo y dos asas. Sin vapor a proposito — a 24 px
     los trazos finos del vapor se emborronan y el icono deja de leerse. */
  olla: 'M12 3.2a1.3 1.3 0 110 2.6 1.3 1.3 0 010-2.6zM3 6.4h18v2.2H3V6.4zM5 9.8h14V18a2.5 2.5 0 01-2.5 2.5h-9A2.5 2.5 0 015 18V9.8zm14.4 1.2h1.8a1 1 0 010 2h-1.8v-2zm-14.8 0H2.8a1 1 0 000 2h1.8v-2z',
  pesa: 'M2 10.6h1.7v2.8H2zM4.5 8.4h2.7v7.2H4.5zM8 10.6h8v2.8H8zM16.8 8.4h2.7v7.2h-2.7zM20.3 10.6H22v2.8h-1.7z',
  tareas: 'M3.2 6.1 4.6 4.7 6 6.1 9.1 3l1.4 1.4L6 8.9zm8.8-1.1h9v2h-9zm-8.8 7.1 1.4-1.4L6 12.1 9.1 9l1.4 1.4L6 14.9zm8.8-1.1h9v2h-9zm-8.8 7.1 1.4-1.4L6 18.1 9.1 15l1.4 1.4L6 20.9zm8.8-1.1h9v2h-9z',
  notas: 'M6 2h9l5 5v15H6V2zm8 1.5V8h4.5L14 3.5zM8.5 11h7v1.6h-7V11zm0 3.4h7V16h-7v-1.6zm0 3.4h4.5v1.6H8.5v-1.6z',
  mando: 'M7.5 7h9a5.5 5.5 0 015.46 6.2l-.5 3.9A2.9 2.9 0 0118.6 19c-.9 0-1.7-.45-2.2-1.2L15.2 16H8.8l-1.2 1.8c-.5.75-1.3 1.2-2.2 1.2a2.9 2.9 0 01-2.86-2.9l-.5-3.9A5.5 5.5 0 017.5 7zm-.6 3v1.4H5.5v1.5h1.4V15h1.5v-2.1h1.4v-1.5H8.4V10H6.9zm8.35.6a1.05 1.05 0 100 2.1 1.05 1.05 0 000-2.1zm2.4 2.4a1.05 1.05 0 100 2.1 1.05 1.05 0 000-2.1z',
  cartas: 'M8.4 3.2l7.2 1.9a1.6 1.6 0 011.14 1.96l-3.1 11.6a1.6 1.6 0 01-1.96 1.14L4.5 17.9a1.6 1.6 0 01-1.14-1.96l3.1-11.6A1.6 1.6 0 018.4 3.2zm9.55 2.1l1.85.5A1.9 1.9 0 0121.15 8l-2.9 10.85a1.9 1.9 0 01-2.33 1.35l-.62-.17 2.65-9.9a3.1 3.1 0 00-2.2-3.8l.2-1.03z',
  claqueta: 'M3 8h18v11.5a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 19.5V8zm7 2.9v5.7l4.8-2.85L10 10.9zM3.4 6.4l2.9-.78.95 2.13-2.9.78-.95-2.13zm5.1-1.37l2.9-.78.95 2.13-2.9.78-.95-2.13zm5.1-1.37l2.9-.78.95 2.13-2.9.78-.95-2.13zm5.1-1.37l1.55-.42a1.5 1.5 0 011.84 1.06l.36 1.35-2.8.75-.95-2.74z',
  subir: 'M12 3l5.5 5.5h-3.6v6.2h-3.8V8.5H6.5L12 3zM4.5 16.4h15v3.1a1.5 1.5 0 01-1.5 1.5H6a1.5 1.5 0 01-1.5-1.5v-3.1z',
  /* El mismo dibujo que "subir" con la flecha girada: son la misma idea en los
     dos sentidos y conviene que se lean como pareja. */
  bajar: 'M12 15.2l-5.5-5.5h3.6V3.5h3.8v6.2h3.6L12 15.2zM4.5 16.4h15v3.1a1.5 1.5 0 01-1.5 1.5H6a1.5 1.5 0 01-1.5-1.5v-3.1z',
  carpeta: 'M3 5.5h6.2l1.8 2.1h10V19a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 19V5.5z',
  /* Terminal: un chevron `>` y un cursor (bloque) como en una shell. */
  terminal: 'M3.2 7.4 7.6 12 3.2 16.4 4.6 17.8l5.8-5.8-5.8-5.8zM13 17h8v2h-8z',
  /* Fotos: la montana y el sol dentro del marco, que es como se dibuja una
     galeria en todas partes desde hace treinta anos. */
  fotos: 'M3.5 4.5h17A1.5 1.5 0 0122 6v12a1.5 1.5 0 01-1.5 1.5h-17A1.5 1.5 0 012 18V6a1.5 1.5 0 011.5-1.5zm13 3.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6zM3.6 17.9h16.8v-2.3l-4.7-4.4-4.6 4.3-2.6-2.2-4.9 4.1v.5z',
  /* Documentos: una hoja con su esquina doblada y renglones. */
  documentos: 'M6.5 2h7.2L19 7.3V20a2 2 0 01-2 2H6.5a2 2 0 01-2-2V4a2 2 0 012-2zm6.6 1.6v4.2h4.1l-4.1-4.2zM7.6 11h8.8v1.6H7.6V11zm0 3.5h8.8v1.6H7.6v-1.6zm0 3.5h5.6v1.6H7.6V18z',
  /* Archivos: cajones apilados, que es lo que es: cosas guardadas por cajas. */
  agenda: 'M7.5 1.8h1.7V4H7.5V1.8zm7.3 0h1.7V4h-1.7V1.8zM4 4h3.5v1.4h1.7V4h5.6v1.4h1.7V4H20a2 2 0 012 2v13a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2zm-1.5 5.4V19a.5.5 0 00.5.5h16a.5.5 0 00.5-.5V9.4h-17zm4 2.2h2.4V14H6.5v-2.4zm4.3 0h2.4V14h-2.4v-2.4zm4.3 0h2.4V14h-2.4v-2.4zM6.5 15.6h2.4V18H6.5v-2.4zm4.3 0h2.4V18h-2.4v-2.4z',
  correo: 'M3 5.5h18a1.5 1.5 0 011.5 1.5v10a1.5 1.5 0 01-1.5 1.5H3A1.5 1.5 0 011.5 17V7A1.5 1.5 0 013 5.5zm.7 1.9l8.3 5.6 8.3-5.6H3.7z',
  archivos: 'M3.2 4.4h17.6a1.2 1.2 0 011.2 1.2v3.2a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 8.8V5.6a1.2 1.2 0 011.2-1.2zm6 1.9v1.8h5.6V6.3H9.2zM3.2 13.9h17.6a1.2 1.2 0 011.2 1.2v3.3a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 18.4v-3.3a1.2 1.2 0 011.2-1.2zm6 1.9v1.9h5.6v-1.9H9.2z',
};

/*
 * Paleta de los iconos. Dos tonos porque cada uno lleva un degradado, como en
 * un móvil: el plano se ve apagado al lado del resto de la pantalla.
 */
const COLORES = {
  ambar:   ['#ffd60a', '#ff9f0a'],
  violeta: ['#c06bff', '#7a5cf0'],
  carmin:  ['#ff5a7a', '#e6294b'],
  indigo:  ['#5aa9ff', '#4b5ce6'],
  cielo:   ['#54c9f5', '#0a84ff'],
  gris:    ['#a8adb8', '#767b86'],
  /* Cuero: sale de la propia imagen del grimorio. Su color medio es #584840 y
     sus tonos claros rondan el #b09070, así que el degradado va de ese cuero
     al marrón oscuro del lomo. Un icono con imagen encima necesita un fondo
     que la acompañe, no uno que compita con ella. */
  cuero:   ['#9c7f5e', '#453629'],
  /* Arcade: mismo criterio que el cuero, sacado de la propia imagen del
     joystick. Sus azules son el #464F94 de la base y el #02012B de la cruceta,
     asi que el degradado va de uno a otro. La base color crema del dibujo y la
     bola roja son lo que tiene que destacar, y sobre un azul oscuro destacan;
     el violeta que llevaba antes competia con ellas. */
  arcade:  ['#5a64ae', '#12143c'],
  /* Verde para los documentos: en la rejilla ya hay azul, violeta, carmin,
     cielo y ambar, y hacia falta algo que no se confundiera con ninguno. */
  hoja:    ['#5fd39a', '#1f7a52'],
  turquesa: ['#5de0d0', '#0e8f86'],
  menta: ['#7ef0c0', '#159c68'],
};

const iconoDe = (nombre) => ICONOS[nombre] || ICONOS.carpeta;
const colorDe = (nombre) => COLORES[nombre] || COLORES.gris;

/* Iconos del tiempo. Mismo criterio que los de las apps: caja de 24×24 y
   `fill`, para que hereden el color sin tener que tocarlos. */
const ICONOS_CLIMA = {
  sol: 'M12 17.4a5.4 5.4 0 110-10.8 5.4 5.4 0 010 10.8zM12 1.5l1.6 3.1h-3.2L12 1.5zm0 21l-1.6-3.1h3.2L12 22.5zM1.5 12l3.1-1.6v3.2L1.5 12zm21 0l-3.1 1.6v-3.2L22.5 12zM4.6 4.6l3.4.9-2.5 2.5-.9-3.4zm14.8 14.8l-3.4-.9 2.5-2.5.9 3.4zM19.4 4.6l-.9 3.4L16 5.5l3.4-.9zM4.6 19.4l.9-3.4 2.5 2.5-3.4.9z',
  luna: 'M20.5 14.7A9 9 0 019.3 3.5a9 9 0 1011.2 11.2z',
  'sol-nubes': 'M8.4 3.2l1.1 2.1 2.3-.4-.4 2.3 2.1 1.1-2.1 1.1.2 1.1a5.6 5.6 0 00-5-1.1L6.3 8.3 4.2 7.2l2.1-1.1-.4-2.3 2.3.4L8.4 3.2zm3.1 5.9a5 5 0 014.9 4.1 4 4 0 01-.6 7.9H7.2a4.4 4.4 0 01-.6-8.8 5 5 0 014.9-3.2z',
  nube: 'M7.4 19.5a4.9 4.9 0 01-.7-9.8 5.6 5.6 0 0110.8 1.2 4.3 4.3 0 01-.8 8.6H7.4z',
  lluvia: 'M7.4 15.9a4.9 4.9 0 01-.7-9.8 5.6 5.6 0 0110.8 1.2 4.3 4.3 0 01-.8 8.6H7.4zm1 1.9l1.5.8-1.4 2.7-1.5-.8 1.4-2.7zm4 0l1.5.8-1.4 2.7-1.5-.8 1.4-2.7zm4 0l1.5.8-1.4 2.7-1.5-.8 1.4-2.7z',
  nieve: 'M7.4 15.9a4.9 4.9 0 01-.7-9.8 5.6 5.6 0 0110.8 1.2 4.3 4.3 0 01-.8 8.6H7.4zm1.3 2.1a1.3 1.3 0 110 2.6 1.3 1.3 0 010-2.6zm4 0a1.3 1.3 0 110 2.6 1.3 1.3 0 010-2.6zm4 0a1.3 1.3 0 110 2.6 1.3 1.3 0 010-2.6z',
  tormenta: 'M7.4 15.4a4.9 4.9 0 01-.7-9.8 5.6 5.6 0 0110.8 1.2 4.3 4.3 0 01-.8 8.6H7.4zm5.6 1.1h2.6l-4.4 6 .9-4.1H9.5l3.5-5.3-.6 3.4z',
  niebla: 'M7.4 13.9a4.9 4.9 0 01-.7-9.8 5.6 5.6 0 0110.8 1.2 4.3 4.3 0 01-.8 8.6H7.4zM5 16.2h14v1.7H5v-1.7zm2.4 3.3h9.2v1.7H7.4v-1.7z',
};

// Añadir una entrada a data/entries.json se refleja al recargar la página, sin
// reiniciar el servicio. Antes eso costaba leer y parsear el fichero en cada
// visita; ahora se mira solo su fecha y se relee cuando de verdad ha cambiado,
// que es lo mismo de cara al usuario y una lectura de disco menos por visita.
let cacheEntradas = null;

function loadEntries() {
  try {
    const mtime = fs.statSync(ENTRIES_FILE).mtimeMs;
    if (cacheEntradas && cacheEntradas.mtime === mtime) return cacheEntradas.entries;
    const parsed = JSON.parse(fs.readFileSync(ENTRIES_FILE, 'utf8'));
    // "oculto": true saca la tarjeta del portal sin perder la entrada.
    //
    // Se filtra aqui y no al pintar porque asi la entrada oculta
    // desaparece para todo el mundo a la vez -- rejilla, dock y el
    // recuento de /salud -- en vez de tener que acordarse en cada sitio.
    // El servicio de detras sigue en pie y su direccion sigue
    // funcionando: esto solo quita el acceso desde la portada. Para
    // volver a verla, se quita el campo y se recarga.
    const entries = (Array.isArray(parsed) ? parsed : []).filter((e) => !e.oculto);
    cacheEntradas = { mtime, entries };
    return entries;
  } catch (err) {
    console.error(`No se pudo leer ${ENTRIES_FILE}: ${err.message}`);
    return cacheEntradas ? cacheEntradas.entries : [];
  }
}

/*
 * Pantalla de entrada.
 *
 * Va sobre el mismo fondo que la pantalla de inicio y con el mismo cristal que
 * los widgets: es la misma casa, solo que con la puerta cerrada. El desenfoque
 * fuerte del fondo es lo que la distingue, igual que en un móvil bloqueado.
 */
function renderLogin(fondo, error, usuario, volver) {
  const vars = fondo
    ? ` style="--fondo:url('${esc(fondo.url)}');--fondo-movil:url('${esc(fondo.movil || fondo.url)}')"`
    : '';
  const clases = ['pantalla-login'];
  if (fondo) clases.push('con-fondo');
  if (fondo && fondo.claro) clases.push('fondo-claro');

  return `<!doctype html>
<html lang="es"${vars}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>lepayimio.es</title>
  <meta name="robots" content="noindex, nofollow">
  <meta name="theme-color" content="${fondo && fondo.claro ? '#cfe6f7' : '#1b1f3b'}">
  <link rel="stylesheet" href="/styles.css?v=${versionEstaticos()}">
  <!-- Capa de acabado compartida con el resto de lepayimio. Va la última a
       propósito: solo añade, y para añadir hay que llegar después. -->
  <link rel="stylesheet" href="/mejoras-portal.css?v=${versionDe('mejoras-portal.css')}">
  <script src="/mejoras.js?v=${versionDe('mejoras.js')}" defer></script>
</head>
<body class="${clases.join(' ')}">
  <main class="login">
    <div class="login-caja">
      <div class="login-avatar" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M12 12.6a4.3 4.3 0 110-8.6 4.3 4.3 0 010 8.6zm0 1.9c4 0 7.3 2.1 7.3 4.6v1.4H4.7v-1.4c0-2.5 3.3-4.6 7.3-4.6z"/></svg>
      </div>
      <h1>lepayimio.es</h1>
      <p class="login-sub">Introduce tus datos para entrar</p>

      <form method="post" action="/login" class="login-form">
        ${volver ? `<input type="hidden" name="volver" value="${esc(volver)}">` : ''}
        <div class="login-campos">
          <input type="text" name="usuario" placeholder="Usuario" autocomplete="username"
                 value="${esc(usuario || '')}" autocapitalize="off" autocorrect="off"
                 spellcheck="false" required autofocus>
          <input type="password" name="contrasena" placeholder="Contraseña"
                 autocomplete="current-password" required>
        </div>

        ${error ? `<p class="login-error">${esc(error)}</p>` : ''}

        <label class="login-confiar">
          <span>Confiar en este dispositivo</span>
          <input type="checkbox" name="confiar" value="1" checked>
          <span class="interruptor" aria-hidden="true"></span>
        </label>
        <p class="login-nota">La sesión se mantendrá ${auth.DIAS_CONFIADO} días en lugar de ${auth.HORAS_NORMAL} horas.</p>

        <button type="submit" class="login-btn">Entrar</button>
      </form>
    </div>
  </main>
</body>
</html>
`;
}

/*
 * Una entrada puede llevar `etiqueta` para que debajo del icono ponga una cosa
 * y el sitio se siga llamando de otra. El nombre completo no se pierde: sigue
 * en el título emergente y en la etiqueta accesible, que es donde hace falta
 * saber a qué servicio lleva. Sin `etiqueta`, se usa el título de siempre.
 */
function renderApp(entry, indice) {
  const [c1, c2] = colorDe(entry.color);
  /* La descripción no se pinta —en una pantalla de inicio no caben párrafos—
     pero se conserva como título y como etiqueta accesible: es la única pista
     de qué hace cada sitio para quien no lo tenga ya en la cabeza. */
  const desc = entry.description ? esc(entry.description) : esc(entry.title);

  /*
   * Una entrada puede traer su propia imagen en vez del icono dibujado. El
   * degradado se deja puesto igualmente: es lo que se ve mientras la imagen
   * carga, y evita que el hueco parpadee en blanco.
   *
   * La URL lleva la fecha del fichero, como los demás estáticos. Sin eso, y
   * como se sirven con un año de caché e `immutable`, cambiar el icono no
   * llegaba nunca a quien ya lo tuviera guardado: seguía viendo el anterior
   * por mucho que en el servidor hubiera otro.
   */
  // Si la entrada trae imagen_ajustada, la imagen ocupa el 100% del icono
  // (en vez del 78% por defecto del CSS). Sirve para imagenes cuadradas o
  // composiciones que ya llenan todo el espacio y no necesitan el aire del
  // degradado del fondo del icono.
  const imgStyle = entry.imagen_ajustada
    ? ' style="width:100%;height:100%;object-fit:cover"'
    : '';
  const dentro = entry.imagen
    ? `<img src="/iconos/${esc(entry.imagen)}?v=${versionIcono(entry.imagen)}" alt="" decoding="async" loading="eager"${imgStyle}>`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${iconoDe(entry.icon)}"/></svg>`;

  /* --i es el turno de cada app al aparecer: el CSS lo multiplica por unos
     milisegundos y de ahí sale el escalonado de la animación de entrada. */
  return `      <a class="app" style="--i:${indice}" href="${esc(entry.url)}" title="${desc}" aria-label="${esc(entry.title)}: ${desc}">
        <span class="icono${entry.imagen ? ' icono-imagen' : ''}${entry.llena ? ' icono-lleno' : ''}" style="--c1:${c1};--c2:${c2}">
          ${dentro}
        </span>
        <span class="nombre">${esc(entry.etiqueta || entry.title)}</span>
      </a>`;
}

/*
 * El widget del tiempo se pinta ya con dato desde el servidor cuando lo hay:
 * aparecer vacío y rellenarse medio segundo después da sensación de roto. Si
 * no hay dato —primera visita con la API caída— no se pinta el widget y la
 * cabecera queda con dos huecos en vez de con un error.
 */
function renderClima(clima, lugar) {
  if (!clima) return '';
  const svg = ICONOS_CLIMA[clima.icono] || ICONOS_CLIMA.nube;
  return `      <aside class="widget widget-clima" id="clima">
        <svg class="clima-icono" viewBox="0 0 24 24" aria-hidden="true"><path d="${svg}"/></svg>
        <div class="clima-datos">
          <b class="clima-grados">${esc(clima.grados)}°</b>
          <span class="clima-texto">${esc(clima.texto)}</span>
          <span class="clima-extremos">${esc(clima.maxima)}° / ${esc(clima.minima)}°</span>
        </div>
        <span class="widget-pie">${esc(lugar)}</span>
      </aside>`;
}

function renderFotos(fotos, segundos) {
  if (!fotos.length) return '';
  /* Se pintan las dos primeras: una visible y otra debajo. El pase alterna cuál
     está encima, así que hace falta que las dos existan desde el principio. */
  return `      <aside class="widget widget-fotos" id="fotos"
             data-fotos="${esc(JSON.stringify(fotos))}" data-segundos="${esc(segundos)}">
        <img class="foto foto-visible" src="${esc(fotos[0])}" alt="" decoding="async">
        <img class="foto" src="${esc(fotos[1] || fotos[0])}" alt="" decoding="async">
      </aside>`;
}

/*
 * Avatar, menú y ventana de gestión.
 *
 * Va todo en la misma página en vez de en una aparte: son cuatro formularios y
 * abrir otra pantalla para cambiarse el apellido rompería la idea de que esto
 * es una pantalla de inicio.
 *
 * Sin foto se pintan las iniciales, que es mejor que un icono genérico: se
 * distingue de un vistazo de quién es la sesión.
 */
function iniciales(p) {
  const base = [p.nombre, p.apellidos].filter(Boolean).join(' ').trim() || p.usuario;
  const partes = base.split(/\s+/).filter(Boolean);
  const letras = partes.length > 1 ? partes[0][0] + partes[1][0] : base.slice(0, 2);
  return letras.toUpperCase();
}

function renderPerfil(p, segundos) {
  const saludo = p.nombre || p.usuario;
  const cara = p.foto
    ? `<img src="/perfil/${esc(p.foto)}?v=${versionPerfil(p.foto)}" alt="">`
    : `<span class="iniciales">${esc(iniciales(p))}</span>`;

  return `    <div class="perfil" id="perfil">
      <button class="avatar" id="avatar" aria-haspopup="menu" aria-expanded="false"
              aria-label="Tu cuenta">${cara}</button>

      <div class="menu-perfil" id="menu-perfil" role="menu" hidden>
        <div class="menu-cabecera">
          <span class="menu-hola">Bienvenido</span>
          <b class="menu-quien">${esc(saludo)}</b>
        </div>
        <button type="button" role="menuitem" data-abre="imagenes">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4V5zm2 2v7l3.5-3.5L13 14l3-3 2 2V7H6zm2.5 1a1.5 1.5 0 110 3 1.5 1.5 0 010-3z"/></svg>
          Imágenes del widget
        </button>
        <button type="button" role="menuitem" data-abre="cuenta">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12.6a4.3 4.3 0 110-8.6 4.3 4.3 0 010 8.6zm0 1.9c4 0 7.3 2.1 7.3 4.6v1.4H4.7v-1.4c0-2.5 3.3-4.6 7.3-4.6z"/></svg>
          Gestión de usuario
        </button>
${p.rol === 'dueño' ? `        <hr>
        <button type="button" role="menuitem" data-abre="usuarios">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11a3 3 0 100-6 3 3 0 000 6zm-8 0a3 3 0 100-6 3 3 0 000 6zm0 2c-2.7 0-6 1.3-6 4v2h12v-2c0-2.7-3.3-4-6-4zm8 0c-.6 0-1.3.1-2 .2 1.2.9 2 2.1 2 3.8v2h6v-2c0-2.7-3.3-4-6-4z"/></svg>
          Administrar usuarios
        </button>` : ''}
        <hr>
        <form method="post" action="/salir">
          <button type="submit" role="menuitem" class="menu-salir">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.5 3.5v2H6.2v13h4.3v2H4.2v-17h6.3zm4.6 3.1l5.4 5.4-5.4 5.4-1.4-1.4 3-3H8.6v-2h8.1l-3-3 1.4-1.4z"/></svg>
            Cerrar sesión
          </button>
        </form>
      </div>
    </div>

    <div class="velo" id="velo" hidden>
      <!-- ── Gestión de usuario ─────────────────────────────────────── -->
      <div class="hoja" id="hoja-cuenta" role="dialog" aria-modal="true" aria-labelledby="t-cuenta" hidden>
        <div class="hoja-barra">
          <b id="t-cuenta">Gestión de usuario</b>
          <button type="button" class="cerrar" data-cierra>Hecho</button>
        </div>

        <div class="hoja-cuerpo">
          <div class="aviso" id="aviso-cuenta" hidden></div>

          <p class="grupo-titulo">Foto de perfil</p>
          <div class="foto-fila">
            <div class="avatar grande" id="avatar-previo">${cara}</div>
            <div>
              <label class="btn-suave">
                Cambiar foto
                <input type="file" id="foto-perfil" accept="image/*" hidden>
              </label>
              ${p.foto ? '<button type="button" class="btn-texto" id="quitar-foto">Quitar</button>' : ''}
            </div>
          </div>

          <p class="grupo-titulo">Datos</p>
          <div class="grupo">
            <label><span>Nombre</span>
              <input type="text" id="c-nombre" value="${esc(p.nombre)}" maxlength="40" autocomplete="given-name"></label>
            <label><span>Apellidos</span>
              <input type="text" id="c-apellidos" value="${esc(p.apellidos)}" maxlength="60" autocomplete="family-name"></label>
          </div>
          <button type="button" class="btn" id="guardar-datos">Guardar datos</button>

          <p class="grupo-titulo">Nombre de usuario</p>
          <div class="grupo">
            <label><span>Usuario</span>
              <input type="text" id="c-usuario" value="${esc(p.usuario)}" maxlength="24"
                     autocapitalize="off" autocorrect="off" spellcheck="false"></label>
          </div>
          <p class="nota">Es el nombre con el que entras y con el que los demás sitios
             encuentran lo tuyo. Al cambiarlo se mueven también tus partidas, tu
             colección y tu vault.</p>
          <button type="button" class="btn btn-cuidado" id="guardar-usuario">Cambiar nombre de usuario</button>

          <p class="grupo-titulo">Contraseña</p>
          <div class="grupo">
            <label><span>Actual</span>
              <input type="password" id="c-actual" autocomplete="current-password"></label>
            <label><span>Nueva</span>
              <input type="password" id="c-nueva" autocomplete="new-password"></label>
            <label><span>Repetir</span>
              <input type="password" id="c-repetir" autocomplete="new-password"></label>
          </div>
          <button type="button" class="btn" id="guardar-clave">Cambiar contraseña</button>
        </div>
      </div>

      <!-- ── Imágenes del widget ────────────────────────────────────── -->
      <div class="hoja" id="hoja-imagenes" role="dialog" aria-modal="true" aria-labelledby="t-imagenes" hidden>
        <div class="hoja-barra">
          <b id="t-imagenes">Imágenes del widget</b>
          <button type="button" class="cerrar" data-cierra>Hecho</button>
        </div>
        <div class="hoja-cuerpo">
          <div class="aviso" id="aviso-imagenes" hidden></div>
          <p class="nota">Las que van rotando en el widget de la derecha, cada
             ${esc(segundos)} segundos. Se muestran recortadas en cuadrado.</p>
          <label class="btn-suave bloque">
            Añadir imágenes
            <input type="file" id="subir-widget" accept="image/*" multiple hidden>
          </label>
          <div class="rejilla-fotos" id="rejilla-fotos"></div>
        </div>
      </div>

      <!-- ── Administrar usuarios (solo dueño) ───────────────────────── -->
      <div class="hoja hoja-admin" id="hoja-usuarios" role="dialog" aria-modal="true"
           aria-labelledby="t-usuarios" hidden>
        <div class="hoja-barra">
          <b id="t-usuarios">Administrar usuarios</b>
          <div class="barra-admin">
            <button type="button" id="tema-admin" class="btn-tema"
                    aria-label="Cambiar entre claro y oscuro"
                    title="Cambiar entre claro y oscuro">
              <svg class="icono-sol" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17a5 5 0 110-10 5 5 0 010 10zm0-13.2a1 1 0 01-1-1V1.6a1 1 0 112 0v1.2a1 1 0 01-1 1zm0 18.6a1 1 0 01-1-1v-1.2a1 1 0 112 0v1.2a1 1 0 01-1 1zM3.8 13H2.6a1 1 0 110-2h1.2a1 1 0 110 2zm18.6 0h-1.2a1 1 0 110-2h1.2a1 1 0 110 2zM5.6 6.9L4.8 6a1 1 0 011.4-1.4l.9.8A1 1 0 015.6 6.9zm12.4 12.5l-.9-.9a1 1 0 011.4-1.4l.9.9a1 1 0 01-1.4 1.4zm-12.4 0a1 1 0 01-.8-1.7l.9-.9a1 1 0 011.4 1.4l-.9.9a1 1 0 01-.6.3zM18 6.9a1 1 0 01-.7-1.7l.9-.8A1 1 0 0119.6 6l-.9.8a1 1 0 01-.7.1z"/></svg>
              <svg class="icono-luna" viewBox="0 0 24 24" aria-hidden="true"><path d="M12.3 21.5a9.5 9.5 0 01-1.1-19A8 8 0 0021.5 13.2a9.5 9.5 0 01-9.2 8.3z"/></svg>
            </button>
            <button type="button" class="cerrar" data-cierra>Hecho</button>
          </div>
        </div>
        <div class="hoja-cuerpo">
          <div class="aviso" id="aviso-usuarios" hidden></div>

          <div id="admin-lista">
            <button type="button" class="btn-suave bloque" id="admin-nuevo">Nuevo usuario</button>
            <div id="lista-usuarios"></div>
          </div>

          <!-- La ficha y el alta se pintan desde el guion: llevan nombres que
               escribe una persona y se montan con textContent, nunca con HTML. -->
          <div id="admin-ficha" hidden></div>
        </div>
      </div>
      </div>
    </div>`;
}

function renderPage(entries, clima, ajustes, fotos, entrando, perfil) {
  const enDock = entries.filter((e) => e.dock);
  const enRejilla = entries.filter((e) => !e.dock);

  const rejilla = enRejilla.length
    ? `<section class="apps">\n${enRejilla.map((e, i) => renderApp(e, i)).join('\n')}\n    </section>`
    : `<p class="vacio">Todavía no hay nada aquí. Añade entradas en <code>data/entries.json</code>.</p>`;

  /* El dock entra el último, después de la rejilla entera. */
  const dock = enDock.length
    ? `\n    <nav class="dock" aria-label="Accesos rápidos">\n${enDock.map((e, i) => renderApp(e, enRejilla.length + i)).join('\n')}\n    </nav>`
    : '';

  /* La hora se pinta ya desde el servidor para que no haya un hueco en blanco
     al cargar; el script la corrige al reloj de quien mira, que es el que
     importa, en cuanto se ejecuta. */
  const ahora = new Date();
  const hora = ahora.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
  const fecha = ahora.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/Madrid' });

  /* Si hay imagen, se pasa como variable y el CSS la pone por encima de su
     degradado. Sin imagen no se emite la variable y el degradado se queda como
     fondo definitivo, no como un hueco esperando algo que no va a llegar. */
  const fondo = fondoDePantalla();
  const vars = fondo
    ? [`--fondo:url('${esc(fondo.url)}')`,
       `--fondo-movil:url('${esc(fondo.movil || fondo.url)}')`].join(';')
    : '';
  const estiloFondo = vars ? ` style="${vars}"` : '';
  const listaClases = [];
  if (fondo) listaClases.push('con-fondo');
  if (fondo && fondo.claro) listaClases.push('fondo-claro');
  if (entrando) listaClases.push('entrando');
  const clases = listaClases.join(' ');

  return `<!doctype html>
<html lang="es"${estiloFondo}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>lepayimio.es</title>
  <meta name="description" content="Índice de servicios de lepayimio.es">
  <meta name="theme-color" content="${fondo && fondo.claro ? '#cfe6f7' : '#1b1f3b'}">
  ${fondo ? `<link rel="preload" as="image" href="${esc(fondo.url)}">\n  ` : ''}<link rel="stylesheet" href="/styles.css?v=${versionEstaticos()}">
  <!-- Capa de acabado compartida con el resto de lepayimio. Va la última a
       propósito: solo añade, y para añadir hay que llegar después. -->
  <link rel="stylesheet" href="/mejoras-portal.css?v=${versionDe('mejoras-portal.css')}">
  <script src="/mejoras.js?v=${versionDe('mejoras.js')}" defer></script>
  ${fondo ? `<script src="/agua.js?v=${versionDe('agua.js')}" defer></script>
  <script src="/kirbo.js?v=${versionDe('kirbo.js')}" defer></script>` : ''}
</head>
<body${clases ? ` class="${clases}"` : ''}>
${fondo ? `  <canvas class="agua" id="agua" aria-hidden="true"></canvas>
` : ''}  <main class="pantalla">
    <header class="cabecera">
${renderClima(clima, ajustes.clima.lugar)}
      <div class="reloj">
        <time class="hora" id="hora">${esc(hora)}</time>
        <p class="fecha" id="fecha">${esc(fecha)}</p>
      </div>
${renderFotos(fotos, ajustes.fotos.segundos)}
    </header>

    ${rejilla}

    <div class="puntos" aria-hidden="true"><span class="punto"></span></div>
${dock}

${renderPerfil(perfil, ajustes.fotos.segundos)}
  </main>

  <script>
    // El reloj del servidor está en Madrid; el de quien mira, donde esté. Se
    // repinta cada segundo, que es lo que cuesta que el minuto no se quede
    // atrasado, y no se toca el DOM si el texto no ha cambiado.
    (function () {
      var hora = document.getElementById('hora');
      var fecha = document.getElementById('fecha');
      function pintar() {
        var d = new Date();
        var h = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
        var f = d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
        if (hora.textContent !== h) hora.textContent = h;
        if (fecha.textContent !== f) fecha.textContent = f;
      }
      pintar();
      setInterval(pintar, 1000);
    })();

    // La animación de entrada se pide con ?entrando=1 y se ve una sola vez: en
    // cuanto arranca se limpia la barra de direcciones, para que recargar o
    // volver atrás no la repita. replaceState no añade entrada al historial.
    (function () {
      if (location.search.indexOf('entrando=1') === -1) return;
      history.replaceState(null, '', location.pathname);
      // La clase se quita al acabar para no dejar transformaciones puestas:
      // un elemento animado conserva su capa de composición y estorba luego.
      setTimeout(function () { document.body.classList.remove('entrando'); }, 2200);
    })();

    // El pase de fotos. Dos <img> superpuestas y se alterna cuál está visible:
    // así el cambio es un fundido y no un parpadeo, y la siguiente ya está
    // descargada cuando le toca salir.
    (function () {
      var caja = document.getElementById('fotos');
      if (!caja) return;

      var fotos;
      try { fotos = JSON.parse(caja.dataset.fotos); } catch (e) { return; }
      if (!fotos || fotos.length < 2) return;   // con una sola no hay nada que pasar

      var capas = caja.querySelectorAll('.foto');
      var i = 0;
      var cada = Math.max(3, Number(caja.dataset.segundos) || 12) * 1000;

      function pasar() {
        var siguiente = (i + 1) % fotos.length;
        var entra = capas[0].classList.contains('foto-visible') ? capas[1] : capas[0];
        var sale = entra === capas[0] ? capas[1] : capas[0];

        entra.src = fotos[siguiente];
        entra.classList.add('foto-visible');
        sale.classList.remove('foto-visible');
        i = siguiente;

        // Adelantar la de después, para que su fundido tampoco espere a la red.
        var luego = new Image();
        luego.src = fotos[(siguiente + 1) % fotos.length];
      }

      var reloj = setInterval(pasar, cada);

      // Con la pestaña de fondo no tiene sentido seguir cambiando fotos que
      // nadie ve, ni descargándolas.
      document.addEventListener('visibilitychange', function () {
        clearInterval(reloj);
        if (!document.hidden) reloj = setInterval(pasar, cada);
      });
    })();

    // ── Cuenta: menú, hojas y formularios ─────────────────────────────────
    (function () {
      var $ = function (id) { return document.getElementById(id); };
      var menu = $('menu-perfil');
      var avatar = $('avatar');
      var velo = $('velo');
      if (!menu || !avatar) return;

      function abrirMenu(si) {
        menu.hidden = !si;
        avatar.setAttribute('aria-expanded', String(si));
      }

      avatar.addEventListener('click', function (e) {
        e.stopPropagation();
        abrirMenu(menu.hidden);
      });

      // Cerrar al pulsar fuera o con Escape: un menú que se queda abierto
      // tapando la pantalla molesta más que ayudar.
      document.addEventListener('click', function (e) {
        if (!menu.hidden && !menu.contains(e.target)) abrirMenu(false);
      });
      document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        if (!velo.hidden) return cerrarHojas();
        abrirMenu(false);
      });

      // ── Hojas ───────────────────────────────────────────────────────────
      function abrirHoja(cual) {
        abrirMenu(false);
        velo.hidden = false;
        /* Por clase y no con la lista escrita a mano: cada hoja nueva que se
           añadiera y se olvidara de apuntar aquí quedaba invisible sin dar
           ningún error, que es de los fallos más tontos de encontrar. */
        var hojas = document.querySelectorAll('.hoja');
        for (var i = 0; i < hojas.length; i++) {
          hojas[i].hidden = hojas[i].id !== 'hoja-' + cual;
        }
        if (cual === 'imagenes') pintarFotos();
        if (cual === 'usuarios') verLista();
      }
      function cerrarHojas() {
        velo.hidden = true;
        var todas = document.querySelectorAll('.hoja');
        for (var i = 0; i < todas.length; i++) todas[i].hidden = true;
      }

      menu.addEventListener('click', function (e) {
        var b = e.target.closest('[data-abre]');
        if (b) abrirHoja(b.dataset.abre);
      });
      velo.addEventListener('click', function (e) {
        if (e.target === velo || e.target.closest('[data-cierra]')) cerrarHojas();
      });

      // ── Utilidades ──────────────────────────────────────────────────────
      function avisar(donde, texto, mal) {
        var a = $('aviso-' + donde);
        a.textContent = texto;
        a.className = 'aviso' + (mal ? ' mal' : ' bien');
        a.hidden = false;
        if (!mal) setTimeout(function () { a.hidden = true; }, 4000);
      }

      async function pedir(url, opciones) {
        var r = await fetch(url, opciones);
        var c = null;
        try { c = await r.json(); } catch (e) {}
        if (!r.ok) throw new Error((c && c.error) || ('Error ' + r.status));
        return c;
      }

      var json = function (cuerpo) {
        return {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cuerpo),
        };
      };

      // ── Datos ───────────────────────────────────────────────────────────
      $('guardar-datos').addEventListener('click', async function () {
        try {
          var r = await pedir('/api/perfil/datos', json({
            nombre: $('c-nombre').value, apellidos: $('c-apellidos').value,
          }));
          avisar('cuenta', 'Datos guardados.');
          // El saludo del menú lleva el nombre: hay que repintarlo.
          var q = document.querySelector('.menu-quien');
          if (q) q.textContent = r.perfil.nombre || r.perfil.usuario;
        } catch (e) { avisar('cuenta', e.message, true); }
      });

      // ── Contraseña ──────────────────────────────────────────────────────
      $('guardar-clave').addEventListener('click', async function () {
        var nueva = $('c-nueva').value;
        if (nueva !== $('c-repetir').value) {
          return avisar('cuenta', 'La nueva y su repetición no coinciden.', true);
        }
        try {
          await pedir('/api/perfil/clave', json({ actual: $('c-actual').value, nueva: nueva }));
          $('c-actual').value = $('c-nueva').value = $('c-repetir').value = '';
          avisar('cuenta', 'Contraseña cambiada.');
        } catch (e) { avisar('cuenta', e.message, true); }
      });

      // ── Nombre de usuario ───────────────────────────────────────────────
      $('guardar-usuario').addEventListener('click', async function () {
        var nuevo = $('c-usuario').value.trim();
        if (!confirm('Vas a cambiar tu nombre de usuario a "' + nuevo + '".\\n\\n' +
                     'Se moverán también tus partidas de l-games, tu perfil de ' +
                     'l-tcg y tu usuario de l-notes.\\n\\n¿Seguimos?')) return;
        try {
          var r = await pedir('/api/perfil/usuario', json({ usuario: nuevo }));
          if (r.sinCambios) return avisar('cuenta', 'Es el que ya tenías.');

          // El parte de cada servicio, que es lo que de verdad hay que leer.
          var lineas = [], mal = false;
          for (var s in r.servicios) {
            var x = r.servicios[s];
            if (!x.ok) mal = true;
            lineas.push((x.ok ? '✓ ' : '✗ ') + s + ': ' + (x.detalle || ''));
          }
          avisar('cuenta', (mal ? 'Cambiado, pero algo quedó a medias:\\n' : 'Cambiado en todos:\\n') +
            lineas.join('\\n'), mal);
          if (!mal) setTimeout(function () { location.reload(); }, 2500);
        } catch (e) { avisar('cuenta', e.message, true); }
      });

      // ── Foto de perfil ──────────────────────────────────────────────────
      $('foto-perfil').addEventListener('change', async function () {
        var f = this.files[0];
        if (!f) return;
        try {
          await pedir('/api/perfil/foto', {
            method: 'PUT', headers: { 'Content-Type': f.type }, body: f,
          });
          avisar('cuenta', 'Foto actualizada.');
          setTimeout(function () { location.reload(); }, 900);
        } catch (e) { avisar('cuenta', e.message, true); }
      });

      var quitar = $('quitar-foto');
      if (quitar) {
        quitar.addEventListener('click', async function () {
          try {
            await pedir('/api/perfil/foto', { method: 'DELETE' });
            location.reload();
          } catch (e) { avisar('cuenta', e.message, true); }
        });
      }

      // ── Imágenes del widget ─────────────────────────────────────────────
      async function pintarFotos() {
        var caja = $('rejilla-fotos');
        try {
          var r = await pedir('/api/widget/fotos');
          if (!r.fotos.length) {
            caja.innerHTML = '<p class="nota">Todavía no hay ninguna.</p>';
            return;
          }
          caja.innerHTML = r.fotos.map(function (u) {
            var n = decodeURIComponent(u.split('/').pop().split('?')[0]);
            return '<figure><img src="' + u + '" alt="" loading="lazy">' +
                   '<button type="button" data-borra="' + n.replace(/"/g, '&quot;') +
                   '" aria-label="Quitar">&times;</button></figure>';
          }).join('');
        } catch (e) { caja.innerHTML = '<p class="nota">No he podido leerlas.</p>'; }
      }

      $('rejilla-fotos').addEventListener('click', async function (e) {
        var b = e.target.closest('[data-borra]');
        if (!b) return;
        try {
          await pedir('/api/widget/foto/' + encodeURIComponent(b.dataset.borra), { method: 'DELETE' });
          pintarFotos();
          avisar('imagenes', 'Imagen quitada.');
        } catch (err) { avisar('imagenes', err.message, true); }
      });

      $('subir-widget').addEventListener('change', async function () {
        var ficheros = [].slice.call(this.files);
        if (!ficheros.length) return;
        var bien = 0, fallos = [];
        for (var i = 0; i < ficheros.length; i++) {
          var f = ficheros[i];
          try {
            await pedir('/api/widget/foto?nombre=' + encodeURIComponent(f.name), {
              method: 'PUT', headers: { 'Content-Type': f.type }, body: f,
            });
            bien++;
          } catch (e) { fallos.push(f.name + ': ' + e.message); }
        }
        this.value = '';
        pintarFotos();
        avisar('imagenes',
          bien + ' añadida(s).' + (fallos.length ? '\\nFallaron: ' + fallos.join('; ') : ''),
          fallos.length > 0);
      });

      // ── Administrar usuarios ────────────────────────────────────────────
      //
      // Dos vistas en la misma ventana: la lista y la ficha de quien se pulse.
      // Todo se construye con createElement y textContent en lugar de
      // innerHTML: los nombres los escribe una persona y acabarían
      // interpretados como HTML.

      var yoSoy = null;

      /* El tema de esta ventana, y solo de esta. Se guarda en el navegador y no
         en el servidor porque es una preferencia de quien administra en este
         rato, no un dato de la cuenta. */
      var botonTema = $('tema-admin');
      var hojaAdmin = $('hoja-usuarios');
      if (botonTema && hojaAdmin) {
        var guardado = '';
        try { guardado = localStorage.getItem('portal-tema-admin') || ''; } catch (e) {}
        /* Oscuro de salida, que es como está el portal; quien prefiera claro lo
           cambia una vez y se queda. */
        ponerTema(guardado === 'crystal' ? 'crystal' : 'dark-crystal');

        botonTema.addEventListener('click', function () {
          ponerTema(hojaAdmin.getAttribute('data-tema') === 'crystal'
            ? 'dark-crystal' : 'crystal');
        });
      }

      function ponerTema(cual) {
        hojaAdmin.setAttribute('data-tema', cual);
        /* El botón enseña a dónde vas, no dónde estás: en oscuro, un sol. */
        botonTema.title = cual === 'crystal' ? 'Pasar a oscuro' : 'Pasar a claro';
        botonTema.setAttribute('aria-label', botonTema.title);
        try { localStorage.setItem('portal-tema-admin', cual); } catch (e) {}
      }

      /* «hace dos horas» dice más que una fecha con hora y minutos cuando lo
         que se mira es si alguien sigue usando su cuenta. */
      function cuando(iso) {
        /* «Nunca ha entrado» seria afirmar algo que no se sabe: esto se
           empezo a registrar despues de que existieran las cuentas. */
        if (!iso) return 'sin registrar todavía';
        var d = new Date(iso);
        if (isNaN(d)) return 'sin registrar todavía';
        var minutos = Math.round((Date.now() - d.getTime()) / 60000);
        if (minutos < 1) return 'ahora mismo';
        if (minutos < 60) return 'hace ' + minutos + (minutos === 1 ? ' minuto' : ' minutos');
        var horas = Math.round(minutos / 60);
        if (horas < 24) return 'hace ' + horas + (horas === 1 ? ' hora' : ' horas');
        var dias = Math.round(horas / 24);
        if (dias < 30) return 'hace ' + dias + (dias === 1 ? ' día' : ' días');
        return 'el ' + d.toLocaleDateString('es-ES',
          { day: 'numeric', month: 'long', year: 'numeric' });
      }

      function verLista() {
        $('admin-lista').hidden = false;
        $('admin-ficha').hidden = true;
        $('admin-ficha').textContent = '';
        pintarUsuarios();
      }

      function filaUsuario(u) {
        var fila = document.createElement('button');
        fila.type = 'button';
        fila.className = 'fila-usuario';

        var quien = document.createElement('div');
        quien.className = 'fila-quien';

        var arriba = document.createElement('div');
        var nombre = document.createElement('b');
        nombre.textContent = u.usuario;
        arriba.appendChild(nombre);
        if (u.rol === 'dueño') {
          var chapa = document.createElement('span');
          chapa.className = 'chapa';
          chapa.textContent = 'dueño';
          arriba.appendChild(chapa);
        }
        if (u.id === yoSoy) {
          var tu = document.createElement('span');
          tu.className = 'chapa chapa-tu';
          tu.textContent = 'eres tú';
          arriba.appendChild(tu);
        }
        quien.appendChild(arriba);

        var abajo = document.createElement('span');
        abajo.className = 'nota';
        var completo = ((u.nombre || '') + ' ' + (u.apellidos || '')).trim();
        abajo.textContent = (completo ? completo + ' · ' : '') + cuando(u.ultimoAcceso);
        quien.appendChild(abajo);

        fila.appendChild(quien);

        var flecha = document.createElement('span');
        flecha.className = 'fila-flecha';
        flecha.setAttribute('aria-hidden', 'true');
        flecha.textContent = '›';
        fila.appendChild(flecha);

        fila.onclick = function () { verFicha(u); };
        return fila;
      }

      async function pintarUsuarios() {
        var caja = $('lista-usuarios');
        if (!caja) return;
        caja.textContent = 'Cargando…';
        try {
          var r = await pedir('/api/usuarios');
          yoSoy = r.yo;
          caja.textContent = '';
          r.usuarios.forEach(function (u) { caja.appendChild(filaUsuario(u)); });
        } catch (e) {
          caja.textContent = '';
          avisar('usuarios', e.message, true);
        }
      }

      // ── La ficha ────────────────────────────────────────────────────────
      function titulo(texto) {
        var p = document.createElement('p');
        p.className = 'grupo-titulo';
        p.textContent = texto;
        return p;
      }

      function campo(etiqueta, valor, tipo) {
        var i = document.createElement('input');
        i.type = tipo || 'text';
        i.placeholder = etiqueta;
        i.value = valor || '';
        if (tipo === 'password') i.autocomplete = 'new-password';
        else { i.autocapitalize = 'off'; i.autocorrect = 'off'; i.spellcheck = false; }
        return i;
      }

      function boton(texto, clase, alPulsar) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn-suave' + (clase ? ' ' + clase : '');
        b.textContent = texto;
        b.onclick = alPulsar;
        return b;
      }

      function verFicha(u) {
        var caja = $('admin-ficha');
        caja.textContent = '';
        $('admin-lista').hidden = true;
        caja.hidden = false;

        caja.appendChild(boton('‹ Todos los usuarios', 'btn-volver', verLista));

        var cabeza = document.createElement('div');
        cabeza.className = 'ficha-cabeza';
        var nom = document.createElement('b');
        nom.textContent = u.usuario;
        cabeza.appendChild(nom);
        var sub = document.createElement('span');
        sub.className = 'nota';
        sub.textContent = 'id ' + u.id + ' · último acceso: ' + cuando(u.ultimoAcceso);
        cabeza.appendChild(sub);
        caja.appendChild(cabeza);

        // Nombre y apellidos
        caja.appendChild(titulo('Nombre y apellidos'));
        var iNombre = campo('Nombre', u.nombre);
        var iApellidos = campo('Apellidos', u.apellidos);
        caja.appendChild(iNombre);
        caja.appendChild(iApellidos);
        caja.appendChild(boton('Guardar datos', '', async function () {
          try {
            await pedir('/api/usuarios/datos', json({
              id: u.id, nombre: iNombre.value, apellidos: iApellidos.value,
            }));
            u.nombre = iNombre.value.trim();
            u.apellidos = iApellidos.value.trim();
            avisar('usuarios', 'Datos guardados.');
          } catch (e) { avisar('usuarios', e.message, true); }
        }));

        // Nombre de usuario
        caja.appendChild(titulo('Nombre de usuario'));
        var iUsuario = campo('Usuario', u.usuario);
        caja.appendChild(iUsuario);
        caja.appendChild(boton('Cambiar usuario', '', async function () {
          try {
            var r = await pedir('/api/usuarios/usuario', json({
              id: u.id, usuario: iUsuario.value.trim(),
            }));
            if (r.sinCambios) return avisar('usuarios', 'Es el que ya tenía.');
            u.usuario = r.usuario;
            nom.textContent = r.usuario;
            avisar('usuarios', 'Ahora se llama ' + r.usuario + '.');
          } catch (e) { avisar('usuarios', e.message, true); }
        }));

        // Contraseña
        caja.appendChild(titulo('Contraseña'));
        var iClave = campo('Nueva contraseña (mínimo 8)', '', 'password');
        caja.appendChild(iClave);
        caja.appendChild(boton('Cambiar contraseña', '', async function () {
          try {
            await pedir('/api/usuarios/clave', json({ id: u.id, nueva: iClave.value }));
            iClave.value = '';
            avisar('usuarios', 'Contraseña cambiada. Tendrá que volver a entrar.');
          } catch (e) { avisar('usuarios', e.message, true); }
        }));

        // Rol
        caja.appendChild(titulo('Rol'));
        var sel = document.createElement('select');
        [['user', 'user — solo usar los servicios'],
         ['dueño', 'dueño — puede administrar usuarios']].forEach(function (par) {
          var o = document.createElement('option');
          o.value = par[0];
          o.textContent = par[1];
          if (u.rol === par[0]) o.selected = true;
          sel.appendChild(o);
        });
        caja.appendChild(sel);

        /* El rol propio no se toca. Quitarse el mando a uno mismo es la forma
           más fácil de quedarse fuera de la administración sin querer, y el
           servidor lo rechaza igualmente: dejar el control activo solo serviría
           para que el intento acabara en un error. */
        if (u.id === yoSoy) {
          sel.disabled = true;
          var aviso = document.createElement('p');
          aviso.className = 'nota';
          aviso.textContent = 'No puedes cambiarte el rol a ti mismo.';
          caja.appendChild(aviso);
        } else {
          caja.appendChild(boton('Cambiar rol', '', async function () {
            try {
              await pedir('/api/usuarios/rol', json({ id: u.id, rol: sel.value }));
              u.rol = sel.value;
              avisar('usuarios', 'Rol cambiado. Se le ha cerrado la sesión en todas partes.');
            } catch (e) { avisar('usuarios', e.message, true); }
          }));

          caja.appendChild(titulo('Borrar la cuenta'));
          var nota = document.createElement('p');
          nota.className = 'nota';
          nota.textContent = 'Sus cosas en los demás servicios no se borran.';
          caja.appendChild(nota);
          caja.appendChild(boton('Borrar ' + u.usuario, 'peligro', async function () {
            if (!confirm('¿Borrar a ' + u.usuario + '?')) return;
            try {
              await pedir('/api/usuarios/borrar', json({ id: u.id }));
              avisar('usuarios', u.usuario + ' borrado.');
              verLista();
            } catch (e) { avisar('usuarios', e.message, true); }
          }));
        }
      }

      // ── El alta ─────────────────────────────────────────────────────────
      function verAlta() {
        var caja = $('admin-ficha');
        caja.textContent = '';
        $('admin-lista').hidden = true;
        caja.hidden = false;

        caja.appendChild(boton('‹ Todos los usuarios', 'btn-volver', verLista));
        caja.appendChild(titulo('Datos de la cuenta'));

        var iUsuario = campo('Nombre de usuario', '');
        var iClave = campo('Contraseña (mínimo 8)', '', 'password');
        caja.appendChild(iUsuario);
        caja.appendChild(iClave);

        var linea = document.createElement('label');
        linea.className = 'linea-check';
        var check = document.createElement('input');
        check.type = 'checkbox';
        linea.appendChild(check);
        linea.appendChild(document.createTextNode(' Darle también el mando (rol dueño)'));
        caja.appendChild(linea);

        var parte = document.createElement('div');
        var crear = boton('Crear usuario', 'bloque', async function () {
          parte.textContent = '';
          crear.disabled = true;
          try {
            var r = await pedir('/api/usuarios', json({
              usuario: iUsuario.value.trim(),
              contrasena: iClave.value,
              rol: check.checked ? 'dueño' : 'user',
            }));
            avisar('usuarios', r.usuario + ' creado (id ' + r.id + ').');
            iUsuario.value = iClave.value = '';
            check.checked = false;

            /* El parte por servicio: si Jellyfin falla, la cuenta del portal
               existe igual y hay que poder verlo, no suponerlo. */
            Object.keys(r.servicios || {}).forEach(function (nombre) {
              var d = r.servicios[nombre];
              var l = document.createElement('p');
              l.className = 'nota' + (d.ok ? '' : ' mal');
              l.textContent = (d.ok ? '✓ ' : '✗ ') + nombre + ': ' + d.detalle;
              parte.appendChild(l);
            });
          } catch (e) { avisar('usuarios', e.message, true); }
          crear.disabled = false;
        });
        caja.appendChild(crear);
        caja.appendChild(parte);
      }

      var botonNuevo = $('admin-nuevo');
      if (botonNuevo) botonNuevo.addEventListener('click', verAlta);

    })();

    // El tiempo se refresca solo: esta pantalla se queda abierta horas en una
    // tablet o un móvil apoyado, y un dato de la mañana no vale por la tarde.
    (function () {
      var caja = document.getElementById('clima');
      if (!caja) return;

      setInterval(async function () {
        try {
          var r = await fetch('/api/clima');
          if (!r.ok) return;
          var c = await r.json();
          if (!c || c.grados == null) return;
          caja.querySelector('.clima-grados').textContent = c.grados + '°';
          caja.querySelector('.clima-texto').textContent = c.texto;
          caja.querySelector('.clima-extremos').textContent = c.maxima + '° / ' + c.minima + '°';
          if (c.svg) caja.querySelector('.clima-icono path').setAttribute('d', c.svg);
        } catch (e) { /* si no hay red, se queda el ultimo dato */ }
      }, 15 * 60 * 1000);
    })();



  </script>
</body>
</html>
`;
}

// Los estáticos llevan ?v=<mtime>, así que pueden cachearse un año: si cambian,
// cambia la URL. immutable evita además que el navegador revalide sin motivo.
app.use(express.static(path.join(__dirname, 'public'), {
  /* Las fotos de perfil las incrustan los demás servicios, y uno de ellos
     (l-games) va con COEP: sin esta cabecera el navegador las descarta. */
  setHeaders: (res, ruta) => {
    if (ruta.includes('/perfil/')) res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  },
  maxAge: '1y',
  immutable: true,
}));

/* Antes del candado: sirve para vigilar que el servicio vive, y pedirle sesión
   a un monitor solo conseguiría que dejara de avisar cuando algo va mal. */
app.get('/health', (req, res) => {
  res.json({ ok: true, entries: loadEntries().length, fotos: listarFotos().length });
});

// ── Entrada y salida ─────────────────────────────────────────────────────────

/*
 * Cuando otro servicio manda aquí a alguien sin sesión, añade a dónde quería
 * ir para devolverlo allí al entrar.
 *
 * Se comprueba que el destino sea de la casa: sin esto, un enlace preparado
 * con ?volver=https://sitio-ajeno/ convertiría el login en un trampolín hacia
 * cualquier parte, con la credibilidad del dominio puesta.
 */
function destinoSeguro(volver) {
  if (!volver) return null;
  try {
    const u = new URL(String(volver));
    if (u.protocol !== 'https:') return null;
    if (u.hostname !== 'lepayimio.es' && !u.hostname.endsWith('.lepayimio.es')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

app.get('/login', (req, res) => {
  const volver = destinoSeguro(req.query.volver);
  if (auth.sesionDe(req)) return res.redirect(volver || '/');
  res.set('Cache-Control', 'no-store');
  res.type('html').send(renderLogin(fondoDePantalla(), null, '', volver));
});

/*
 * Intentos fallidos por IP. Sin esto, la puerta de entrada de todos los
 * servicios acepta pruebas de contraseña a la velocidad que dé la red: scrypt
 * cuesta lo suyo, pero eso solo frena, no impide. Mismo criterio que l-games
 * —diez intentos en un cuarto de hora— para que las dos puertas se porten
 * igual. Se guarda en memoria: si el proceso reinicia se pierde la cuenta, y
 * es un precio asumible frente a montar un almacén para esto.
 */
const intentos = new Map();
const VENTANA_INTENTOS = 15 * 60e3;
const MAX_INTENTOS = 10;

function ipDe(req) {
  /* CF-Connecting-IP la pone Cloudflare y el vhost solo acepta sus rangos, así
     que aquí no puede llegar falsificada desde fuera. */
  return req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.ip || 'desconocida';
}

function demasiadosIntentos(ip) {
  const e = intentos.get(ip);
  if (!e) return false;
  if (Date.now() - e.primero > VENTANA_INTENTOS) { intentos.delete(ip); return false; }
  return e.veces >= MAX_INTENTOS;
}

function anotarIntento(ip) {
  const e = intentos.get(ip) || { veces: 0, primero: Date.now() };
  e.veces += 1;
  intentos.set(ip, e);

  /* Barrido de lo caducado. Sin esto una entrada solo se borra cuando vuelve
     ESA misma IP, asi que un barrido distribuido -- muchas IPs una sola vez
     cada una -- dejaba el mapa creciendo para siempre. Va aqui porque es el
     unico sitio donde puede crecer, y con pocas entradas no cuesta nada. */
  const ahora = Date.now();
  for (const [clave, dato] of intentos) {
    if (ahora - dato.primero > VENTANA_INTENTOS) intentos.delete(clave);
  }
}

app.post('/login', (req, res) => {
  const { usuario, contrasena, confiar } = req.body || {};
  const volver = destinoSeguro(req.body && req.body.volver);
  const ip = ipDe(req);

  if (demasiadosIntentos(ip)) {
    res.status(429).set('Cache-Control', 'no-store');
    return res.type('html').send(
      renderLogin(fondoDePantalla(), 'Demasiados intentos fallidos. Espera unos minutos.', usuario, volver)
    );
  }

  const quien = auth.autenticar(usuario, contrasena);

  if (!quien) {
    anotarIntento(ip);
    /* Un solo mensaje para "no existe" y "contraseña mal": decir cuál de las
       dos falla regala media respuesta a quien esté probando. */
    res.status(401).set('Cache-Control', 'no-store');
    return res.type('html').send(
      renderLogin(fondoDePantalla(), 'Usuario o contraseña incorrectos', usuario, volver)
    );
  }

  intentos.delete(ip);
  /* Queda anotado antes de firmar nada: si algo fallara despues, lo que se
     quiere saber es que llego a entrar. */
  auth.anotarAcceso(quien.id, true);
  const { token, duracion } = auth.crearSesion(quien, !!confiar);
  res.cookie(auth.COOKIE, token, auth.opcionesCookie(duracion));
  /* Si venía de otro servicio, allí vuelve. Si no, a la pantalla de inicio con
     el parámetro que dispara la animación de entrada; el propio cliente lo
     quita de la barra de direcciones para que recargar no la repita. */
  res.redirect(volver || '/?entrando=1');
});

/*
 * Cerrar la sesión en TODOS los dispositivos.
 *
 * Se pide la contraseña por lo mismo que en el cambio de clave: quien se
 * siente delante de una pantalla desbloqueada no debe poder echar al dueño
 * de sus propios sitios.
 *
 * Después se reemite la cookie de AQUÍ, o cerrarías también la sesión desde
 * la que estás pidiendo cerrarlas.
 */
app.post('/api/perfil/cerrar-sesiones', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión.' });

  const { actual } = req.body || {};
  if (!auth.comprobarClaveDe(quien, String(actual || ''))) {
    return res.status(401).json({ error: 'La contraseña no es correcta.' });
  }

  if (!auth.cerrarSesiones(quien)) return res.status(404).json({ error: 'No encuentro tu cuenta.' });

  const p = auth.perfilDe(quien);
  const { token, duracion } = auth.crearSesion({ id: quien, nombre: p.usuario, rol: p.rol }, true);
  res.cookie(auth.COOKIE, token, auth.opcionesCookie(duracion));
  res.json({ ok: true });
});

app.post('/salir', (req, res) => {
  res.clearCookie(auth.COOKIE, auth.opcionesCookie(0));
  res.redirect('/login');
});

/*
 * A partir de aquí hace falta sesión. Va después de los estáticos a propósito:
 * el fondo y la hoja de estilos los necesita la propia pantalla de entrada, y
 * no son ningún secreto.
 */
app.use((req, res, next) => {
  if (auth.sesionDe(req)) {
    /* Quien pregunta, resuelto CONTRA EL FICHERO y no contra el token.
       El rol del token es una foto del momento en que se hizo login y puede
       tener treinta dias: si a alguien se le quita el rol de dueño, su
       sesion abierta seguiria diciendo que lo es. El fichero manda.

       Sin esto req.usuario era siempre undefined y soloDueno respondia 403
       a todo el mundo, incluido el dueño: las fotos del widget no se podian
       ni subir ni borrar. */
    const quien = idDeSesion(req);
    req.usuario = auth.perfilDe(quien);
    /* Que se le ha visto. La propia funcion se encarga de no escribir mas de
       una vez cada diez minutos. */
    auth.anotarAcceso(quien);
    return next();
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'sin sesión' });
  res.redirect('/login');
});

// ── Administración de usuarios (solo el dueño) ──────────────────────────────

/* La lista NUNCA incluye el hash: esto acaba en el navegador. */
app.get('/api/usuarios', soloDueno, (req, res) => {
  const lista = Object.entries(auth.leerUsuarios()).map(([id, u]) => ({
    id,
    usuario: u.usuario || id,
    nombre: u.nombre || '',
    apellidos: u.apellidos || '',
    rol: u.rol || 'user',
    creado: u.creado || '',
    ultimoAcceso: u.ultimoAcceso || '',
    foto: u.foto || null,
  }));
  res.set('Cache-Control', 'no-store');
  res.json({ usuarios: lista, yo: idDeSesion(req) });
});

app.post('/api/usuarios', soloDueno, async (req, res) => {
  const { usuario, contrasena, rol } = req.body || {};
  const nombre = String(usuario || '').trim();

  if (nombre.length < 3) return res.status(400).json({ error: 'El nombre necesita al menos 3 caracteres.' });
  if (String(contrasena || '').length < 8) {
    return res.status(400).json({ error: 'La contraseña necesita al menos 8 caracteres.' });
  }
  const papel = rol === 'dueño' ? 'dueño' : 'user';

  const r = auth.crearUsuario(nombre, String(contrasena), papel);
  if (!r.ok) return res.status(409).json(r);

  /* El alta en los demás servicios NO puede tumbar la creación: la cuenta del
     portal ya existe y es la que manda. Se devuelve el parte de cada uno para
     que quien lo haya creado vea qué quedó hecho y qué no. */
  const servicios = await propagar.crearEnTodos(nombre, String(contrasena));

  res.json({ ok: true, id: r.id, usuario: nombre, rol: papel, servicios });
});

app.post('/api/usuarios/rol', soloDueno, (req, res) => {
  const { id, rol } = req.body || {};
  /* Quitarse el mando a uno mismo es la forma más fácil de quedarse fuera de
     la administración sin querer. */
  if (String(id) === String(idDeSesion(req))) {
    return res.status(400).json({ error: 'No puedes cambiarte el rol a ti mismo.' });
  }
  const r = auth.cambiarRol(String(id), String(rol));
  if (!r.ok) return res.status(400).json(r);
  res.json({ ok: true });
});

/* Restablecer la contraseña de otro. Sube la época, así que además lo echa de
   todas sus sesiones abiertas: si estás reseteando una contraseña, lo normal
   es que quieras justo eso. */
app.post('/api/usuarios/clave', soloDueno, (req, res) => {
  const { id, nueva } = req.body || {};
  if (String(nueva || '').length < 8) {
    return res.status(400).json({ error: 'La contraseña necesita al menos 8 caracteres.' });
  }
  if (!auth.cambiarContrasena(String(id), String(nueva))) {
    return res.status(404).json({ error: 'No existe ese usuario.' });
  }
  res.json({ ok: true });
});

/* Nombre y apellidos de otro. Son etiquetas: no tocan la sesion de nadie ni
   se propagan a ningun sitio. */
app.post('/api/usuarios/datos', soloDueno, (req, res) => {
  const { id, nombre, apellidos } = req.body || {};
  const bien = auth.actualizarPerfil(String(id), {
    nombre: String(nombre || '').trim().slice(0, 40),
    apellidos: String(apellidos || '').trim().slice(0, 60),
  });
  if (!bien) return res.status(404).json({ error: 'No existe ese usuario.' });
  res.json({ ok: true, perfil: auth.perfilDe(String(id)) });
});

/* El nombre de usuario de otro. Como en el cambio de uno mismo, aqui ya no se
   propaga nada: desde que todo identifica por ID, el nombre es una etiqueta de
   este fichero y nadie mas lo usa para encontrar sus cosas. Su sesion sigue
   valiendo; el nombre que viaje en su token quedara anticuado hasta que
   vuelva a entrar, y los servicios ya cuentan con eso. */
app.post('/api/usuarios/usuario', soloDueno, (req, res) => {
  const { id, usuario } = req.body || {};
  const nuevo = nombreSeguro(usuario);
  if (!/^[a-zA-Z0-9._-]{3,24}$/.test(nuevo)) {
    return res.status(400).json({ error: 'Entre 3 y 24 caracteres: letras, numeros, punto, guion o guion bajo.' });
  }
  const r = auth.renombrarUsuario(String(id), nuevo);
  if (!r.ok) return res.status(409).json({ error: r.error });
  res.json({ ok: true, usuario: nuevo, sinCambios: !!r.sinCambios });
});

app.post('/api/usuarios/borrar', soloDueno, (req, res) => {
  const { id } = req.body || {};
  if (String(id) === String(idDeSesion(req))) {
    return res.status(400).json({ error: 'No puedes borrarte a ti mismo.' });
  }
  const r = auth.borrarUsuario(String(id));
  if (!r.ok) return res.status(400).json(r);
  res.json({ ok: true });
});

/*
 * Qué entradas ve cada quien.
 *
 * Una entrada puede pedir un rol con "rol": "dueño" en entries.json. Sin ese
 * campo la ve todo el mundo, y ese valor por defecto no es pereza: las once
 * entradas que ya había no lo llevan, y si la ausencia significara "para
 * nadie" el portal se quedaría vacío para todos al desplegar esto.
 *
 * Y una advertencia para quien lea esto dentro de un año: ESCONDER NO ES
 * PROTEGER. Esto solo quita la ficha de la rejilla; quien sepa la dirección
 * puede teclearla igual. Quien tiene que negarse es el servicio de destino, y
 * PomboMail lo hace comprobando este mismo rol en su propio servidor.
 */
function visiblesPara(entries, perfil) {
  const rol = (perfil && perfil.rol) || 'user';
  return entries.filter((e) => !e.rol || e.rol === rol);
}

app.get('/', async (req, res) => {
  // no-cache, no "sin cabecera": el índice debe reflejar al instante los
  // cambios en entries.json, pero con ETag se resuelve en un 304 de 0 bytes.
  res.set('Cache-Control', 'no-cache');
  const ajustes = cargarAjustes();
  /* tiempo() ya trae su propia caché y nunca lanza, así que esperarlo aquí no
     cuesta una llamada por visita ni puede tumbar la portada. */
  const clima = await tiempo(ajustes.clima);
  /* El perfil se saca a su propia variable porque ahora hace dos cosas: pintar
     el menú de arriba y decidir qué fichas se pintan debajo. */
  const perfil = auth.perfilDe(idDeSesion(req)) ||
    { id: idDeSesion(req), usuario: auth.sesionDe(req).u, nombre: '', apellidos: '', foto: null };
  res.type('html').send(
    renderPage(visiblesPara(loadEntries(), perfil), clima, ajustes, listarFotos(),
      req.query.entrando === '1', perfil)
  );
});

// ── Cuenta ───────────────────────────────────────────────────────────────────

/*
 * El ID de quien tiene la sesión abierta.
 *
 * Los tokens anteriores al paso a identificar por ID no traen el campo `id`, y
 * sus cookies siguen siendo válidas hasta caducar. Para esos se resuelve por el
 * nombre, que es justo lo que hace el módulo de SSO compartido. Sin este
 * respaldo, todo lo de la cuenta se guardaba contra `undefined`.
 */
function idDeSesion(req) {
  const s = auth.sesionDe(req);
  if (!s) return null;
  return s.id || auth.idPorNombre(s.u) || null;
}

const PERFIL_DIR = path.join(__dirname, 'public', 'perfil');

/* Nombres de fichero acotados: acaban siendo rutas en disco y una barra o unos
   puntos de más sacarían la escritura de su carpeta. */
const nombreSeguro = (n) => String(n || '').replace(/[^a-zA-Z0-9._-]/g, '').replace(/^\.+/, '');

const EXT_POR_TIPO = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/gif': 'gif',
};

/* Recibe una imagen por PUT con el cuerpo crudo. Es lo mismo que hace
   l-archivos y por el mismo motivo: no hace falta multipart para un fichero. */
function recibirImagen(req, res, destino, maximo, alTerminar) {
  const tipo = String(req.headers['content-type'] || '').split(';')[0].trim();
  const ext = EXT_POR_TIPO[tipo];
  if (!ext) return res.status(415).json({ error: 'Solo imágenes (jpg, png, webp, avif o gif).' });

  const trozos = [];
  let total = 0;
  let cortado = false;

  req.on('data', (t) => {
    if (cortado) return;
    total += t.length;
    if (total > maximo) {
      cortado = true;
      res.status(413).json({ error: `La imagen no puede pasar de ${Math.round(maximo / 1048576)} MB.` });
      req.destroy();
      return;
    }
    trozos.push(t);
  });

  req.on('end', () => {
    if (cortado) return;
    if (!total) return res.status(400).json({ error: 'Imagen vacía.' });
    try {
      fs.mkdirSync(path.dirname(destino(ext)), { recursive: true });
      const f = destino(ext);
      fs.writeFileSync(f, Buffer.concat(trozos));
      alTerminar(path.basename(f));
    } catch (e) {
      res.status(500).json({ error: 'No he podido guardar: ' + e.message });
    }
  });
}

/*
 * La foto de quien tiene la sesión, para que la usen los demás servicios.
 *
 * Redirige en vez de servir el fichero: así la imagen sigue aprovechando la
 * caché larga de los estáticos, y el ?v= con la fecha hace que un cambio de
 * foto se vea en todas partes sin esperas. Va antes del static para que
 * /perfil/foto no se confunda con un fichero llamado "foto".
 */
app.get('/perfil/foto', (req, res) => {
  const quien = idDeSesion(req);
  const p = quien ? auth.perfilDe(quien) : null;
  if (!p || !p.foto) return res.status(404).end();
  res.set('Cache-Control', 'no-cache');
  /* Sin esto, un servicio con COEP —l-games— descarta la respuesta. */
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.redirect(302, `/perfil/${encodeURIComponent(p.foto)}?v=${versionPerfil(p.foto)}`);
});

app.get('/api/perfil', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(auth.perfilDe(idDeSesion(req)));
});

app.post('/api/perfil/datos', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión. Cierra sesión y vuelve a entrar.' });
  const { nombre, apellidos } = req.body || {};
  auth.actualizarPerfil(quien, {
    nombre: String(nombre || '').trim().slice(0, 40),
    apellidos: String(apellidos || '').trim().slice(0, 60),
  });
  res.json({ ok: true, perfil: auth.perfilDe(quien) });
});

app.post('/api/perfil/clave', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión. Cierra sesión y vuelve a entrar.' });
  const { actual, nueva } = req.body || {};

  /* Se pide la actual aunque ya haya sesión: si alguien se sienta delante de
     una pantalla desbloqueada, que no pueda dejarte fuera de tu propia cuenta. */
  if (!auth.comprobarClaveDe(quien, String(actual || ''))) {
    return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
  }
  if (String(nueva || '').length < 8) {
    return res.status(400).json({ error: 'La nueva debe tener al menos 8 caracteres.' });
  }
  auth.cambiarContrasena(quien, String(nueva));

  /* La sesión se renueva: la cookie vieja seguiría valiendo hasta caducar, y
     cambiar la contraseña debe servir justamente para cortar eso. */
  const p = auth.perfilDe(quien);
  const { token, duracion } = auth.crearSesion({ id: quien, nombre: p.usuario, rol: p.rol }, true);
  res.cookie(auth.COOKIE, token, auth.opcionesCookie(duracion));
  res.json({ ok: true });
});

app.post('/api/perfil/usuario', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión. Cierra sesión y vuelve a entrar.' });
  const nuevo = nombreSeguro((req.body || {}).usuario);

  if (!/^[a-zA-Z0-9._-]{3,24}$/.test(nuevo)) {
    return res.status(400).json({ error: 'Entre 3 y 24 caracteres: letras, números, punto, guion o guion bajo.' });
  }

  /*
   * Aquí ya no se propaga nada a los demás servicios, y esa es toda la gracia
   * del cambio a identificar por ID: el nombre es una etiqueta de este fichero
   * y nadie más lo usa para encontrar tus cosas. Antes esto movía la carpeta de
   * partidas de l-games y tocaba las bases de l-tcg y l-notes, con lo que
   * cualquier fallo a medias dejaba datos huérfanos.
   */
  const r = auth.renombrarUsuario(quien, nuevo);
  if (!r.ok) return res.status(409).json({ error: r.error });
  if (r.sinCambios) return res.json({ ok: true, sinCambios: true });

  /* La sesión se rehace para que el saludo no siga con el nombre viejo. El ID
     es el mismo, así que ninguna otra pantalla se entera del cambio. */
  const p = auth.perfilDe(quien);
  const { token, duracion } = auth.crearSesion({ id: quien, nombre: p.usuario, rol: p.rol }, true);
  res.cookie(auth.COOKIE, token, auth.opcionesCookie(duracion));
  res.json({ ok: true, usuario: nuevo });
});

app.put('/api/perfil/foto', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión. Cierra sesión y vuelve a entrar.' });
  const base = nombreSeguro(quien);
  recibirImagen(req, res,
    (ext) => path.join(PERFIL_DIR, `${base}.${ext}`),
    4 * 1024 * 1024,
    (fichero) => {
      /* Fuera las versiones con otra extensión, o quedarían dos fotos y se
         serviría la que no toca. */
      for (const ext of Object.values(EXT_POR_TIPO)) {
        const otra = path.join(PERFIL_DIR, `${base}.${ext}`);
        if (path.basename(otra) !== fichero) { try { fs.unlinkSync(otra); } catch {} }
      }
      /* Si el perfil no se actualiza, la imagen no puede quedarse suelta en el
         disco ni responderse un «ok» que no es tal: eso era lo que hacía que la
         página se recargase como si todo hubiera ido bien y la foto no
         apareciera por ningún lado. */
      if (!auth.actualizarPerfil(quien, { foto: fichero })) {
        try { fs.unlinkSync(path.join(PERFIL_DIR, fichero)); } catch {}
        return res.status(404).json({ error: 'No encuentro tu cuenta. Cierra sesión y vuelve a entrar.' });
      }
      res.json({ ok: true, foto: fichero, v: versionPerfil(fichero) });
    });
});

app.delete('/api/perfil/foto', (req, res) => {
  const quien = idDeSesion(req);
  if (!quien) return res.status(401).json({ error: 'No reconozco tu sesión. Cierra sesión y vuelve a entrar.' });
  const p = auth.perfilDe(quien);
  if (p && p.foto) {
    try { fs.unlinkSync(path.join(PERFIL_DIR, p.foto)); } catch {}
  }
  auth.actualizarPerfil(quien, { foto: null });
  res.json({ ok: true });
});

// ── Imágenes del widget ──────────────────────────────────────────────────────

/*
 * El pase de fotos de la pantalla de inicio lo ve todo el mundo, así que solo
 * lo cambia quien manda. El resto de la API de perfil no lleva guardia a
 * propósito: ahí cada uno toca lo suyo y nada más.
 */
function soloDueno(req, res, next) {
  if (!req.usuario || req.usuario.rol !== 'dueño') {
    return res.status(403).json({ error: 'Solo el dueño del portal puede cambiar esto.' });
  }
  next();
}

app.get('/api/widget/fotos', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ fotos: listarFotos() });
});

app.put('/api/widget/foto', soloDueno, (req, res) => {
  const nombre = nombreSeguro((req.query || {}).nombre) || String(Date.now());
  const base = nombre.replace(/\.[^.]+$/, '').slice(0, 48) || String(Date.now());
  recibirImagen(req, res,
    (ext) => {
      /* Sin pisar: dos fotos distintas pueden llamarse igual. */
      let intento = path.join(FOTOS_DIR, `${base}.${ext}`);
      for (let n = 2; fs.existsSync(intento); n++) {
        intento = path.join(FOTOS_DIR, `${base}-${n}.${ext}`);
      }
      return intento;
    },
    8 * 1024 * 1024,
    (fichero) => res.json({ ok: true, fichero, fotos: listarFotos() }));
});

app.delete('/api/widget/foto/:nombre', soloDueno, (req, res) => {
  const n = nombreSeguro(req.params.nombre);
  if (!n) return res.status(400).json({ error: 'Nombre no válido.' });
  try {
    fs.unlinkSync(path.join(FOTOS_DIR, n));
  } catch (e) {
    return res.status(404).json({ error: 'Esa imagen ya no está.' });
  }
  res.json({ ok: true, fotos: listarFotos() });
});

/* Para que la página se refresque sola sin recargarse entera. Devuelve también
   el icono ya resuelto: el mapa de dibujos vive aquí, y el cliente no tiene por
   qué saber traducir códigos WMO. */
app.get('/api/clima', async (req, res) => {
  const ajustes = cargarAjustes();
  const clima = await tiempo(ajustes.clima);
  res.set('Cache-Control', 'no-store');
  if (!clima) return res.status(503).json({ error: 'sin datos' });
  res.json({ ...clima, lugar: ajustes.clima.lugar, svg: ICONOS_CLIMA[clima.icono] || null });
});


/*
 * ── Terminal del VPS ──────────────────────────────────────────────────
 *
 * Pagina con xterm.js que conecta por WebSocket a /terminal/ws. En el
 * servidor, lib/terminal.js valida la sesion (solo dueno) y abre un PTY
 * con bash -l. Cada conexion es un proceso independiente.
 *
 * El HTML lleva version (?v=) en los estaticos para que un cambio en la
 * hoja o en el JS se vea sin tener que vaciar cache.
 */
app.get('/terminal', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const v = versionEstaticos();
  res.type('html').send(`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Terminal — lepayimio.es</title>
  <link rel="stylesheet" href="/vendor/xterm/xterm.css?v=${v}">
  <link rel="stylesheet" href="/terminal.css?v=${v}">
</head>
<body class="terminal-pagina">
  <header>
    <a href="/" class="volver">‹ inicio</a>
    <h1>Terminal <small>opencode disponible en el PATH</small></h1>
    <button id="reconectar" type="button" class="btn-suave" hidden>Reconectar</button>
  </header>
  <div id="terminal" class="terminal-wrap"></div>
  <script src="/vendor/xterm/xterm.js?v=${v}"></script>
  <script src="/vendor/xterm/xterm-addon-fit.js?v=${v}"></script>
  <script src="/terminal.js?v=${v}"></script>
</body>
</html>`);
});

app.use((req, res) => {
  res.status(404).type('html').send(
    `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>404 — lepayimio.es</title><link rel="stylesheet" href="/styles.css?v=${versionEstaticos()}"></head>
<body><main class="pantalla pantalla-404"><header class="reloj"><time class="hora">404</time>
<p class="fecha">Esa página no existe.</p></header>
<p class="vacio"><a class="volver" href="/">Volver al inicio</a></p></main></body></html>`
  );
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Índice escuchando en http://${HOST}:${PORT}`);
});
terminal.instalar(server);
