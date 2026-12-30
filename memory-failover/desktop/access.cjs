// Embedded by the Rust application. Run with Node in the installed bridge directory.
// No route(), hook(), discover(), worker or configuration writers are called.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const m = require('./memory.cjs');
const {capture} = require('./windows.cjs');
const same = (a, b) => !path.relative(a, b);
const exe = path.join(process.env.LOCALAPPDATA,'Programs','ai-memory','ai-memory.exe');
const base = process.cwd();
function allowed(p) {
  return p.nativePolicy === true && p.port === 19077 && p.server === 'http://127.0.0.1:49374'
      && /^mf-[0-9a-f]{32}$/.test(p.bank) && /^[a-z]:[\\/]/i.test(p.root)
      && path.isAbsolute(p.exe) && same(p.exe,exe) && Array.isArray(p.clients);
}
async function inspect(bank) {
  const all = m.projects().filter(allowed);
  if (!bank) return all.map(p => ({bank:p.bank,root:p.root,auto:!!p.auto}));
  const items = all.filter(p=>p.bank===bank);
  if (items.length!==1) throw Error('scope');
  const p = items[0];
  const dir = m.folder(p);
  if (fs.existsSync(dir) && !same(fs.realpathSync.native(dir),dir)) throw Error('scope');
  const result = {root:p.root,bank:p.bank,port:p.port,dir,clients:[],project:'',workspace:'',state:'blocked'};
  if (!fs.existsSync(p.root) || !same(fs.realpathSync.native(p.root),p.root) ||
       !same(fs.realpathSync.native(exe),exe) || !same(path.dirname(dir),path.join(base,'data'))) return result;
  const chosen = ['codex','agy','gemini'].filter(c=>p.clients.includes(c)||(c==='codex'&&p.clients.includes('web')));
  const uid = randomUUID();
  const grants = await Promise.all(chosen.map(async client => {
    let scope;
    const event={cwd:p.root,session_id:uid,conversationId:uid,workspacePaths:[p.root],invocationNum:0};
    const ok = await capture(p,client,'before',event,s=>{scope=s});
    return {ok,client,scope};
  }));
  const valid = grants.filter(x=>x.ok && x.scope);
  if (!valid.length) return result;
  const scope = valid[0].scope;
  if (valid.some(x=>x.scope.project!==scope.project || x.scope.workspace!==scope.workspace)) return result;
  result.clients=valid.map(x=>x.client).filter(c=>p.clients.includes(c));
  if(p.clients.includes('web') && valid.some(x=>x.client==='codex')) result.clients.push('web');
  if (!result.clients.length) return result;
  result.workspace=scope.workspace||'';
  result.project=scope.project||'';
  result.state=(await m.primary(p)).state;
  return result;
}
inspect(process.argv[1]||'').then(data=>process.stdout.write(JSON.stringify(data))).catch(()=>{process.exitCode=2});
