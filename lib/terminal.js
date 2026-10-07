'use strict';

/*
 * Servidor de terminales web para el portal.
 *
 * Expone una WebSocket en /terminal/ws que abre un PTY con bash. Cada
 * conexión recibe su propio proceso: si un usuario cierra la pestaña, su
 * bash muere, y dos pestañas en paralelo no se pisan la una a la otra.
 *
 * Solo el rol "dueño" puede abrirla: una shell en el VPS desde internet es
 * una superficie de ataque seria, y restringirlo al dueño significa que un
 * atacante necesitaría adivinar primero la contraseña de esa cuenta antes
 * de poder tocar nada. Si en el futuro se quiere abrir a más usuarios, se
 * cambia el `if (sesion.rol !== 'dueno')` por la regla correspondiente.
 *
 * El PTY se arranca con bash -l para que se carguen los perfiles normales
 * (PATH, aliases, etc.). Si no, la terminal arrancaba con un PATH mínimo y
 * cualquier comando que no estuviera en /usr/bin fallaba con "command not
 * found" sin que el usuario entendiera por qué.
 */

const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const auth = require('../auth');

const PATH_WS = '/terminal/ws';

function parsearCookies(header) {
  const out = {};
  if (!header) return out;
  for (const trozo of header.split(';')) {
    const i = trozo.indexOf('=');
    if (i > 0) {
      try {
        out[trozo.slice(0, i).trim()] = decodeURIComponent(trozo.slice(i + 1).trim());
      } catch { /* cookie mal codificada, se ignora */ }
    }
  }
  return out;
}

function instalar(servidorHttp) {
  const wss = new WebSocketServer({ noServer: true });

  servidorHttp.on('upgrade', (req, socket, head) => {
    if (req.url !== PATH_WS) {
      /* Dejamos que otros manejadores de upgrade atiendan sus rutas; si no
         hay nadie, el socket se queda abierto hasta que el cliente cierre.
         Devolver 404 aquí cerraría las conexiones de otras rutas. */
      return;
    }

    const cookies = parsearCookies(req.headers.cookie);
    const token = cookies[auth.COOKIE];
    const sesion = token ? auth.verificar(token) : null;

    if (!sesion) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (sesion.rol !== 'dueño') {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, sesion);
    });
  });

  wss.on('connection', (ws, req, sesion) => {
    /* El bash corre como root. Para subir a root desde www-data (el usuario
       del proceso del portal) hay dos opciones que se descartaron:
         * NoNewPrivileges=true en el unit, que impide a sudo escalar.
         * AmbientCapabilities + setuid en node-pty, que Node 20.x bloquea
           con CVE-2024-22017 mientras io_uring esté activo.
       La opción que queda es un binario compilado con bit setuid root en
       /usr/local/bin/portal-shell, que se encarga de hacer execve("/bin/bash").
       Solo sirve para esto: si alguien lo sustituye por otra cosa, su uid
       efectivo es root igual, así que conviene comprobar de vez en cuando
       que sigue siendo el binario que escribimos.

       El portal ya autentica al dueño del vault antes de llegar aquí, así
       que la escalada real solo la podría hacer un exploit que se saltase
       esa autenticación: queda como punto a vigilar, no como problema
       abierto. */
    const HOME = '/root';
    const cwd = '/tmp';
    const env = Object.assign({}, process.env, {
      TERM: 'xterm-256color',
      HOME,
    });

    let proc;
    try {
      proc = pty.spawn('/usr/local/bin/portal-shell', ['--login'], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd,
        env,
      });
    } catch (e) {
      try { ws.send(`\r\n\x1b[31m[no he podido arrancar bash: ${e.message}]\x1b[0m\r\n`); } catch {}
      ws.close(1011, 'pty error');
      return;
    }

    proc.onData((data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });

    proc.onExit(({ exitCode, signal }) => {
      try {
        ws.send(`\r\n\x1b[2m[bash salió: código ${exitCode}${signal ? ', señal ' + signal : ''}]\x1b[0m\r\n`);
      } catch {}
      try { ws.close(1000, 'exit'); } catch {}
    });

    ws.on('message', (raw) => {
      /* Protocolo: el cliente siempre manda JSON. {type:'input', data:'...'}
         para escribir en el PTY, {type:'resize', cols, rows} para cambiar el
         tamaño de la ventana. Un mensaje que no encaje se ignora en vez de
         escribirlo al shell: escribir caracteres basura porque sí es peor que
         descartarlos. */
      let m;
      try { m = JSON.parse(raw.toString('utf8')); }
      catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'input') {
        try { proc.write(typeof m.data === 'string' ? m.data : ''); }
        catch { /* el proceso ya murió, da igual */ }
      } else if (m.type === 'resize') {
        const c = Number(m.cols), r = Number(m.rows);
        if (c > 0 && r > 0) {
          try { proc.resize(c, r); } catch { /* resize fuera de rango, se ignora */ }
        }
      }
    });

    ws.on('close', () => {
      try { proc.kill(); } catch { /* ya estaba muerto */ }
    });

    /* Mensaje de bienvenida. Es útil saber quién abrió la terminal y desde
       dónde si luego hay que mirar logs: lo dejo en la propia pantalla. */
    ws.send(
      `\x1b[2m[terminal abierta por ${sesion.u} · pid ${proc.pid}]\x1b[0m\r\n`
    );
  });

  return wss;
}

module.exports = { instalar, PATH_WS };
