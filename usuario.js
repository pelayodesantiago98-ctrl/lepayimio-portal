#!/usr/bin/env node
'use strict';
/*
 * Gestión de usuarios del portal desde la consola.
 *
 *   node usuario.js crear   <nombre> <contraseña>
 *   node usuario.js clave   <nombre> <contraseña>     cambiar la contraseña
 *   node usuario.js listar
 *
 * La contraseña se pasa como argumento, así que queda en el historial del
 * shell: después de crearla conviene borrar esa línea con `history -d`, o
 * poner un espacio delante del comando para que bash no la guarde.
 */
const auth = require('./auth');

const [, , accion, nombre, contrasena] = process.argv;

function uso() {
  console.log('  node usuario.js crear  <nombre> <contraseña>');
  console.log('  node usuario.js clave  <nombre> <contraseña>');
  console.log('  node usuario.js listar');
  process.exit(1);
}

if (accion === 'listar') {
  const u = auth.leerUsuarios();
  const nombres = Object.keys(u);
  if (!nombres.length) return console.log('  (no hay usuarios)');
  for (const n of nombres) {
    console.log(`  ${n.padEnd(20)} rol: ${u[n].rol || '-'}  creado: ${u[n].creado || '?'}`);
  }
} else if (accion === 'crear') {
  if (!nombre || !contrasena) uso();
  if (contrasena.length < 8) {
    console.error('  La contraseña debe tener al menos 8 caracteres.');
    process.exit(1);
  }
  auth.crearUsuario(nombre, contrasena);
  console.log(`  Usuario "${nombre}" creado.`);
} else if (accion === 'clave') {
  if (!nombre || !contrasena) uso();
  if (contrasena.length < 8) {
    console.error('  La contraseña debe tener al menos 8 caracteres.');
    process.exit(1);
  }
  if (!auth.cambiarContrasena(nombre, contrasena)) {
    console.error(`  No existe el usuario "${nombre}".`);
    process.exit(1);
  }
  console.log(`  Contraseña de "${nombre}" cambiada.`);
} else {
  uso();
}
