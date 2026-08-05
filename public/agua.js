'use strict';
/*
 * Agua por encima del fondo.
 *
 * Como la pantalla de bloqueo de las Galaxy Note: el dedo (o el raton) va
 * dejando ondas que empujan la imagen de debajo, con un brillo en la cresta.
 *
 * No es un dibujo de ondas encima, es la imagen de verdad desplazada: cada
 * pixel se lee de un sitio un poco corrido segun las ondas que le pillen. Por
 * eso va en WebGL y no en un canvas 2D -- desplazar pixel a pixel una pantalla
 * entera desde JavaScript no da 60 fps en un movil, y esto tiene que ir suave
 * o no merece la pena.
 *
 * Reparto de capas, que es lo que hace que esto no obligue a tocar nada mas:
 *
 *   canvas  (z-index -2)  la imagen, ondulada     <- esto
 *   ::before(z-index -1)  el velo oscuro de siempre
 *   contenido             reloj, apps, dock
 *
 * El velo se queda donde estaba, en CSS, con su caso claro y todo. Aqui solo
 * se pinta la foto. Y si algo falla -- no hay WebGL, la imagen no carga, el
 * navegador es viejo -- no se toca el body y la pagina se queda exactamente
 * como estaba, con su fondo de CSS. Nunca peor que antes.
 */
