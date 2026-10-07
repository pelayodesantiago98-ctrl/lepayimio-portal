/*
 * Cliente de la terminal del portal.
 *
 * Conexión por WebSocket con /terminal/ws. El protocolo es JSON: el cliente
 * manda {type:'input', data:'...'} con lo que se escribe y {type:'resize',
 * cols, rows} cuando cambia el tamaño de la ventana; el servidor manda los
 * bytes que produce el PTY como string UTF-8 (xterm.js los acepta tal cual
 * con .write).
 */

(function () {
  'use strict';

  var mount = document.getElementById('terminal');
  var reconectar = document.getElementById('reconectar');
  if (!mount) return;

  var Term = window.Terminal;
  var FitAddon = window.FitAddon && window.FitAddon.FitAddon;
  if (!Term) { mount.textContent = 'xterm no se ha cargado.'; return; }

  var term = new Term({
    cursorBlink: true,
    fontFamily: '"Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", "Menlo", monospace',
    fontSize: 14,
    /* Sin barra de scroll del navegador: la pinta xterm. */
    scrollback: 5000,
    theme: {
      background: '#0b0b10',
      foreground: '#e8e8ee',
      cursor: '#e8e8ee',
      selectionBackground: '#4b5ce6aa',
    },
  });

  var fit = FitAddon ? new FitAddon() : null;
  if (fit) term.loadAddon(fit);

  term.open(mount);
  if (fit) {
    try { fit.fit(); } catch (e) { /* el contenedor aún no mide, se hace en resize */ }
  }

  /* El foco automático al abrir la página es lo que permite empezar a
     escribir sin tener que clicar primero; clicar dentro siempre lo da de
     nuevo por si se ha perdido. */
  setTimeout(function () { term.focus(); }, 50);

  term.onData(function (data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: data }));
    }
  });

  term.onResize(function (size) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols: size.cols, rows: size.rows }));
    }
  });

  var ws = null;

  function mandarTamano() {
    if (ws && ws.readyState === WebSocket.OPEN && fit) {
      ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    }
  }

  function conectar() {
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/terminal/ws');

    ws.onopen = function () {
      if (reconectar) reconectar.hidden = true;
      /* Manda el tamaño actual nada más abrir: si el cliente ha encogido la
         ventana antes de conectar, hay que reflejarlo antes de que bash
         empiece a pintar. */
      mandarTamano();
      term.focus();
    };

    ws.onmessage = function (ev) {
      /* El servidor manda texto UTF-8 (secuencias de escape ANSI, etc.). xterm
         lo acepta como string directamente. */
      term.write(typeof ev.data === 'string' ? ev.data : '');
    };

    ws.onclose = function (ev) {
      var msg = ev.code === 1000 ? '' : (' (código ' + ev.code + (ev.reason ? ': ' + ev.reason : '') + ')');
      term.write('\r\n\x1b[31m[conexión cerrada' + msg + ']\x1b[0m\r\n');
      if (reconectar) reconectar.hidden = false;
    };

    ws.onerror = function () {
      /* onclose vendrá justo después con el motivo; no hace falta pintar
         nada aquí que no se duplique. */
    };
  }

  /* Reajusta el tamaño cuando cambia la ventana. El resize del navegador
     también cambia la fuente si el zoom lo hace, así que escuchamos resize
     directamente y mandamos el nuevo tamaño al servidor. */
  var temporizador = null;
  window.addEventListener('resize', function () {
    if (!fit) return;
    clearTimeout(temporizador);
    temporizador = setTimeout(function () {
      try { fit.fit(); } catch (e) {}
      mandarTamano();
    }, 100);
  });

  if (reconectar) {
    reconectar.addEventListener('click', function () { location.reload(); });
  }

  conectar();
})();
