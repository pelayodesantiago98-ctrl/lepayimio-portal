const pty = require('/var/www/portal/node_modules/node-pty');
const fs = require('fs');
const env = Object.assign({}, process.env, { TERM: 'xterm-256color', HOME: '/root' });
const cwd = '/tmp';
const proc = pty.spawn('/usr/local/bin/portal-shell', ['--login'], {
  name: 'xterm-256color', cols: 100, rows: 30, cwd, env,
});
let log = '';
proc.onData(d => { log += d; });
proc.onExit(({exitCode}) => { fs.writeFileSync('/var/www/portal/probar.log', log); process.exit(0); });
setTimeout(() => {
  proc.write('echo __READY__\n');
  proc.write('echo PATH=$PATH\n');
  proc.write('id\n');
  proc.write('type opencode; echo type-exit=$?\n');
  proc.write('command -v opencode; echo cv-exit=$?\n');
  proc.write('opencode --version; echo oc-exit=$?\n');
  proc.write('ls -la /usr/local/bin/opencode; echo ls-exit=$?\n');
  proc.write('echo __DONE__\n');
  proc.write('exit\n');
}, 1500);
setTimeout(() => { try { proc.kill(); } catch(e){} }, 8000);