(function () {
  var lienzo = document.getElementById('agua');
  if (!lienzo || !window.WebGLRenderingContext) return;

  // Quien pide menos movimiento no quiere justo esto.
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  /* La URL sale de la misma variable que usa el CSS, asi que cambiar el fondo
     sigue siendo dejar otro fichero en su carpeta: nadie tiene que acordarse
     de tocar esto tambien. */
  var crudo = getComputedStyle(document.documentElement).getPropertyValue('--fondo');
  var m = /url\(\s*['"]?(.*?)['"]?\s*\)/.exec(crudo || '');
  if (!m) return;

  /*
   * Los numeros que dan el caracter del agua. Estan juntos a proposito: subir
   * AMPLITUD o bajar LONGITUD cambia por completo la sensacion, y conviene
   * poder probarlo sin bucear por el shader.
   *
   * La primera version salia rizada en vez de fluida, y era cosa de tres:
   * la onda medía 37 px de cresta a cresta, el anillo era estrecho y la
   * envolvente perdia casi toda la fuerza nada mas nacer. Ahora la onda es
   * larga, el anillo ancho y la fuerza entra y sale con calma.
   */
  var ONDAS = 12;          // las que caben a la vez; la mas vieja cede su sitio
  var VIDA = 2.8;          // segundos que tarda una onda en apagarse del todo
  var VELOCIDAD = 240;     // px por segundo que avanza el frente
  var LONGITUD = 63;       // px de cresta a cresta
  var GROSOR = 78;         // ancho del anillo, en px
  var AMPLITUD = 10;       // cuanto empuja la imagen, en px
  var BRILLO = 0.05;       // luz en la cresta
  var NACER = 0.18;        // segundos que tarda una onda en tomar cuerpo
  var SEPARACION = 20;     // px de camino entre onda y onda de la estela
  var POR_EVENTO = 3;      // tope de ondas que puede soltar un solo movimiento

  var VS = [
    'attribute vec2 a_pos;',
    'void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }',
  ].join('\n');

  var FS = [
    'precision mediump float;',
    'uniform sampler2D u_img;',
    'uniform vec2 u_escala;',    // tamano de la imagen ya recortada a "cover"
    'uniform vec2 u_offset;',    // y donde empieza, para clavar el encuadre del CSS
    'uniform vec3 u_ondas[' + ONDAS + '];',   // x, y, edad en segundos (-1 = libre)
    'const float VIDA = ' + VIDA.toFixed(2) + ';',
    'const float VELOCIDAD = ' + VELOCIDAD.toFixed(1) + ';',
    'const float GROSOR = ' + GROSOR.toFixed(1) + ';',
    'const float AMPLITUD = ' + AMPLITUD.toFixed(1) + ';',
    'const float BRILLO = ' + BRILLO.toFixed(3) + ';',
    'const float NACER = ' + NACER.toFixed(2) + ';',
    'const float K = ' + (2.0 * Math.PI / LONGITUD).toFixed(6) + ';',   // 2*pi/LONGITUD
    'void main() {',
    '  vec2 p = gl_FragCoord.xy;',
    '  vec2 empuje = vec2(0.0);',
    '  float cresta = 0.0;',
    '  for (int i = 0; i < ' + ONDAS + '; i++) {',
    '    vec3 o = u_ondas[i];',
    '    if (o.z < 0.0) continue;',
    '    vec2 d = p - o.xy;',
    '    float dist = length(d) + 0.001;',
    /* El frente se aleja del centro y el anillo se difumina segun se va: lo
       de fuera del anillo no se toca, que es lo que hace que se lea como una
       onda y no como una lente redonda. */
    '    float f = dist - o.z * VELOCIDAD;',
    '    float anillo = exp(-(f * f) / (2.0 * GROSOR * GROSOR));',
    /*
     * La envolvente, que es de donde sale la suavidad.
     *
     * Antes era (1 - t/VIDA) al cuadrado: eso pierde fuerza a toda prisa justo
     * al nacer, que es cuando mas se mira, y la onda se leia como un golpe
     * seco. Ahora entra con smoothstep -- arranca de cero con pendiente cero,
     * o sea que aparece en vez de encenderse -- y se va igual de mansa.
     */
    '    float queda = clamp(1.0 - o.z / VIDA, 0.0, 1.0);',
    '    float suave = queda * queda * (3.0 - 2.0 * queda);',
    '    float nace = smoothstep(0.0, NACER, o.z);',
    '    float onda = sin(f * K) * anillo * suave * nace;',
    '    empuje += (d / dist) * onda * AMPLITUD;',
    '    cresta += onda;',
    '  }',
    '  vec2 uv = (p + empuje - u_offset) / u_escala;',
    '  uv.y = 1.0 - uv.y;',      // la imagen viene del reves respecto a WebGL
    '  vec3 color = texture2D(u_img, clamp(uv, 0.0, 1.0)).rgb;',
    /* Un poco de luz en la cresta y sombra en el valle: sin esto el relieve no
       se ve, solo se nota que algo se mueve. */
    '  color += cresta * BRILLO;',
    '  gl_FragColor = vec4(color, 1.0);',
    '}',
  ].join('\n');

  var gl = lienzo.getContext('webgl', { alpha: false, antialias: false, depth: false })
        || lienzo.getContext('experimental-webgl', { alpha: false, antialias: false, depth: false });
  if (!gl) return;

  function compilar(tipo, fuente) {
    var s = gl.createShader(tipo);
    gl.shaderSource(s, fuente);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn('[agua] no compila:', gl.getShaderInfoLog(s));
      return null;
    }
    return s;
  }

  var vs = compilar(gl.VERTEX_SHADER, VS);
  var fs = compilar(gl.FRAGMENT_SHADER, FS);
  if (!vs || !fs) return;

  var prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
  gl.useProgram(prog);

  // Dos triangulos que tapan la pantalla. Todo el trabajo esta en el fragmento.
  var buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  var aPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  var uEscala = gl.getUniformLocation(prog, 'u_escala');
  var uOffset = gl.getUniformLocation(prog, 'u_offset');
  var uOndas = gl.getUniformLocation(prog, 'u_ondas');

  var imagen = new Image();
  imagen.decoding = 'async';

  imagen.onload = function () {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    /* CLAMP y sin mipmaps: la foto no mide una potencia de dos y WebGL 1 solo
       admite esas dos cosas para ese caso. Con REPEAT saldria negra. */
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, imagen);
    arrancar();
  };
  imagen.onerror = function () { /* sin imagen no hay agua, y el CSS sigue ahi */ };
  imagen.src = m[1];

  function arrancar() {
    var ondas = new Float32Array(ONDAS * 3);
    for (var i = 0; i < ONDAS; i++) ondas[i * 3 + 2] = -1;
    var siguiente = 0;
    var ultimoX = null, ultimoY = null;
    var pintando = false;

    function medir() {
      /* El pixel fisico se limita a 1.5: por encima no se distingue una onda
         de otra y en un movil con pantalla 3x es el triple de trabajo para
         nada. */
      var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      var w = Math.round(window.innerWidth * dpr);
      var h = Math.round(window.innerHeight * dpr);
      if (lienzo.width !== w || lienzo.height !== h) {
        lienzo.width = w;
        lienzo.height = h;
      }
      gl.viewport(0, 0, w, h);

      /* Mismo encuadre que el CSS: "cover" con la imagen anclada abajo y al 86%
         del ancho. Si esto no cuadra, al aparecer el agua la foto pega un salto
         y se nota mas que cualquier onda. */
      var escala = Math.max(w / imagen.width, h / imagen.height);
      var iw = imagen.width * escala, ih = imagen.height * escala;
      gl.uniform2f(uEscala, iw, ih);
      // En WebGL el origen esta abajo, asi que "bottom" es un offset de 0.
      gl.uniform2f(uOffset, (w - iw) * 0.86, 0);
      return dpr;
    }

    var dpr = medir();
    window.addEventListener('resize', function () { dpr = medir(); pedirCuadro(); });

    function soltarOnda(x, y) {
      var k = siguiente * 3;
      ondas[k] = x * dpr;
      ondas[k + 1] = (window.innerHeight - y) * dpr;   // el shader cuenta desde abajo
      ondas[k + 2] = 0;
      siguiente = (siguiente + 1) % ONDAS;
      pedirCuadro();
    }

    /*
     * La estela se reparte por el camino, no por el evento.
     *
     * Un raton rapido manda pocos eventos y muy separados. Soltando una sola
     * onda donde cae cada uno, la estela salia a trompicones: dos ondas
     * pegadas si el raton iba lento y un hueco de media pantalla si iba
     * rapido. Se mide lo andado desde la ultima y se van poniendo cada
     * SEPARACION px, con tope por evento para que un golpe de lado a lado no
     * vacie de golpe las doce ranuras.
     */
    function rastro(x, y) {
      if (ultimoX === null) { ultimoX = x; ultimoY = y; soltarOnda(x, y); return; }
      var dx = x - ultimoX, dy = y - ultimoY;
      var largo = Math.sqrt(dx * dx + dy * dy);
      if (largo < SEPARACION) return;

      var cuantas = Math.min(Math.floor(largo / SEPARACION), POR_EVENTO);
      for (var i = 1; i <= cuantas; i++) {
        var t = (i * SEPARACION) / largo;
        soltarOnda(ultimoX + dx * t, ultimoY + dy * t);
      }
      var avance = (cuantas * SEPARACION) / largo;
      ultimoX += dx * avance;
      ultimoY += dy * avance;
    }

    window.addEventListener('pointermove', function (ev) {
      rastro(ev.clientX, ev.clientY);
    }, { passive: true });

    window.addEventListener('pointerdown', function (ev) {
      ultimoX = ev.clientX; ultimoY = ev.clientY;
      soltarOnda(ev.clientX, ev.clientY);
    }, { passive: true });

    function pedirCuadro() {
      if (pintando) return;
      pintando = true;
      requestAnimationFrame(cuadro);
    }

    var anterior = 0;
    function cuadro(ahora) {
      var dt = anterior ? Math.min((ahora - anterior) / 1000, 0.05) : 0.016;
      anterior = ahora;

      var vivas = 0;
      for (var i = 0; i < ONDAS; i++) {
        var z = ondas[i * 3 + 2];
        if (z < 0) continue;
        z += dt;
        if (z > VIDA) z = -1; else vivas++;
        ondas[i * 3 + 2] = z;
      }

      gl.uniform3fv(uOndas, ondas);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      /* Con el agua quieta no hay nada que animar: se para el bucle y el
         portatil deja de gastar bateria dibujando una foto fija sesenta veces
         por segundo. Vuelve solo en cuanto alguien mueve el raton. */
      if (!vivas) { pintando = false; anterior = 0; return; }
      requestAnimationFrame(cuadro);
    }

    // Un primer cuadro para que el canvas tenga la foto puesta antes de mostrarlo.
    gl.uniform3fv(uOndas, ondas);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    document.body.classList.add('con-agua');
  }
})();
