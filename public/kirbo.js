'use strict';
/*
 * Kirbo, flotando en el agua de la pantalla de inicio.
 *
 * Se comporta como un disco de air hockey: quieto donde lo dejes, meciendose
 * con el oleaje, hasta que el raton lo golpea. Entonces sale en la direccion
 * del golpe y con la fuerza del golpe -- un roce lo mueve despacio, un manotazo
 * lo cruza de lado a lado -- va frenando y rebota en los bordes. Tambien se
 * puede coger y arrastrar manteniendo pulsado.
 *
 * Pasa por DEBAJO de los iconos, del reloj y del dock: es decorado, no un
 * obstaculo.
 *
 * Se apoya en lo que agua.js publica al arrancar:
 *   __agua.onda(x, y)         suelta una onda ahi
 *   __agua.superficie(x, y)   que altura y que cuesta hay en ese punto
 */
(function () {
  var IMG = '/kirbo.png';

  var LADO = 118;          // px de ancho en pantalla
  var RADIO_MAZO = 26;     // el cursor no es un punto: tiene su propio bulto

  /* Cuanta velocidad del raton se le pega. Por encima de 1 saldria mas rapido
     que el propio raton, que se lee como un rebote elastico raro. */
  var TRANSFERENCIA = 0.8;
  var GOLPE_MINIMO = 40;   // px/s por debajo de los cuales solo roza
  var TOPE = 1600;         // px/s: un manotazo no lo dispara fuera de control

  /* Frenada: en un segundo conserva el 62%, que deja un deslizamiento largo de
     disco sobre hielo en vez de una parada seca. */
  var ROZAMIENTO = 0.62;
  var QUIETO = 5;          // px/s por debajo de los cuales se da por parado
  var REBOTE = 0.68;

  /* El oleaje de fondo. Dos periodos que no encajan entre si, porque uno solo
     -- por lento que sea -- se lee enseguida como lo que es, un seno. */
  var OLA_ALTA = 5.5;      // px que sube y baja
  var OLA_LENTA = 0.23;    // vueltas por segundo
  var OLA_RAPIDA = 0.41;
  var BALANCEO = 2.6;      // grados que se inclina con el oleaje

  var MECEO = 110;         // cuanto le mueven las ondas que pasan
  var BAMBOLEO = 0.9;      // cuanto le suben
  var GIRO = 13;
  var BLANDURA = 0.05;     // cuanto se aplasta y se estira
  var ESTELA = 30;         // px entre onda y onda cuando se desplaza

  function arranca() {
    if (!window.__agua || document.getElementById('kirbo')) return;

    var caja = document.createElement('div');
    caja.id = 'kirbo';

    var cuerpo = document.createElement('img');
    cuerpo.className = 'cuerpo';
    cuerpo.src = IMG;
    cuerpo.alt = '';
    cuerpo.draggable = false;

    /* El reflejo: la misma imagen del reves, borrosa y desvanecida hacia abajo,
       con su propio vaiven un poco por detras. El agua no devuelve una copia
       quieta. */
    /* El reflejo va dentro de una caja con recorte: asi solo asoma la parte de
       abajo -- el flotador tocando el agua -- y no el cuerpo entero del reves,
       que se leia como una segunda copia mas que como un reflejo. */
    var cajaReflejo = document.createElement('div');
    cajaReflejo.className = 'reflejo-caja';

    var reflejo = document.createElement('img');
    reflejo.className = 'reflejo';
    reflejo.src = IMG;
    reflejo.alt = '';
    reflejo.draggable = false;
    reflejo.setAttribute('aria-hidden', 'true');

    cajaReflejo.appendChild(reflejo);
    caja.appendChild(cajaReflejo);
    caja.appendChild(cuerpo);
    document.body.appendChild(caja);

    var x = 0, y = 0, vx = 0, vy = 0;
    var giroSuave = 0;
    var alto = LADO;
    var fase = Math.random() * 6.283;

    /*
     * Cuanto oleaje se le nota, de 0 a 1.
     *
     * Un golpe lo pone a cero y vuelve a 1 poco a poco. El vaiven de la ola
     * tiene sentido en algo que flota quieto, pero encima de un disco que
     * acaba de salir disparado se lee como un temblor: dos movimientos a la
     * vez que no tienen nada que ver el uno con el otro.
     *
     * Ademas baja solo mientras se desplaza rapido, asi que se recupera segun
     * frena, y para cuando esta parado ya vuelve a mecerse del todo.
     */
    var calma = 1;

    var arrastrando = false;
    var agarreX = 0, agarreY = 0;
    var rastroX = 0, rastroY = 0;
    var ultimoT = 0, ultimoPX = 0, ultimoPY = 0;

    var soltandoYo = false;
    function miOnda(ox, oy) {
      soltandoYo = true;
      window.__agua.onda(ox, oy);
      soltandoYo = false;
    }

    function limites() {
      return { minX: LADO / 2, maxX: window.innerWidth - LADO / 2,
               minY: alto / 2, maxY: window.innerHeight - alto / 2 };
    }

    cuerpo.addEventListener('load', function () {
      alto = LADO * (cuerpo.naturalHeight / cuerpo.naturalWidth);
      x = Math.min(window.innerWidth * 0.24, window.innerWidth - LADO);
      y = window.innerHeight * 0.6;
      caja.style.width = LADO + 'px';
      caja.style.height = alto + 'px';
      caja.classList.add('puesto');
      requestAnimationFrame(cuadro);
    });

    // ── El mazo ───────────────────────────────────────────────────────────────

    /*
     * El golpe del raton.
     *
     * Antes esto lo movian solo las ondas y no funcionaba: una onda sinusoidal
     * empuja primero hacia un lado y luego hacia el otro, asi que el arrastre
     * neto es casi cero. Es lo que hace el agua de verdad -- las olas mecen, no
     * transportan -- pero uno espera que al darle salga disparado. Ahora el
     * cursor es un mazo y se le pega la parte de su velocidad que va HACIA el,
     * que es como choca un disco de air hockey: de lado no le hace nada, de
     * frente se lo lleva por delante, y la fuerza sale sola de lo rapido que
     * ibas.
     *
     * Se mira el TRAZO entre este evento y el anterior, y se golpea desde donde
     * ENTRA en su circulo. Las dos cosas costaron:
     *
     *  - Mirando solo el punto del evento, un raton rapido lo atraviesa sin
     *    tocarlo: a 4.000 px/s el navegador manda uno cada 64 px y ninguno cae
     *    dentro. El zambombazo era el unico golpe que no le hacia nada, justo
     *    el que mas deberia.
     *
     *  - Y usando el punto del trazo mas cercano, la normal sale perpendicular
     *    al movimiento -- es la definicion de "mas cercano" -- asi que la parte
     *    de la velocidad que va hacia el da cero y tampoco golpeaba. La normal
     *    buena es la del punto de entrada, que mira de frente al golpe.
     */
    var pAntes = null;

    window.addEventListener('pointermove', function (ev) {
      if (arrastrando) { pAntes = null; return; }

      var px = ev.clientX, py = ev.clientY, ahora = ev.timeStamp;

      if (pAntes) {
        var dt = (ahora - pAntes.t) / 1000;
        if (dt > 0.001 && dt < 0.2) {
          var pvx = (px - pAntes.x) / dt;
          var pvy = (py - pAntes.y) / dt;

          var cx = x, cy = y + alto * 0.12;
          var alcance = LADO * 0.42 + RADIO_MAZO;
          var sx = px - pAntes.x, sy = py - pAntes.y;
          var fx = pAntes.x - cx, fy = pAntes.y - cy;
          var aa = sx * sx + sy * sy;
          var bb = 2 * (fx * sx + fy * sy);
          var cc = fx * fx + fy * fy - alcance * alcance;

          var nx = 0, ny = 0, toca = false;

          if (cc <= 0) {
            // Ya estaba dentro: se empuja desde donde esta
            var dd = Math.sqrt(fx * fx + fy * fy) || 0.001;
            nx = -fx / dd; ny = -fy / dd;
            toca = true;
          } else if (aa > 0) {
            var disc = bb * bb - 4 * aa * cc;
            if (disc >= 0) {
              var u = (-bb - Math.sqrt(disc)) / (2 * aa);
              if (u >= 0 && u <= 1) {
                var ex = pAntes.x + sx * u, ey = pAntes.y + sy * u;
                nx = (cx - ex) / alcance;
                ny = (cy - ey) / alcance;
                toca = true;
              }
            }
          }

          if (toca) {
            var acercarse = pvx * nx + pvy * ny;
            if (acercarse > GOLPE_MINIMO) {
              vx += nx * acercarse * TRANSFERENCIA;
              vy += ny * acercarse * TRANSFERENCIA;

              var v = Math.sqrt(vx * vx + vy * vy);
              if (v > TOPE) { vx = vx / v * TOPE; vy = vy / v * TOPE; }

              // Se lo aparta del mazo para que no quede solapado y le siga
              // golpeando cuadro tras cuadro.
              var dentro = Math.sqrt((cx - px) * (cx - px) + (cy - py) * (cy - py));
              if (dentro < alcance) {
                var l2 = limites();
                x = Math.max(l2.minX, Math.min(l2.maxX, x + nx * (alcance - dentro)));
                y = Math.max(l2.minY, Math.min(l2.maxY, y + ny * (alcance - dentro)));
              }

              calma = 0;              // se corta el vaiven; vuelve solo
              miOnda(x, y + alto * 0.3);
              caja.classList.add('golpeado');
              clearTimeout(caja._t);
              caja._t = setTimeout(function () { caja.classList.remove('golpeado'); }, 260);
            }
          }
        }
      }
      pAntes = { x: px, y: py, t: ahora };
    }, { passive: true });

    // ── Arrastre ──────────────────────────────────────────────────────────────

    caja.addEventListener('pointerdown', function (ev) {
      arrastrando = true;
      caja.setPointerCapture(ev.pointerId);
      caja.classList.add('agarrado');
      agarreX = ev.clientX - x;
      agarreY = ev.clientY - y;
      ultimoT = ev.timeStamp; ultimoPX = ev.clientX; ultimoPY = ev.clientY;
      rastroX = x; rastroY = y;
      vx = vy = 0;
      ev.preventDefault();
    });

    caja.addEventListener('pointermove', function (ev) {
      if (!arrastrando) return;
      x = ev.clientX - agarreX;
      y = ev.clientY - agarreY;

      var dt = (ev.timeStamp - ultimoT) / 1000;
      if (dt > 0.004) {
        vx = (ev.clientX - ultimoPX) / dt;
        vy = (ev.clientY - ultimoPY) / dt;
        ultimoT = ev.timeStamp; ultimoPX = ev.clientX; ultimoPY = ev.clientY;
      }

      var dx = x - rastroX, dy = y - rastroY;
      if (dx * dx + dy * dy > ESTELA * ESTELA) {
        miOnda(x, y + alto * 0.3);
        rastroX = x; rastroY = y;
      }
    });

    function soltar(ev) {
      if (!arrastrando) return;
      arrastrando = false;
      caja.classList.remove('agarrado');
      try { caja.releasePointerCapture(ev.pointerId); } catch (e) {}
      var v = Math.sqrt(vx * vx + vy * vy);
      if (v > TOPE) { vx = vx / v * TOPE; vy = vy / v * TOPE; }
      calma = 0;
      miOnda(x, y + alto * 0.3);
      pAntes = null;      // que el mismo gesto no cuente ademas como golpe
    }
    caja.addEventListener('pointerup', soltar);
    caja.addEventListener('pointercancel', soltar);

    // ── El bucle ──────────────────────────────────────────────────────────────

    var anterior = 0, desdeOnda = 0, reloj = 0;

    function cuadro(ahora) {
      var dt = anterior ? Math.min((ahora - anterior) / 1000, 0.05) : 0.016;
      anterior = ahora;
      reloj += dt;

      var s = window.__agua.superficie(x, y + alto * 0.3);

      if (!arrastrando) {
        // Las ondas lo mecen, pero ya no son las que lo transportan
        vx -= s.pendX * MECEO * dt;
        vy -= s.pendY * MECEO * dt;

        var freno = Math.pow(ROZAMIENTO, dt);
        vx *= freno; vy *= freno;

        /* Por debajo de un umbral se para del todo. Sin esto arrastra decimales
           eternamente y nunca llega a quedarse quieto de verdad, que es justo
           lo que se quiere cuando nadie lo toca. */
        if (Math.abs(vx) < QUIETO && Math.abs(vy) < QUIETO) { vx = 0; vy = 0; }

        x += vx * dt;
        y += vy * dt;

        var l = limites();
        if (x < l.minX) { x = l.minX; vx = Math.abs(vx) * REBOTE; miOnda(x, y + alto * 0.3); }
        else if (x > l.maxX) { x = l.maxX; vx = -Math.abs(vx) * REBOTE; miOnda(x, y + alto * 0.3); }
        if (y < l.minY) { y = l.minY; vy = Math.abs(vy) * REBOTE; miOnda(x, y + alto * 0.3); }
        else if (y > l.maxY) { y = l.maxY; vy = -Math.abs(vy) * REBOTE; miOnda(x, y + alto * 0.3); }

        desdeOnda += Math.sqrt(vx * vx + vy * vy) * dt;
        /* Antes cada 130 px. Cada onda que suelta le vuelve a mecer a el, asi
           que soltar menos es tambien moverse menos. */
        if (desdeOnda > 300) { desdeOnda = 0; miOnda(x, y + alto * 0.3); }
      }

      /*
       * El oleaje: sube y baja siempre que este tranquilo, lo toque alguien o
       * no -- quieto del todo parecia pegado a un cristal --, pero se calla
       * mientras va lanzado.
       *
       * La recuperacion tarda unos cuatro segundos, y ademas se frena sola
       * mientras se mueve rapido: asi el vaiven vuelve segun va parando, en vez
       * de aparecer de golpe a mitad del deslizamiento.
       */
      var rapidez = Math.sqrt(vx * vx + vy * vy);
      var techo = 1 / (1 + rapidez / 130);
      calma += (Math.min(1, techo) - calma) * Math.min(1, dt / 5);
      if (calma < 0) calma = 0;

      /*
       * La calma apaga TODO lo que le mece, no solo el oleaje de fondo.
       *
       * Aqui estaba el fallo de la version anterior: se apagaba el vaiven
       * propio pero seguia respondiendo a las ondas del agua, y justo al
       * golpearle nace una onda debajo de el. Resultado: al darle se meneaba
       * MAS que en reposo -- medido, 11,2 grados de balanceo contra 4,3 --
       * que es exactamente lo contrario de lo que se buscaba.
       */
      var olaBase = Math.sin(reloj * OLA_LENTA * 6.283 + fase)
                  + Math.sin(reloj * OLA_RAPIDA * 6.283 + fase * 1.7) * 0.45;

      var ola = olaBase * calma;
      var subida = (olaBase * OLA_ALTA + s.altura * BAMBOLEO) * calma;

      var objetivo = (Math.max(-20, Math.min(20, s.pendX * GIRO)) + olaBase * BALANCEO) * calma;
      giroSuave += (objetivo - giroSuave) * Math.min(1, dt * 6);

      /* Se aplasta a lo ancho justo lo que se estira a lo alto, que es como se
         deforma algo con volumen: escalando los dos ejes igual no pareceria
         blando, pareceria que se acerca y se aleja. */
      var d = BLANDURA * (olaBase * 0.6 + Math.max(-1, Math.min(1, s.altura * 0.5)) * 0.8) * calma;

      /* Sin redondear a pixeles enteros: a las velocidades bajas el redondeo
         deja cinco cuadros en el mismo sitio y salta al sexto, y eso se ve como
         un tiron aunque el bucle vaya a 60. */
      caja.style.transform =
        'translate3d(' + (x - LADO / 2).toFixed(2) + 'px,'
                       + (y - alto / 2 + subida).toFixed(2) + 'px, 0)';
      cuerpo.style.transform =
        'rotate(' + giroSuave.toFixed(2) + 'deg) scale('
        + (1 + d).toFixed(4) + ',' + (1 - d).toFixed(4) + ')';

      var vaivenR = Math.sin(reloj * OLA_LENTA * 6.283 + fase - 0.8);
      reflejo.style.transform =
        'scaleY(-1) rotate(' + (-giroSuave * 0.85).toFixed(2) + 'deg)'
        + ' skewX(' + (vaivenR * 5).toFixed(2) + 'deg) scale('
        + (1 + d * 1.7).toFixed(4) + ',' + (1 - d * 1.7).toFixed(4) + ')';
      reflejo.style.opacity = (0.3 + ola * 0.05).toFixed(3);

      requestAnimationFrame(cuadro);
    }

    window.addEventListener('resize', function () {
      var l = limites();
      x = Math.max(l.minX, Math.min(l.maxX, x));
      y = Math.max(l.minY, Math.min(l.maxY, y));
    });
  }

  if (window.__agua) arranca();
  else window.addEventListener('agua-lista', arranca, { once: true });
})();
