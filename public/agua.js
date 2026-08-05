'use strict';
/*
 * Agua por encima del fondo.
 *
 * Como la pantalla de bloqueo de las Galaxy Note: el dedo (o el raton) va
 * dejando ondas que se abren sobre la imagen y se apagan solas.
 *
 * No es un dibujo de ondas encima. Se calcula la ALTURA de una superficie de
 * agua imaginaria, de ahi su pendiente, y con la pendiente se hacen las dos
 * cosas que hace el agua de verdad: desviar lo que se ve a traves (refraccion)
 * y devolver la luz (reflejo). Por eso va en WebGL: eso, pixel a pixel y
 * sesenta veces por segundo, no lo mueve JavaScript en un movil.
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
   * Los numeros que dan el caracter del agua.
   *
   * Van dos trenes por cada toque, uno largo y otro corto, y esa es la razon
   * de la mitad de los parametros. En agua honda las ondas largas corren mas
   * que las cortas -- la velocidad va con la raiz de la longitud -- asi que el
   * grupo se abre en abanico segun viaja en vez de moverse como un bloque. Es
   * lo que hace que una onda de verdad no parezca un aro de goma.
   *
   * La corta ademas se apaga antes: la viscosidad se ceba con las ondas
   * pequenas. Al final del recorrido solo queda la larga, ancha y suave, que
   * es justo lo que se ve en un charco.
   */
  var ONDAS = 12;          // toques vivos a la vez; el mas viejo cede su sitio
  var VIDA = 3.4;          // segundos hasta que un toque se apaga del todo

  var LARGA = { onda: 68, velocidad: 350, peso: 1.00, freno: 0.75 };
  var CORTA = { onda: 29, velocidad: 225, peso: 0.42, freno: 2.30 };

  var GROSOR = 26;         // ancho del grupo al nacer, en px
  var ENSANCHA = 30;       // px que engorda el grupo por cada segundo de viaje
  var DILUCION = 170;      // px a los que ha perdido la mitad de la fuerza
  var ALTURA = 7.0;        // altura de la ola, en px (manda en todo lo demas)
  var REFRACCION = 1.35;   // cuanto desvia la pendiente lo que se ve debajo
  var REFLEJO = 0.16;      // fuerza del brillo especular
  var DUREZA = 48.0;       // lo apretado que sale ese brillo
  var NACER = 0.10;        // segundos que tarda un toque en tomar cuerpo
  var CORTE = 3.0;         // a cuantos anchos de grupo se deja de calcular

  var SEPARACION = 20;     // px de camino entre onda y onda de la estela
  var POR_EVENTO = 3;      // tope de ondas que puede soltar un solo movimiento

  var VS = [
    'attribute vec2 a_pos;',
    'void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }',
  ].join('\n');

  function num(v) { return v.toFixed(4); }

  var FS = [
    /* highp donde lo haya. Aqui hace falta de verdad: las distancias van en
       pixeles de pantalla y en mediump una resta de dos numeros de cuatro
       cifras pierde el pico, que es justo lo que decide donde cae la cresta.
       Donde no exista, mediump y a correr: el corte por distancia mantiene los
       numeros pequenos dentro del tren, asi que aguanta. */
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'uniform sampler2D u_img;',
    'uniform vec2 u_escala;',    // tamano de la imagen ya recortada a "cover"
    'uniform vec2 u_offset;',    // y donde empieza, para clavar el encuadre del CSS
    'uniform vec3 u_ondas[' + ONDAS + '];',   // x, y, edad en segundos (-1 = libre)

    'const float VIDA = ' + num(VIDA) + ';',
    'const float GROSOR = ' + num(GROSOR) + ';',
    'const float ENSANCHA = ' + num(ENSANCHA) + ';',
    'const float DILUCION = ' + num(DILUCION) + ';',
    'const float ALTURA = ' + num(ALTURA) + ';',
    'const float REFRACCION = ' + num(REFRACCION) + ';',
    'const float REFLEJO = ' + num(REFLEJO) + ';',
    'const float DUREZA = ' + num(DUREZA) + ';',
    'const float NACER = ' + num(NACER) + ';',
    'const float CORTE = ' + num(CORTE) + ';',

    'const float K1 = ' + num(2 * Math.PI / LARGA.onda) + ';',
    'const float V1 = ' + num(LARGA.velocidad) + ';',
    'const float P1 = ' + num(LARGA.peso) + ';',
    'const float F1 = ' + num(LARGA.freno) + ';',
    'const float K2 = ' + num(2 * Math.PI / CORTA.onda) + ';',
    'const float V2 = ' + num(CORTA.velocidad) + ';',
    'const float P2 = ' + num(CORTA.peso) + ';',
    'const float F2 = ' + num(CORTA.freno) + ';',

    /*
     * Un tren: devuelve su altura y cuanto sube o baja por cada pixel que te
     * alejas del centro. La derivada sale a mano y no restando dos muestras
     * vecinas, que costaria el doble y saldria con escalones.
     *
     * Los dos sumandos son la regla del producto sobre sin(k f) * campana(f):
     * el primero es la onda dentro del grupo, el segundo el borde del grupo.
     */
    'vec2 tren(float f, float grosor, float k, float peso) {',
    '  float campana = exp(-(f * f) / (2.0 * grosor * grosor));',
    '  float s = sin(k * f);',
    '  float c = cos(k * f);',
    '  float h = peso * s * campana;',
    '  float dh = peso * campana * (k * c - s * f / (grosor * grosor));',
    '  return vec2(h, dh);',
    '}',

    'void main() {',
    '  vec2 p = gl_FragCoord.xy;',
    '  vec2 pendiente = vec2(0.0);',

    '  for (int i = 0; i < ' + ONDAS + '; i++) {',
    '    vec3 o = u_ondas[i];',
    '    if (o.z < 0.0) continue;',

    '    vec2 d = p - o.xy;',
    '    float dist = length(d) + 0.001;',
    '    float grosor = GROSOR + o.z * ENSANCHA;',

    /*
     * Fuera del grupo no se calcula nada.
     *
     * A tres anchos de la cresta la campana vale 0,0001: da igual, pero cuesta
     * lo mismo. Con esto cada pixel solo hace cuentas por los toques cuyo aro
     * le pasa por encima, que casi siempre son uno o ninguno, y de ahi sale
     * poder tener doce toques y dos trenes cada uno sin ahogar a un movil.
     */
    '    float lejos = min(abs(dist - o.z * V1), abs(dist - o.z * V2));',
    '    if (lejos > grosor * CORTE) continue;',

    /*
     * Lo que apaga la onda, en tres tiempos:
     *  - nace: aparece en vez de encenderse de golpe.
     *  - vejez: se va con calma al final de su vida.
     *  - dilucion: la misma sacudida repartida en una circunferencia cada vez
     *    mas larga toca a menos por cada trozo. Es lo que hace que el aro
     *    llegue apagado al borde de la pantalla, como en el agua.
     */
    '    float nace = smoothstep(0.0, NACER, o.z);',
    '    float queda = clamp(1.0 - o.z / VIDA, 0.0, 1.0);',
    '    float vejez = queda * queda * (3.0 - 2.0 * queda);',
    '    float comun = nace * vejez;',

    '    float d1 = DILUCION / (DILUCION + o.z * V1);',
    '    float d2 = DILUCION / (DILUCION + o.z * V2);',
    // La viscosidad se ceba con la onda corta: F2 es mas del triple que F1.
    '    float a1 = comun * d1 * exp(-F1 * o.z);',
    '    float a2 = comun * d2 * exp(-F2 * o.z);',

    '    vec2 t1 = tren(dist - o.z * V1, grosor, K1, P1 * a1);',
    '    vec2 t2 = tren(dist - o.z * V2, grosor, K2, P2 * a2);',

    '    pendiente += (d / dist) * (t1.y + t2.y);',
    '  }',

    /*
     * De la pendiente sale todo lo demas.
     *
     * La normal de la superficie es (-pendiente, 1) normalizada. La imagen se
     * desvia siguiendo esa normal, que es como se dobla la luz al atravesar el
     * agua: lo mas torcido queda en las cuestas de la ola, no en lo alto de la
     * cresta. Empujar segun la altura -- que era lo que hacia esto antes --
     * mueve la imagen justo donde el agua no la mueve, y por eso se leia como
     * una lente y no como agua.
     */
    '  vec3 normal = normalize(vec3(-pendiente * ALTURA, 1.0));',
    '  vec2 uv = (p + normal.xy * (ALTURA * REFRACCION * 6.0) - u_offset) / u_escala;',
    '  uv.y = 1.0 - uv.y;',      // la imagen viene del reves respecto a WebGL
    '  vec3 color = texture2D(u_img, clamp(uv, 0.001, 0.999)).rgb;',

    /*
     * El brillo, tambien de la normal y no de la altura.
     *
     * Blinn-Phong con una luz alta y a la izquierda: se enciende donde la
     * superficie se inclina hacia ella, o sea en filos finos que corren con la
     * ola. Sumar luz en las crestas, como se hacia antes, sale como un halo
     * plano que delata que no hay relieve.
     */
    '  vec3 luz = normalize(vec3(-0.35, 0.62, 0.70));',
    '  vec3 media = normalize(luz + vec3(0.0, 0.0, 1.0));',
    '  float brillo = pow(max(dot(normal, media), 0.0), DUREZA) * REFLEJO;',

    /* Y una pizca de sombra en el lado contrario, que es lo que da volumen:
       sin ella el agua se ve iluminada pero plana. */
    '  float sombra = clamp(dot(normal.xy, luz.xy) * 0.55, -0.12, 0.12);',

    '  color = color * (1.0 + sombra) + brillo;',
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

    /*
     * Lo que el agua le presta a quien flote encima.
     *
     * superficie() repite en JavaScript la misma cuenta que hace el shader,
     * pero para un solo punto en vez de para el millon de pixeles de la
     * pantalla. Es barato -- casi siempre no hay ninguna onda cerca y sale por
     * el corte -- y es la unica forma de que un objeto se mueva con las mismas
     * olas que se ven: leer los pixeles de vuelta desde la GPU cuesta mucho
     * mas y ademas frena el dibujado.
     *
     * Se devuelve en pixeles de pantalla, no del lienzo: quien lo use piensa
     * en CSS, no en la densidad del panel.
     */
    function superficie(xCss, yCss) {
      var px = xCss * dpr;
      var py = (window.innerHeight - yCss) * dpr;
      var altura = 0, pendX = 0, pendY = 0;

      for (var i = 0; i < ONDAS; i++) {
        var t = ondas[i * 3 + 2];
        if (t < 0) continue;

        var dx = px - ondas[i * 3];
        var dy = py - ondas[i * 3 + 1];
        var dist = Math.sqrt(dx * dx + dy * dy) + 0.001;
        var grosor = GROSOR + t * ENSANCHA;

        var nace = Math.min(1, Math.max(0, t / NACER));
        nace = nace * nace * (3 - 2 * nace);
        var queda = Math.min(1, Math.max(0, 1 - t / VIDA));
        var vejez = queda * queda * (3 - 2 * queda);
        var comun = nace * vejez;

        var trenes = [
          [LARGA, 2 * Math.PI / LARGA.onda],
          [CORTA, 2 * Math.PI / CORTA.onda],
        ];
        for (var j = 0; j < 2; j++) {
          var tren = trenes[j][0], k = trenes[j][1];
          var f = dist - t * tren.velocidad;
          if (Math.abs(f) > grosor * CORTE) continue;

          var campana = Math.exp(-(f * f) / (2 * grosor * grosor));
          var amp = tren.peso * comun
                  * (DILUCION / (DILUCION + t * tren.velocidad))
                  * Math.exp(-tren.freno * t);
          var s = Math.sin(k * f), c = Math.cos(k * f);
          altura += amp * s * campana;
          var dh = amp * campana * (k * c - s * f / (grosor * grosor));
          pendX += (dx / dist) * dh;
          pendY += (dy / dist) * dh;
        }
      }

      // pendY se devuelve con el eje de la pantalla (hacia abajo), no el del shader.
      return { altura: altura * ALTURA / dpr, pendX: pendX * ALTURA, pendY: -pendY * ALTURA };
    }

    window.__agua = {
      onda: function (xCss, yCss) { soltarOnda(xCss, yCss); },
      superficie: superficie,
    };
    window.dispatchEvent(new Event('agua-lista'));

    // Un primer cuadro para que el canvas tenga la foto puesta antes de mostrarlo.
    gl.uniform3fv(uOndas, ondas);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    document.body.classList.add('con-agua');
  }
})();
