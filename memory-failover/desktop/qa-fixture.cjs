// Offline AI-Desk test data only. Never install these substitutes in a live bridge.
// From the assigned Windows guest, run "node qa-fixture.cjs serve" with a new
// profile-<run> USERPROFILE and LOCALAPPDATA under it. "inspect" reports counts.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {execFileSync} = require('node:child_process');
const {createHash, randomBytes, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {join} = path;
const digest = data => createHash('sha256').update(data).digest('hex');
const id = () => 'mf-' + randomBytes(16).toString('hex');
const write = (file, data) => fs.writeFileSync(file,
  typeof data === 'string' ? data : JSON.stringify(data), {flag:'wx'});
function folder(p) {
  return digest(JSON.stringify([p.root,p.port,p.bank])).slice(0,32);
}
function ensure(ok, what) {
  if (!ok) throw Error(what);
}
function location(home) {
  const base = join(home,'.memory-failover'), local = join(home,'AppData','Local');
  return {home,base,local,store:join(base,'backups'), native:join(local,'ai-memory'),
    exe:join(local,'Programs','ai-memory','ai-memory.exe'), codex:join(home,'.codex'),
    node:join(home,'.local','bin','node.exe')};
}

function seed(paths, now) {
  const {home,base,local,store,native,exe,codex,node} = paths;
  ensure(path.isAbsolute(home) && /^(?:profile|mdqa)-[a-z0-9-]+$/i.test(path.basename(home)),
    'Expected a fresh test profile');
  fs.mkdirSync(home,{recursive:true});
  ensure(!path.relative(home,fs.realpathSync.native(home)), 'Profile redirected');
  for (const dir of [base,codex,join(home,'.local'),native,path.dirname(exe)]) {
    ensure(!fs.existsSync(dir),'Profile already used');
  }
  for (const dir of [local,join(local,'Programs')]) {
    fs.mkdirSync(dir,{recursive:true});
    ensure(!path.relative(dir,fs.realpathSync.native(dir)), 'Profile child redirected');
  }
  for (const dir of [store,join(native,'db'),path.dirname(exe),codex,path.dirname(node)]) {
    fs.mkdirSync(dir,{recursive:true});
  }
  // access.cjs requires an existing path. This inert file cannot execute commands.
  write(exe,'');
  const db = new DatabaseSync(join(native,'db','memory.sqlite'));
  const owner = new DatabaseSync(join(codex,'state_5.sqlite'));
  const projects = [], documents = {};
  try {
    db.exec("CREATE TABLE users(id BLOB); CREATE TABLE handoffs(id BLOB);" +
      "CREATE TABLE workspaces(id BLOB,name TEXT); INSERT INTO workspaces VALUES(x'10','offline');" +
      "CREATE TABLE projects(id BLOB,workspace_id BLOB,name TEXT,access_mode TEXT);" +
      "CREATE TABLE sessions(id BLOB,project_id BLOB,workspace_id BLOB,cwd TEXT,agent_kind TEXT,origin TEXT,actor_user TEXT);" +
      "CREATE TABLE observations(id BLOB,session_id BLOB,project_id BLOB,workspace_id BLOB,kind TEXT,body TEXT,created_at INTEGER);" +
      "CREATE INDEX idx_observations_session ON observations(session_id,created_at); BEGIN");
    owner.exec("CREATE TABLE threads(id TEXT,cwd TEXT,attached_thread_parent_id TEXT,agent_role TEXT," +
      "agent_path TEXT,agent_nickname TEXT,source TEXT,originator TEXT,thread_source TEXT);" +
      "CREATE TABLE thread_spawn_edges(child_thread_id TEXT); BEGIN");
    const observe = db.prepare("INSERT INTO observations VALUES(randomblob(16),?,?,x'10',?,?,?)");
    for (const [i,name] of ['项目甲','项目乙','项目丙'].entries()) {
      const root = join(home,name), project = Buffer.from([i+1]);
      fs.mkdirSync(root);
      const p = {root,exe,port:19077,server:'http://127.0.0.1:49374',nativePolicy:true,
        bank:id(),clients:['codex'],state:i===2?'down':'healthy'};
      p.dir = join(base,'data',folder(p));
      projects.push(p);
      db.prepare("INSERT INTO projects VALUES(?,x'10',?,'open')").run(project,name);
      const docs = documents[p.bank] = [];
      const events = [];
      const log = (at,kind) => events.push(new Date(at).toISOString()+' '+kind);
      for (const folder of ['done','queue']) fs.mkdirSync(join(p.dir,folder),{recursive:true});
      function session() {
        const sid = randomUUID(), bytes = Buffer.from(sid.replaceAll('-',''),'hex');
        db.prepare("INSERT INTO sessions VALUES(?,?,x'10',?,'codex',NULL,NULL)").run(bytes,project,root);
        owner.prepare("INSERT INTO threads VALUES(?,?,NULL,NULL,NULL,NULL,'vscode','Codex Desktop','user')").run(sid,root);
        return bytes;
      }
      function pair(sid, question, answer, at) {
        observe.run(sid,project,'user-prompt',question,BigInt(at-1000)*1000n);
        observe.run(sid,project,'stop',answer,BigInt(at)*1000n);
        const stamp = new Date(at).toISOString();
        const doc = {bank_id:p.bank,id:id(),tags:['local-memory-failover','codex'],created_at:stamp,
          matched_fields:['original_text'],original_text:stamp+' [codex]\n用户任务：'+question+'\n本轮结果：'+answer};
        docs.push(doc);
        write(join(p.dir,'done',doc.id+'.ok'),'');
        log(at-1000,'codex accepted');
        log(at,'codex completed');
      }
      if (i===0) {
        log(now-480000,'primary down');
        log(now-470000,'read hindsight');
        log(now-450000,'primary healthy');
        pair(session(),'蓝莓核验：入库多少箱？','核对完成，共 41 箱。',now-10000);
        const long = session();
        for(let batch=32;batch>0;batch--) {
          pair(long,'核对批次 '+batch,'批次 '+batch+' 完成',now-60000-(32-batch)*14400000);
        }
      } else if (i===1) {
        pair(session(),'青梅核验：入库多少盒？','共 12 盒。',now-90000);
        log(now-60000,'codex conflict');
        write(join(p.dir,'queue',id()+'.json'),{conflict:true});
      } else {
        pair(session(),'柑橘核验：还有库存吗？','备用记录显示 6 箱。',now-90000);
        log(now-60000,'primary down');
        log(now-59000,'read hindsight');
      }
      write(join(p.dir,'events.log'),events.join('\n')+'\n');
    }
    db.exec('COMMIT');
    owner.exec('COMMIT');
  } finally {
    db.close();
    owner.close();
  }
  write(join(base,'projects.json'),projects);
  write(join(base,'documents.json'),documents);
  write(join(base,'watch-state.json'),{updated:Math.floor(now/1000)});
  write(join(base,'memory.cjs'),"exports.projects=()=>require('./projects.json');exports.folder=p=>p.dir;exports.primary=p=>({state:p.state});");
  write(join(base,'windows.cjs'),"exports.capture=(p,c,phase,e,scope)=>{if(c!=='codex'||phase!=='before'||e.cwd!==p.root)return false;scope({project:require('node:path').basename(p.root),workspace:'offline'});return true};");
  // Use the real historical archive layout, with both independent digest records.
  const snap = join(store,'native-sort-20261229-1200'), name = 'native-snapshot.tar.gz';
  fs.mkdirSync(snap);
  const archive = join(snap,name);
  execFileSync(join(process.env.SystemRoot,'System32','tar.exe'),
    ['-czf',archive,'db/memory.sqlite'],{cwd:native,windowsHide:true,timeout:20000});
  const data = fs.readFileSync(archive), sha256 = digest(data);
  write(join(snap,'snapshot.json'),{sha256,bytes:data.length});
  write(join(snap,'deployment-sha256.json'),{[name]:sha256});
  return documents;
}

function response(documents, key, req) {
  if (req.method!=='GET') return [405,{}];
  if (req.headers.authorization!=='Bearer '+key) return [403,{}];
  const url = new URL(req.url,'http://127.0.0.1:19077');
  if (url.pathname==='/v1/default/banks') return [200,{banks:Object.keys(documents).map(bank_id=>({bank_id}))}];
  const match = /^\/v1\/default\/banks\/(mf-[\da-f]{32})\/documents(?:\/(mf-[\da-f]{32}))?$/.exec(url.pathname);
  if (!match || !documents[match[1]]) return [404,{}];
  const rows = documents[match[1]];
  if (match[2]) {
    const row = rows.find(item=>item.id===match[2]);
    return row?[200,row]:[404,{}];
  }
  const q = (url.searchParams.get('q')||'').toLowerCase();
  return [200,{items:rows.filter(row=>row.original_text.toLowerCase().includes(q))}];
}

function inspect({base,store,native}) {
  const projects = JSON.parse(fs.readFileSync(join(base,'projects.json'),'utf8'));
  const docs = JSON.parse(fs.readFileSync(join(base,'documents.json'),'utf8'));
  const file = join(native,'db','memory.sqlite');
  const db = new DatabaseSync(file,{readOnly:true});
  const hash = createHash('sha256');
  const add = f => hash.update(fs.readFileSync(f));
  const counts = [];
  try {
    for (const p of projects) {
      const primary = db.prepare('SELECT count(*) n FROM observations o JOIN sessions s ON o.session_id=s.id WHERE s.cwd=?').get(p.root).n;
      const count = dir => {
        const files = fs.readdirSync(join(p.dir,dir)).sort();
        for (const f of files) {hash.update(f);add(join(p.dir,dir,f));}
        return files.length;
      };
      counts.push({primary,hindsight:docs[p.bank].length,receipts:count('done'),queue:count('queue')});
    }
  } finally {db.close();}
  add(file);
  add(join(base,'documents.json'));
  let snapshots=0, restored=0;
  for (const entry of fs.readdirSync(store).sort()) {
    const target=join(store,entry);
    if (/^native-sort-\d{8}-\d{4}$/.test(entry)) {
      for (const f of ['native-snapshot.tar.gz','snapshot.json','deployment-sha256.json']) add(join(target,f));
      snapshots++;
    } else if (/^(ai-memory-.*\.tar\.gz|hindsight-.*\.dump)$/.test(entry)) {
      add(target);snapshots++;
    } else if (entry.startsWith('restored-ai-memory-')) {
      ensure(fs.readFileSync(file).equals(fs.readFileSync(join(target,'db','memory.sqlite'))),'Restored copy differs');
      restored++;
    }
  }
  return {counts,snapshots,restored,sha256:hash.digest('hex')};
}

function main(command) {
  ensure(process.platform==='win32' && os.hostname().toLowerCase()==='ai-desk','Only the assigned AI-Desk guest is allowed');
  const paths = location(process.env.USERPROFILE);
  ensure(/^(?:profile|mdqa)-[a-z0-9-]+$/i.test(path.basename(paths.home)) &&
    path.isAbsolute(paths.home) && !path.relative(paths.local,process.env.LOCALAPPDATA),'Expected an isolated profile');
  const stop = join(paths.base,'qa.stop');
  if (command==='inspect') return console.log(JSON.stringify(inspect(paths)));
  if (command==='stop') return write(stop,'stop');
  ensure(command==='serve','Usage: node qa-fixture.cjs serve|inspect|stop');
  const docs = seed(paths,Date.now());
  fs.copyFileSync(process.execPath,paths.node,fs.constants.COPYFILE_EXCL);
  const birth = execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command','(Get-Process -Id '+process.pid+').StartTime.ToFileTimeUtc()'],
    {windowsHide:true,encoding:'utf8',timeout:20000}).trim();
  ensure(/^\d{18}$/.test(birth),'Invalid server creation time');
  const key=randomBytes(32).toString('hex');
  write(join(paths.base,'api.key'),key);
  write(join(paths.base,'api.owner'),'['+process.pid+','+birth+']');
  const server = http.createServer((req,res)=>{
    const [code,data] = response(docs,key,req);
    res.writeHead(code,{'Content-Type':'application/json'});
    res.end(JSON.stringify(data));
  });
  server.listen(19077,'127.0.0.1',()=>{
    console.log('{"ready":true}');
    const end = Date.now()+90*60000;
    const heartbeat = setInterval(()=>{
      const file = join(paths.base,'watch-state.json');
      write(file+'.next',{updated:Math.floor(Date.now()/1000)});
      fs.renameSync(file+'.next',file);
    },60000);
    const timer = setInterval(()=>{
      if (Date.now()>end || fs.existsSync(stop)) {
        clearInterval(heartbeat);
        clearInterval(timer);server.close();server.closeAllConnections();
      }
    },1000);
  });
}
if (require.main===module) main(process.argv[2]);
module.exports = {location,seed,inspect,response};
