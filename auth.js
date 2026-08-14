'use strict';
/*
 * Usuarios y sesiones del portal.
 *
 * Este es el sitio donde vive la identidad de lepayimio.es. La idea es que sea
 * el único: los demás servicios tienen hoy su propia lista de usuarios, y la
 * cookie que se emite aquí va al dominio padre precisamente para que puedan
 * aceptarla en lugar de mantenerla.
 *
 * No hay dependencias. Node ya trae scrypt para las contraseñas y HMAC para
 * firmar, que es todo lo que hace falta; una librería de tokens añadiría
 * superficie y actualizaciones a cambio de ahorrar treinta líneas.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const USUARIOS_FILE = path.join(__dirname, 'data', 'usuarios.json');

/*
 * La clave de firma vive fuera del portal, en /etc, porque ya no es solo suya:
 * los demás servicios la leen para validar la sesión que emite este. Dejarla
 * dentro de data/ obligaría a darles acceso al directorio de la aplicación.
 */
const SECRETO_FILE = process.env.SSO_KEY_FILE || '/etc/lepayimio/sso.key';

const COOKIE = 'lepayimio_sesion';

/*
 * Dónde se publica la época de cada usuario para que TODOS los servicios
 * puedan comprobar la revocación.
 *
 * Fichero aparte y no usuarios.json por dos motivos: ese lleva los hashes y
 * es 0600 de www-data, y l-gym corre como el usuario lgym. Aquí no hay nada
 * secreto -- id y un número -- así que puede leerlo cualquiera.
 */
const EPOCAS_FILE = process.env.SSO_EPOCH_FILE || '/var/lib/lepayimio/epocas.json';
const HORAS_NORMAL = 12;
const DIAS_CONFIADO = 30;

// ── Secreto de firma ─────────────────────────────────────────────────────────

/* Se genera solo la primera vez y se guarda con permisos de solo-dueño. Si
   estuviera en el código, cualquiera que viera el repositorio podría fabricar
   sesiones válidas. */
function secreto() {
  try {
    return fs.readFileSync(SECRETO_FILE);
  } catch {
    const nuevo = crypto.randomBytes(48);
    fs.mkdirSync(path.dirname(SECRETO_FILE), { recursive: true });
    fs.writeFileSync(SECRETO_FILE, nuevo, { mode: 0o600 });
    return nuevo;
  }
}

const CLAVE = secreto();

// ── Contraseñas ──────────────────────────────────────────────────────────────

/*
 * scrypt y no un hash rápido: está pensado para costar memoria y tiempo, que es
 * lo que arruina un ataque por fuerza bruta contra el fichero si algún día se
 * filtra. Los parámetros van guardados junto al hash para poder subirlos más
 * adelante sin invalidar lo ya guardado.
 */
const N = 16384, R = 8, P = 1, LARGO = 64;

