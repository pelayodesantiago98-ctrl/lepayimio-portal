'use strict';
/*
 * Propaga un cambio de nombre de usuario al resto de servicios.
 *
 * El portal es quien dice quién eres, pero cada servicio guarda lo tuyo bajo
 * ese nombre: l-games tiene tus partidas en una carpeta que se llama como tú,
 * y l-tcg y l-notes tienen una fila de usuario que se busca por él. Cambiar el
 * nombre solo aquí dejaría las tres cosas huérfanas y la cuenta nueva vacía.
 *
 * Cada servicio se intenta por separado y se informa de uno en uno: si l-tcg
 * falla no hay motivo para no arreglar l-games, y quien mire el resultado tiene
 * que poder ver exactamente qué quedó a medias.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SAVES = '/var/www/l-games/saves';
const USUARIOS_GAMES = '/var/www/l-games/config/users.json';
const BD_TCG = '/var/www/l-tcg/data/l-tcg.sqlite3';
const SQLITE_TCG = '/var/www/l-tcg/node_modules/better-sqlite3';
const NOTES_PY = '/var/www/l-notes/venv/bin/python';

// ── L-games: fichero de usuarios y carpeta de partidas ──────────────────────
function enGames(viejo, nuevo) {
  let users;
  try {
    users = JSON.parse(fs.readFileSync(USUARIOS_GAMES, 'utf8'));
  } catch (e) {
    return { ok: false, detalle: 'no he podido leer sus usuarios: ' + e.message };
  }
  if (!users[viejo]) return { ok: true, detalle: 'no tenía cuenta ahí' };

  users[nuevo] = users[viejo];
  delete users[viejo];
  try {
    const tmp = USUARIOS_GAMES + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(users, null, 2) + '\n', { mode: 0o640 });
    fs.renameSync(tmp, USUARIOS_GAMES);
  } catch (e) {
    return { ok: false, detalle: 'no he podido guardar sus usuarios: ' + e.message };
  }

  /* Las partidas: la carpeta se llama como el usuario y hay que moverla, o se
     quedan sin dueño. Es la parte que de verdad duele si falla. */
  const antes = path.join(SAVES, viejo);
  const ahora = path.join(SAVES, nuevo);
  if (fs.existsSync(antes)) {
    if (fs.existsSync(ahora)) {
      return { ok: false, detalle: `ya existe ${SAVES}/${nuevo}; las partidas no se han movido` };
    }
    try {
      fs.renameSync(antes, ahora);
    } catch (e) {
      return { ok: false, detalle: 'usuarios cambiado, pero las partidas NO se han movido: ' + e.message };
    }
    return { ok: true, detalle: 'usuario y carpeta de partidas' };
  }
  return { ok: true, detalle: 'usuario (no tenía partidas)' };
}

// ── L-tcg: fila de la tabla usuarios ────────────────────────────────────────
function enTcg(viejo, nuevo) {
  let db;
  try {
    db = require(SQLITE_TCG)(BD_TCG);
  } catch (e) {
    return { ok: false, detalle: 'no he podido abrir su base: ' + e.message };
  }
  try {
    const fila = db.prepare('SELECT id FROM usuarios WHERE usuario = ?').get(viejo);
    if (!fila) return { ok: true, detalle: 'no tenía cuenta ahí' };
    const choca = db.prepare('SELECT id FROM usuarios WHERE usuario = ? AND id <> ?').get(nuevo, fila.id);
    if (choca) return { ok: false, detalle: 'ya hay otro usuario con ese nombre en su base' };
    db.prepare('UPDATE usuarios SET usuario = ? WHERE id = ?').run(nuevo, fila.id);
    /* La colección y los álbumes cuelgan del id, no del nombre, así que no hay
       nada más que tocar: siguen donde estaban. */
    return { ok: true, detalle: `usuario #${fila.id}, colección intacta` };
  } catch (e) {
    return { ok: false, detalle: e.message };
  } finally {
    try { db.close(); } catch {}
  }
}

// ── L-notes: usuario de Django ──────────────────────────────────────────────
function enNotes(viejo, nuevo) {
  /* Por el shell de Django y no tocando el SQLite a mano: el proyecto usa un
     modelo de usuario propio y hay señales y tablas relacionadas que conviene
     que gestione él. */
  const guion = `
import os, sys
sys.path.insert(0, '/var/www/l-notes/django_app')
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings.prod')
for l in open('/var/www/l-notes/django_app/.env', encoding='utf-8'):
    if '=' in l and not l.strip().startswith('#'):
        k, v = l.split('=', 1)
        os.environ.setdefault(k.strip(), v.strip())
import django; django.setup()
from django.contrib.auth import get_user_model
U = get_user_model()
u = U.objects.filter(username__iexact=${JSON.stringify(viejo)}).first()
if not u:
    print('SIN_CUENTA'); raise SystemExit(0)
if U.objects.filter(username__iexact=${JSON.stringify(nuevo)}).exclude(pk=u.pk).exists():
    print('CHOCA'); raise SystemExit(1)
u.username = ${JSON.stringify(nuevo)}
u.save(update_fields=['username'])
print('HECHO', u.pk)
`;
  try {
    const salida = execFileSync(NOTES_PY, ['-c', guion], {
      cwd: '/var/www/l-notes/django_app', timeout: 30000,
    }).toString().trim();
    if (salida.includes('SIN_CUENTA')) return { ok: true, detalle: 'no tenía cuenta ahí' };
    if (salida.includes('HECHO')) {
      return { ok: true, detalle: `usuario #${salida.split(' ').pop()}, vault intacto` };
    }
    return { ok: false, detalle: salida.slice(0, 200) };
  } catch (e) {
    const txt = ((e.stdout || '') + (e.stderr || '')).toString();
    if (txt.includes('CHOCA')) return { ok: false, detalle: 'ya hay otro usuario con ese nombre' };
    return { ok: false, detalle: (txt || e.message).slice(0, 200) };
  }
}

/* Devuelve el resultado por servicio. No lanza: quien llama necesita el parte
   completo para contárselo al usuario, no un error a medio camino. */
function renombrarEnTodos(viejo, nuevo) {
  const partes = {};
  for (const [nombre, fn] of [['l-games', enGames], ['l-tcg', enTcg], ['l-notes', enNotes]]) {
    try {
      partes[nombre] = fn(viejo, nuevo);
    } catch (e) {
      partes[nombre] = { ok: false, detalle: e.message };
    }
  }
  return partes;
}

module.exports = { renombrarEnTodos };
