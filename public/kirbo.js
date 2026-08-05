'use strict';
/*
 * Kirbo, flotando en el agua de la pantalla de inicio.
 *
 * Va sobre el flotador, se deja arrastrar, lo mueven las mismas olas que se
 * ven, rebota en los bordes y pasa por DEBAJO de los iconos, del reloj y del
 * dock: es decorado, no un obstaculo.
 *
 * Se apoya en lo que agua.js publica cuando arranca:
 *   __agua.onda(x, y)         suelta una onda ahi
 *   __agua.superficie(x, y)   que altura y que cuesta hay en ese punto
 *
 * Si el agua no llega a arrancar -- sin WebGL, imagen que no carga, o alguien
 * que pidio menos movimiento -- esto no se enciende y la pagina se queda como
 * estaba. Kirbo sin agua no tiene sentido.
 */
(function () {
  var IMG = '/kirbo.png';

  var LADO = 118;          // px de ancho en pantalla
  var DERIVA = 11;         // px por segundo a los que vaga cuando nadie lo toca
  var EMPUJE = 190;        // cuanto lo mueven las cuestas de la ola
  var ROZAMIENTO = 0.86;   // por segundo; sin esto no para nunca
  var TOPE = 260;          // px/s, para que un lanzamiento no lo dispare
  var REBOTE = 0.62;       // cuanta velocidad conserva al chocar con un borde
  var BAMBOLEO = 1.7;      // cuanto sube y baja con la ola
  var GIRO = 26;           // grados de inclinacion por unidad de cuesta
  var ESTELA = 34;         // px de recorrido entre onda y onda al arrastrarlo

  function arranca() {
    if (!window.__agua) return;
    if (document.getElementById('kirbo')) return;

    var el = document.createElement('img');
    el.id = 'kirbo';
    el.src = IMG;
    el.alt = '';
    el.draggable = false;
    el.decoding = 'async';
    document.body.appendChild(el);

    var x = 0, y = 0;              // centro, en px de pantalla
    var vx = 0, vy = 0;
    /* Hacia donde vaga cuando nadie lo toca. Cambia de sentido al chocar: si
       fuera siempre el mismo, rebotaria contra la pared y la propia deriva lo
       devolveria contra ella, quedandose ahi pegado dando tumbos. Se vio en la
       simulacion, con una corriente sostenida hacia un lado. */
    var derivaX = DERIVA;
    var giroSuave = 0;
    var alto = LADO;               // se ajusta al cargar, con la proporcion real

    var arrastrando = false;
    var agarreX = 0, agarreY = 0;
    var ultimoRastroX = 0, ultimoRastroY = 0;
    var ultimoTiempo = 0, ultimoX = 0, ultimoY = 0;

    function limites() {
      return {
        minX: LADO / 2,
        maxX: window.innerWidth - LADO / 2,
        minY: alto / 2,
        maxY: window.innerHeight - alto / 2,
      };
    }

    el.addEventListener('load', function () {
      alto = LADO * (el.naturalHeight / el.naturalWidth);
      // Empieza a un lado, a media altura, y no en el centro: en el centro tapa
      // el reloj nada mas entrar y parece un fallo.
      x = Math.min(window.innerWidth * 0.22, window.innerWidth - LADO);
      y = window.innerHeight * 0.62;
      vx = DERIVA;
      el.style.width = LADO + 'px';
      el.classList.add('puesto');
      requestAnimationFrame(cuadro);
    });

    // ── Arrastre ──────────────────────────────────────────────────────────────

    el.addEventListener('pointerdown', function (ev) {
      arrastrando = true;
      el.setPointerCapture(ev.pointerId);
      el.classList.add('agarrado');
      agarreX = ev.clientX - x;
      agarreY = ev.clientY - y;
      ultimoTiempo = ev.timeStamp;
      ultimoX = ev.clientX;
      ultimoY = ev.clientY;
      ultimoRastroX = x;
      ultimoRastroY = y;
      ev.preventDefault();
    });

    el.addEventListener('pointermove', function (ev) {
      if (!arrastrando) return;
      x = ev.clientX - agarreX;
      y = ev.clientY - agarreY;

      /* La velocidad al soltar sale de los ultimos milisegundos, no de todo el
         arrastre: lo que importa es como iba la mano al final, que es lo que
         uno espera que herede. */
      var dt = (ev.timeStamp - ultimoTiempo) / 1000;
      if (dt > 0.004) {
        vx = (ev.clientX - ultimoX) / dt;
        vy = (ev.clientY - ultimoY) / dt;
        ultimoTiempo = ev.timeStamp;
        ultimoX = ev.clientX;
        ultimoY = ev.clientY;
      }

      // Va dejando ondas por donde pasa, como algo que se arrastra por el agua.
      var dx = x - ultimoRastroX, dy = y - ultimoRastroY;
      if (dx * dx + dy * dy > ESTELA * ESTELA) {
        window.__agua.onda(x, y + alto * 0.3);
        ultimoRastroX = x;
        ultimoRastroY = y;
      }
    });

    function soltar(ev) {
      if (!arrastrando) return;
      arrastrando = false;
      el.classList.remove('agarrado');
      try { el.releasePointerCapture(ev.pointerId); } catch (e) {}
      // Un lanzamiento fuerte se queda en algo razonable
      var v = Math.sqrt(vx * vx + vy * vy);
      if (v > TOPE) { vx = vx / v * TOPE; vy = vy / v * TOPE; }
      window.__agua.onda(x, y + alto * 0.3);
    }
    el.addEventListener('pointerup', soltar);
    el.addEventListener('pointercancel', soltar);

    // ── El bucle ──────────────────────────────────────────────────────────────

    var anterior = 0;
    var desdeOnda = 0;

    function cuadro(ahora) {
      var dt = anterior ? Math.min((ahora - anterior) / 1000, 0.05) : 0.016;
      anterior = ahora;

      // La linea de flotacion: se mide en la base, donde el flotador toca el agua.
      var s = window.__agua.superficie(x, y + alto * 0.3);

      if (!arrastrando) {
        /* Las cuestas de la ola lo empujan, igual que el agua empuja de verdad
           a algo que flota: cuesta abajo. */
        vx -= s.pendX * EMPUJE * dt;
        vy -= s.pendY * EMPUJE * dt;

        // Un poco de vagar suyo, para que no se quede quieto cuando el agua calla
        vx += (derivaX - vx) * 0.35 * dt;

        var freno = Math.pow(ROZAMIENTO, dt);
        vx *= freno;
        vy *= freno;

        x += vx * dt;
        y += vy * dt;

        var l = limites();
        if (x < l.minX) {
          x = l.minX; vx = Math.abs(vx) * REBOTE + 4;
          derivaX = Math.abs(DERIVA);          // ahora vaga hacia el otro lado
          chapoteo();
        } else if (x > l.maxX) {
          x = l.maxX; vx = -Math.abs(vx) * REBOTE - 4;
          derivaX = -Math.abs(DERIVA);
          chapoteo();
        }
        if (y < l.minY) { y = l.minY; vy = Math.abs(vy) * REBOTE; chapoteo(); }
        else if (y > l.maxY) { y = l.maxY; vy = -Math.abs(vy) * REBOTE; chapoteo(); }

        /* Moviendose deja algo de rastro, pero mucho menos que arrastrandolo:
           una onda cada pocos segundos basta para que se vea que esta en el
           agua y no pegado al fondo. */
        desdeOnda += Math.sqrt(vx * vx + vy * vy) * dt;
        if (desdeOnda > 150) {
          desdeOnda = 0;
          window.__agua.onda(x, y + alto * 0.3);
        }
      }

      /* Sube y baja con la ola, y se inclina con la cuesta. El giro se suaviza
         porque la pendiente cambia de golpe cuando pasa una cresta, y sin
         suavizar da un tiron feo. */
      var objetivo = Math.max(-22, Math.min(22, s.pendX * GIRO));
      giroSuave += (objetivo - giroSuave) * Math.min(1, dt * 7);

      var subida = s.altura * BAMBOLEO;
      el.style.transform =
        'translate3d(' + Math.round(x - LADO / 2) + 'px,'
                       + Math.round(y - alto / 2 + subida) + 'px, 0)'
        + ' rotate(' + giroSuave.toFixed(2) + 'deg)';

      requestAnimationFrame(cuadro);
    }

    function chapoteo() {
      window.__agua.onda(x, y + alto * 0.3);
    }

    /* Al girar el movil o cambiar el tamano de la ventana, Kirbo puede quedarse
       fuera de la pantalla y no volver nunca: los limites cambian pero el ya
       esta al otro lado. */
    window.addEventListener('resize', function () {
      var l = limites();
      x = Math.max(l.minX, Math.min(l.maxX, x));
      y = Math.max(l.minY, Math.min(l.maxY, y));
    });
  }

  // agua.js avisa cuando esta listo; si ya lo estaba, se arranca sin esperar.
  if (window.__agua) arranca();
  else window.addEventListener('agua-lista', arranca, { once: true });
})();