function hashear(contrasena) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.scryptSync(contrasena, sal, LARGO, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${sal.toString('base64')}$${hash.toString('base64')}`;
}

function comprobar(contrasena, guardado) {
  try {
    const [tipo, n, r, p, sal, hash] = String(guardado).split('$');
    if (tipo !== 'scrypt') return false;
    const esperado = Buffer.from(hash, 'base64');
    const calculado = crypto.scryptSync(contrasena, Buffer.from(sal, 'base64'),
      esperado.length, { N: Number(n), r: Number(r), p: Number(p) });
    /* En tiempo constante: comparar con === permite adivinar el hash byte a
       byte midiendo lo que tarda en decir que no. */
    return crypto.timingSafeEqual(esperado, calculado);
  } catch {
    return false;
  }
}

// ── Fichero de usuarios ──────────────────────────────────────────────────────

/*
 * El fichero está indexado por ID, no por nombre de usuario.
 *
 * La diferencia importa: el ID no cambia nunca y es lo que usan los demás
 * servicios para saber de quién es cada cosa —las partidas, la colección, el
 * vault—, mientras que el nombre es una etiqueta que su dueño puede cambiar
 * cuando quiera. Cuando eran lo mismo, renombrarse obligaba a ir servicio por
 * servicio moviendo carpetas y filas, y cualquier fallo a mitad dejaba datos
 * huérfanos.
 *
 * El primer usuario tiene por ID su propio nombre, "Lepayo", a propósito: así
 * todo lo que ya existía bajo ese nombre siguió valiendo sin mover un byte.
 * Los siguientes llevan número.
 */
function leerUsuarios() {
  let datos;
  try {
    datos = JSON.parse(fs.readFileSync(USUARIOS_FILE, 'utf8'));
  } catch {
    return {};
  }

  /* Formato antiguo: la clave era el nombre y no había campo `usuario`. Se
     migra al vuelo y se guarda, para no arrastrar dos formatos. */
  let migrado = false;
  for (const [clave, u] of Object.entries(datos)) {
    if (!u.usuario) { u.usuario = clave; migrado = true; }
  }
  if (migrado) {
    try { guardarUsuarios(datos); } catch { /* se reintentará al siguiente cambio */ }
  }
  return datos;
}

/* Del nombre que alguien escribe al ID que manda. Sin distinguir mayúsculas:
   quien se registró como "Lepayo" espera entrar escribiendo "lepayo". */
function idPorNombre(nombre) {
  const buscado = String(nombre || '').toLowerCase();
  for (const [id, u] of Object.entries(leerUsuarios())) {
    if (String(u.usuario || id).toLowerCase() === buscado) return id;
  }
  return null;
}

/* El siguiente ID libre. Numérico y creciente; se salta el del primer usuario,
   que es un nombre y no un número. */
function siguienteId() {
  const usados = Object.keys(leerUsuarios())
    .map((k) => parseInt(k, 10))
    .filter((n) => Number.isInteger(n));
  return String((usados.length ? Math.max(...usados) : 1) + 1);
}

// ── Épocas: el interruptor que invalida sesiones ─────────────────────────────

/* La época vigente de alguien. Sin campo = 1, que es la de las cuentas que
   existían antes de que esto se inventara. */
function epocaDe(id) {
  const u = leerUsuarios()[id];
  return Number((u && u.epoca) || 1);
}

/* Vuelca id -> época para que la lean los demás servicios. Se escribe aparte
   y se renombra: los otros seis procesos leen este fichero en cada petición y
   no pueden encontrárselo a medio escribir. */
function publicarEpocas(extra) {
  /* Se parte de lo ya publicado y no de cero: así sobreviven las lápidas de
     los usuarios borrados (ver borrarUsuario). Los usuarios vivos pisan ese
     valor con el suyo, y `extra` pisa a todos. */
  const mapa = leerEpocas() || {};
  for (const [id, u] of Object.entries(leerUsuarios())) mapa[id] = Number(u.epoca || 1);
  if (extra) for (const [id, e] of Object.entries(extra)) mapa[id] = Number(e);
  try {
    fs.mkdirSync(path.dirname(EPOCAS_FILE), { recursive: true });
    const tmp = EPOCAS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(mapa) + '\n', { mode: 0o644 });
    fs.renameSync(tmp, EPOCAS_FILE);
  } catch (e) {
    console.error('[sso] no he podido publicar las épocas:', e.message);
  }
}

/* Sube la época: todo lo firmado antes deja de valer al instante. */
function cerrarSesiones(id) {
  const usuarios = leerUsuarios();
  if (!usuarios[id]) return false;
  usuarios[id].epoca = Number(usuarios[id].epoca || 1) + 1;
  guardarUsuarios(usuarios);
  publicarEpocas();
  return true;
}

function guardarUsuarios(usuarios) {
  fs.mkdirSync(path.dirname(USUARIOS_FILE), { recursive: true });
  /* Se escribe aparte y se renombra: un corte a mitad de escritura dejaría el
     fichero de usuarios truncado y a nadie podría entrar. */
  const tmp = USUARIOS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(usuarios, null, 2) + '\n', { mode: 0o600 });

  /* Conserva el dueño que ya tenía el fichero.

     Si esto lo ejecuta root -- un script de mantenimiento, una prueba desde
     la consola -- el fichero nuevo quedaría suyo y el portal, que corre como
     www-data, dejaría de poder leer sus propios usuarios. Y no falla de forma
     ruidosa: leerUsuarios devuelve {}, con lo que no existe nadie, el perfil
     sale vacío y nadie es dueño de nada. Cuesta más encontrarlo que arreglarlo. */
  try {
    const antes = fs.statSync(USUARIOS_FILE);
    fs.chownSync(tmp, antes.uid, antes.gid);
  } catch { /* la primera vez no hay fichero previo al que parecerse */ }

  fs.renameSync(tmp, USUARIOS_FILE);
}

/* `id` solo se pasa para el primer usuario, al que se le dio su propio nombre
   como ID. Los demás lo reciben automáticamente.

   Nace 'user': entra, usa las apps y manda en lo suyo. El 'dueño' se da a
   mano, y es el único que toca lo que ve todo el mundo. */
function crearUsuario(nombre, contrasena, rol = 'user', id = null) {
  const usuarios = leerUsuarios();
  if (idPorNombre(nombre)) return { ok: false, error: 'Ya hay un usuario con ese nombre.' };
  const clave = id || siguienteId();
  if (usuarios[clave]) return { ok: false, error: 'Ese ID ya está ocupado.' };
  usuarios[clave] = {
    usuario: nombre,
    hash: hashear(contrasena),
    rol,
    creado: new Date().toISOString(),
    epoca: 1,
  };
  guardarUsuarios(usuarios);
  publicarEpocas();
  return { ok: true, id: clave };
}

/* Todo lo de aquí va por ID: es lo que no cambia. */
function actualizarPerfil(id, datos) {
  const usuarios = leerUsuarios();
  const u = usuarios[id];
  if (!u) return false;
  for (const campo of ['nombre', 'apellidos', 'foto']) {
    if (datos[campo] !== undefined) u[campo] = datos[campo];
  }
  guardarUsuarios(usuarios);
  return true;
}

const perfilDe = (id) => {
  const u = leerUsuarios()[id];
  if (!u) return null;
  /* Nunca sale el hash de aquí: esto se serializa a la página. */
  return {
    id,
    usuario: u.usuario || id,
    nombre: u.nombre || '',
    apellidos: u.apellidos || '',
    foto: u.foto || null,
    /* Por defecto el rol MAS ESTRECHO, no el mas ancho. Un registro sin
       campo `rol` -- por ejemplo uno que venga del formato antiguo, que la
       migracion de leerUsuarios no rellena -- se convertia en dueño solo.
       Un campo que falta no puede regalar permisos. */
    rol: u.rol || 'user',
  };
};

/*
 * Renombrar, que ahora es lo que debería haber sido siempre: cambiar una
 * etiqueta.
 *
 * Antes esto obligaba a ir servicio por servicio moviendo la carpeta de
 * partidas y actualizando filas, porque el nombre era la identidad. Con el ID
 * separado, los demás servicios ni se enteran: siguen encontrando lo tuyo por
 * un valor que no ha cambiado.
 */
function renombrarUsuario(id, nuevo) {
  const usuarios = leerUsuarios();
  const u = usuarios[id];
  if (!u) return { ok: false, error: 'No existe ese usuario.' };
  if ((u.usuario || id) === nuevo) return { ok: true, sinCambios: true };

  const ocupado = idPorNombre(nuevo);
  if (ocupado && ocupado !== id) return { ok: false, error: 'Ya hay un usuario con ese nombre.' };

  u.usuario = nuevo;
  u.renombrado = new Date().toISOString();
  guardarUsuarios(usuarios);
  return { ok: true };
}

/* Cuántos dueños quedan. Sirve para no quedarse sin ninguno, que dejaría el
   portal sin nadie capaz de crear usuarios ni recuperar el mando. */
function cuantosDuenos() {
  let n = 0;
  for (const u of Object.values(leerUsuarios())) if ((u.rol || 'user') === 'dueño') n++;
  return n;
}

function cambiarRol(id, rol) {
  if (rol !== 'user' && rol !== 'dueño') return { ok: false, error: 'Rol desconocido.' };
  const usuarios = leerUsuarios();
  const u = usuarios[id];
  if (!u) return { ok: false, error: 'No existe ese usuario.' };
  if ((u.rol || 'user') === rol) return { ok: true, sinCambios: true };
  if (rol === 'user' && (u.rol || 'user') === 'dueño' && cuantosDuenos() <= 1) {
    return { ok: false, error: 'Es el único dueño: dale el mando a otro antes de quitárselo.' };
  }

  u.rol = rol;
  /* El rol viaja DENTRO del token, y los demás servicios lo leen de ahí. Sin
     subir la época, a quien acaban de quitarle el mando le seguiría valiendo
     la cookie que dice que lo tiene, hasta treinta días. */
  u.epoca = Number(u.epoca || 1) + 1;
  guardarUsuarios(usuarios);
  publicarEpocas();
  return { ok: true };
}

function borrarUsuario(id) {
  const usuarios = leerUsuarios();
  const u = usuarios[id];
  if (!u) return { ok: false, error: 'No existe ese usuario.' };
  if ((u.rol || 'user') === 'dueño' && cuantosDuenos() <= 1) {
    return { ok: false, error: 'Es el único dueño: no puedes borrarlo.' };
  }

  /* La lápida. Al borrarlo desaparece de usuarios.json, así que sin dejar
     rastro en el fichero de épocas verificar() no tendría con qué comparar y
     su cookie seguiría abriendo los otros ocho sitios hasta caducar. Se
     publica la época SUBIDA, que no coincidirá con la de ningún token suyo. */
  const tumba = Number(u.epoca || 1) + 1;
  delete usuarios[id];
  guardarUsuarios(usuarios);
  publicarEpocas({ [id]: tumba });
  return { ok: true };
}

function cambiarContrasena(id, contrasena) {
  const usuarios = leerUsuarios();
  if (!usuarios[id]) return false;
  usuarios[id].hash = hashear(contrasena);
  usuarios[id].cambiada = new Date().toISOString();
  /* Subir la época es lo que de verdad corta las sesiones abiertas. Antes se
     reemitía la cookie del navegador que hacía el cambio y ya, pero el token
     viejo seguía siendo válido en cualquier otro sitio hasta caducar -- y con
     'confiar en este dispositivo' eso son treinta días. */
  usuarios[id].epoca = Number(usuarios[id].epoca || 1) + 1;
  guardarUsuarios(usuarios);
  publicarEpocas();
  return true;
}

/*
 * Cuando se ve a alguien, se anota.
 *
 * Es lo que distingue una cuenta viva de una que lleva meses parada, y sin
 * guardarlo no hay forma de saberlo: las sesiones son tokens firmados y no
 * dejan rastro en ningun sitio.
 *
 * No vale con anotarlo al entrar por el formulario: las sesiones duran hasta
 * treinta dias, asi que quien ya estuviera dentro no volveria a pasar por ahi
 * en un mes y saldria como que no ha entrado nunca. Se anota tambien con la
 * sesion ya abierta, pero como mucho una vez cada diez minutos: este fichero
 * se reescribe entero en cada escritura y no compensa hacerlo en cada
 * peticion por un dato que se mira de tarde en tarde.
 *
 * Solo la ultima vez, no un historial: para lo que sirve —ver de un vistazo
 * quien no aparece— basta, y un historial aqui dentro crece sin freno.
 */
const CADA_CUANTO_ANOTO = 10 * 60 * 1000;

function anotarAcceso(id, siempre) {
  const usuarios = leerUsuarios();
  const u = usuarios[id];
  if (!u) return false;

  const anterior = Date.parse(u.ultimoAcceso || '') || 0;
  if (!siempre && Date.now() - anterior < CADA_CUANTO_ANOTO) return false;

  u.ultimoAcceso = new Date().toISOString();
  guardarUsuarios(usuarios);
  return true;
}


/*
 * Comprueba nombre y contraseña, y devuelve la identidad: el ID por delante,
 * que es lo que va a viajar en la sesión.
 *
 * Cuando el usuario no existe se calcula un hash igualmente contra una sal
 * falsa: si no, responder al instante delataría qué nombres existen.
 */
function autenticar(nombre, contrasena) {
  const id = idPorNombre(nombre);
  if (!id) {
    hashear(String(contrasena || ''));
    return null;
  }
  const u = leerUsuarios()[id];
  if (!comprobar(String(contrasena || ''), u.hash)) return null;
  /* 'user' por defecto, por el mismo motivo que en perfilDe: este rol viaja
     dentro del token y lo leen todos los servicios. */
  return { id, nombre: u.usuario || id, rol: u.rol || 'user' };
}

/* Para comprobar la contraseña de quien ya tiene sesión, que se identifica por
   ID y no por el nombre que pueda haberse cambiado hace un segundo. */
function comprobarClaveDe(id, contrasena) {
  const u = leerUsuarios()[id];
  if (!u) return false;
  return comprobar(String(contrasena || ''), u.hash);
}

// ── Sesiones ─────────────────────────────────────────────────────────────────

const b64 = (b) => Buffer.from(b).toString('base64url');

/*
 * Token propio: cuerpo en JSON y firma HMAC-SHA256, separados por un punto. Es
 * lo mismo que hace un JWT quitándole la cabecera negociable, que es justo la
 * parte de la que salen sus problemas —nadie puede pedir aquí que la firma sea
 * "none" porque el algoritmo no se lee del token, está fijado en el código.
 */
function firmar(datos) {
  const cuerpo = b64(JSON.stringify(datos));
  const firma = crypto.createHmac('sha256', CLAVE).update(cuerpo).digest('base64url');
  return cuerpo + '.' + firma;
}

function verificar(token) {
  try {
    const [cuerpo, firma] = String(token || '').split('.');
    if (!cuerpo || !firma) return null;
    const esperada = crypto.createHmac('sha256', CLAVE).update(cuerpo).digest('base64url');
    const a = Buffer.from(firma), b = Buffer.from(esperada);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const datos = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
    if (!datos.exp || Date.now() > datos.exp) return null;

    /* Revocación. Un token sin época es de antes de que esto existiera y se
       trata como la 1. Si del usuario no sabemos nada, no se corta nada: ver
       el porqué en leerEpocas. */
    const quien = String(datos.id || datos.u || '');
    const vigente = leerEpocas()[quien];
    if (vigente !== undefined && Number(datos.e || 1) !== Number(vigente)) return null;

    return datos;
  } catch {
    return null;
  }
}

/*
 * El token lleva el ID y el nombre. El ID es con lo que cada servicio busca lo
 * tuyo; el nombre va solo para poder saludarte sin ir a buscarlo, y puede
 * quedarse anticuado si te renombras con la sesión abierta — por eso ningún
 * servicio debe fiarse de él para nada que importe.
 */
function crearSesion(usuario, confiado) {
  const duracion = confiado
    ? DIAS_CONFIADO * 24 * 3600 * 1000
    : HORAS_NORMAL * 3600 * 1000;
  return {
    token: firmar({
      id: usuario.id,
      u: usuario.nombre,
      rol: usuario.rol,
      conf: !!confiado,
      /* La época con la que nace la sesión. Cuando la del usuario avance,
         este token dejará de coincidir y morirá esté donde esté. */
      e: epocaDe(usuario.id),
      exp: Date.now() + duracion,
    }),
    duracion,
  };
}

/*
 * La cookie va al dominio padre a propósito: así l-notes, l-games, l-tcg y
 * l-archivos podrán leerla y dar por buena la sesión sin pedir nada, que es
 * todo el sentido de tener un login único.
 */
const opcionesCookie = (duracion) => ({
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  domain: '.lepayimio.es',
  path: '/',
  maxAge: duracion,
});

/*
 * Las épocas publicadas. Se lee en cada comprobación a propósito: cachearlo
 * haría que revocar tardase en surtir efecto, que es justo lo contrario de
 * lo que se quiere. Son treinta bytes en la caché del sistema de ficheros.
 *
 * Si el fichero falta o está roto se devuelve vacío y NO se corta la sesión
 * de nadie. Perder la revocación es malo; dejar los nueve sitios sin entrar
 * por un fichero de treinta bytes es peor.
 */
function leerEpocas() {
  try {
    return JSON.parse(fs.readFileSync(EPOCAS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

const sesionDe = (req) => verificar((req.cookies || {})[COOKIE]);

/* Al arrancar se republica, para que el fichero exista y esté al día aunque
   se haya tocado usuarios.json a mano. */
publicarEpocas();

module.exports = {
  COOKIE, DIAS_CONFIADO, HORAS_NORMAL,
  crearUsuario, anotarAcceso, cambiarContrasena, leerUsuarios, autenticar, comprobarClaveDe,
  idPorNombre, siguienteId,
  actualizarPerfil, perfilDe, renombrarUsuario,
  crearSesion, verificar, sesionDe, opcionesCookie,
  epocaDe, publicarEpocas, cerrarSesiones,
  cambiarRol, borrarUsuario, cuantosDuenos,
};
