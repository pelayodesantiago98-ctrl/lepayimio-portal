'use strict';
/*
 * El tiempo, de Open-Meteo.
 *
 * Se eligió porque no pide clave ni registro: una clave en un sitio que no
 * tiene usuarios sería un secreto más que guardar y rotar a cambio de nada.
 *
 * Lo consulta el servidor y no el navegador, por dos motivos: así la respuesta
 * se cachea una vez para todas las visitas en lugar de una por pestaña, y el
 * widget sigue funcionando con un bloqueador de por medio, que vería una
 * llamada a un dominio de terceros y podría cortarla.
 */

const CADA = 15 * 60 * 1000;   // la temperatura no cambia en menos de eso
const REINTENTO = 60 * 1000;   // si falla, no machacar la API cada visita

let cache = null;   // { dato, hasta }

/*
 * Códigos WMO agrupados. La tabla completa tiene 28 valores y distinguir entre
 * "llovizna ligera" y "llovizna moderada" no aporta nada en un icono de 40 px,
 * así que se juntan en siete familias.
 */
function interpretar(codigo, esDeDia) {
  if (codigo === 0) return { icono: esDeDia ? 'sol' : 'luna', texto: 'Despejado' };
  if (codigo <= 2) return { icono: esDeDia ? 'sol-nubes' : 'luna-nubes', texto: 'Poco nuboso' };
  if (codigo === 3) return { icono: 'nube', texto: 'Nublado' };
  if (codigo <= 48) return { icono: 'niebla', texto: 'Niebla' };
  if (codigo <= 57) return { icono: 'lluvia', texto: 'Llovizna' };
  if (codigo <= 67) return { icono: 'lluvia', texto: 'Lluvia' };
  if (codigo <= 77) return { icono: 'nieve', texto: 'Nieve' };
  if (codigo <= 82) return { icono: 'lluvia', texto: 'Chubascos' };
  if (codigo <= 86) return { icono: 'nieve', texto: 'Chubascos de nieve' };
  return { icono: 'tormenta', texto: 'Tormenta' };
}

async function consultar({ lat, lon }) {
  const url = 'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}` +
    '&current=temperature_2m,weather_code,is_day' +
    '&daily=temperature_2m_max,temperature_2m_min' +
    '&timezone=auto&forecast_days=1';

  /* Sin tiempo límite, una API que no responde deja la petición del navegador
     colgada hasta que se rinda el sistema operativo. */
  const corte = AbortSignal.timeout(6000);
  const res = await fetch(url, { signal: corte, headers: { 'User-Agent': 'lepayimio.es' } });
  if (!res.ok) throw new Error('Open-Meteo respondió ' + res.status);

  const c = await res.json();
  const actual = c.current || {};
  const dia = c.daily || {};
  const { icono, texto } = interpretar(Number(actual.weather_code), actual.is_day === 1);

  return {
    grados: Math.round(Number(actual.temperature_2m)),
    maxima: Math.round(Number((dia.temperature_2m_max || [])[0])),
    minima: Math.round(Number((dia.temperature_2m_min || [])[0])),
    icono,
    texto,
  };
}

/*
 * Devuelve el tiempo o null. Nunca lanza: un fallo de red no puede tumbar la
 * portada, y el widget ya sabe esconderse si no hay dato.
 *
 * Cuando falla se conserva el último dato bueno: un tiempo de hace media hora
 * es infinitamente mejor que un hueco, y a nadie le importa ese desfase.
 */
async function tiempo(config) {
  if (cache && Date.now() < cache.hasta) return cache.dato;
  try {
    const dato = await consultar(config);
    cache = { dato, hasta: Date.now() + CADA };
    return dato;
  } catch (err) {
    console.error('No he podido consultar el tiempo: ' + err.message);
    if (cache) {
      cache.hasta = Date.now() + REINTENTO;
      return cache.dato;
    }
    cache = { dato: null, hasta: Date.now() + REINTENTO };
    return null;
  }
}

module.exports = { tiempo };
