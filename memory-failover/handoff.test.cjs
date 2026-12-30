'use strict';
// Synthetic lifecycle metadata and an isolated native schema, never the live store.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {receipt,load,select,preview,resume,spoolIdle}=require('./handoff.cjs');
const {clean}=require('./memory.cjs');

const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,32);
const uuid=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const id=s=>Buffer.from(s.replaceAll('-',''),'hex');
const p={root:path.resolve('mf-handoff-fixture'),clients:['codex','agy'],nativePolicy:true};
const scope={workspace:'local',project:'fixture'};
const W=id(uuid(1)),P=id(uuid(2)),Q=id(uuid(3));
const source=uuid(11),target=uuid(12),other=uuid(13);
const start=Date.now()-600000,end=start+40000;
const task='synthetic request',reply='synthetic result';

function fixture(t,client='codex'){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE users(id);
    CREATE TABLE workspaces(id BLOB PRIMARY KEY,name);
    CREATE TABLE projects(id BLOB PRIMARY KEY,workspace_id,name,access_mode);
    CREATE TABLE sessions(id BLOB PRIMARY KEY,workspace_id,project_id,agent_kind,cwd,origin,actor_user,
      started_at,ended_at);
    CREATE TABLE observations(session_id,workspace_id,project_id,kind,created_at,body);
    CREATE TABLE handoffs(from_session_id,workspace_id,project_id,created_at,state,manual DEFAULT 0,
      owner_user,to_agent,accepted_by,accepted_by_user,accepted_by_session);`);
  const run=(sql,...values)=>db.prepare(sql).run(...values);
  run('INSERT INTO workspaces VALUES(?,?)',W,scope.workspace);
  run("INSERT INTO projects VALUES(?,?,?,'open'),(?,?,?,'open')",P,W,scope.project,Q,W,'another');
  function session(sid,kind='codex',project=P){
    run('INSERT INTO sessions(id,workspace_id,project_id,agent_kind,cwd,started_at) VALUES(?,?,?,?,?,?)',
      id(sid),W,project,kind==='agy'?'antigravity-cli':kind,p.root,(start-100000)*1000);
  }
  function observe(sid,kind,time,body='other',project=P){
    run('INSERT INTO observations VALUES(?,?,?,?,?,?)',id(sid),W,project,kind,time*1000,body);
  }
  function baton(sid,state,time){
    run('INSERT INTO handoffs(from_session_id,workspace_id,project_id,state,created_at) VALUES(?,?,?,?,?)',
      id(sid),W,P,state,time*1000);
  }
  session(source,client);
  observe(source,'user-prompt',start,task);
  observe(source,'stop',end,reply);
  const row={...receipt(p,client,source,p.root,scope,start),done:true,finished:end,
    nonce:'turn-a',taskHash:hash(task),replyHash:hash(reply)};
  const current=receipt(p,client==='codex'?'agy':'codex',target,p.root,scope,end+30000);
  const life={codexStatus:()=>({state:'completed',completedAt:end}),agyIdle:()=>true};
  function read(changes={}){
    db.exec('PRAGMA query_only=ON; BEGIN');
    try{return select(db,p,{rows:[row],current,hash,clean,life,...changes})}
    finally{db.exec('ROLLBACK; PRAGMA query_only=OFF')}
  }
  return {run,session,observe,baton,row,current,life,read};
}

function denied(value){
  assert.notEqual(value?.state,'verified');
  assert.doesNotMatch(preview(value),/synthetic request|synthetic result/);
}

function tempDir(t){
  const root=fs.realpathSync.native(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(root,'mf-handoff-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(dir)),root);
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return dir;
}

test('legacy receipt proves one exact scoped read by name, nonce and clock, never a close',t=>{
  const f=fixture(t),dir=tempDir(t),turn=uuid(21);
  const file=path.join(dir,hash('codex:'+source)+'.json');
  const original=JSON.stringify({nonce:hash(source+':'+turn),done:true});
  fs.writeFileSync(file,original);
  fs.utimesSync(file,end/1000,end/1000);
  const initial=fs.statSync(file).mtimeMs;
  const rows=load(dir,hash);
  assert.equal(rows.length,1);
  const [legacy]=rows;
  f.life.codexTurnId=(root,sid)=>root===p.root&&sid===source?turn:undefined;
  const v=f.read({rows});
  assert.equal(v.state,'verified');
  assert.equal(v.result,reply);
  assert.equal(v.row.sid,source);
  assert.equal(v.closable,false);
  assert.equal(f.read({rows,current:undefined,closing:v.row}),undefined);
  denied(f.read({rows,current:undefined}));
  for(const key of ['workspace','project'])denied(f.read({rows,current:{...f.current,[key]:null}}));
  for(const patch of [{nonce:'not-the-turn'},{finished:end+30001},{legacy:hash('codex:'+other)+'.json'}])
    denied(f.read({rows:[{...legacy,...patch}]}));
  f.life.codexTurnId=()=>uuid(22);
  denied(f.read({rows}));
  f.life.codexTurnId=()=>turn;
  f.observe(source,'user-prompt',end+400);
  denied(f.read({rows}));
  assert.equal(fs.readFileSync(file,'utf8'),original);
  assert.equal(fs.statSync(file).mtimeMs,initial);
  assert.deepEqual(fs.readdirSync(dir),[path.basename(file)]);
});

test('closing authorizes only the selected completed Codex receipt, with no private body',t=>{
  const f=fixture(t);
  const close=(closing=f.row,options={})=>f.read({current:undefined,closing,...options});
  const v=close();
  assert.equal(v.state,'safe-to-end');
  assert.equal(v.row.sid,source);
  assert.equal(v.row.nonce,f.row.nonce);
  assert.equal(preview(v),'');
  assert.doesNotMatch(JSON.stringify(v),/synthetic request|synthetic result/);
  for(const patch of [{sid:other},{nonce:'different'},{nonce:''},{legacy:'old.json'},{client:'agy'},
      {project:'changed'}, {workspace:'changed'}, {finished:end-1}])
    assert.notEqual(close({...f.row,...patch})?.state,'safe-to-end');
  for(const opts of [{current:f.current},{rows:[]},{rows:[f.row,f.row]},
      {rows:[{...f.row,replyHash:hash('other')}]},{rows:[{...f.row,done:false}]}])
    assert.notEqual(close(f.row,opts)?.state,'safe-to-end');
  for(const state of ['excluded','unknown','active']){
    const life={...f.life,codexStatus:()=>({state,completedAt:end})};
    assert.notEqual(close(f.row,{life})?.state,'safe-to-end');
  }
  f.observe(source,'tool-call',end);
  assert.notEqual(close()?.state,'safe-to-end','simultaneous native activity');
  f.run("DELETE FROM observations WHERE kind='tool-call'");
  f.observe(source,'tool-call',end+1);
  assert.notEqual(close()?.state,'safe-to-end','later native activity');
  f.run("DELETE FROM observations WHERE kind='tool-call'");
  f.baton(source,'open',end+1000);
  assert.notEqual(close()?.state,'safe-to-end','existing handoff');
  f.run('UPDATE sessions SET ended_at=?',(end+2000)*1000);
  assert.deepEqual(close(),{state:'ended'});
});

test('spool must contain only locks and completed recovery receipts',t=>{
  const dir=tempDir(t);
  const recovery=path.join(dir,'.recovery'),group=path.join(recovery,'a'.repeat(64));
  assert.equal(spoolIdle(dir),true);
  fs.writeFileSync(path.join(dir,'drain.lock'),'');
  fs.mkdirSync(group,{recursive:true});
  fs.writeFileSync(path.join(group,'item.completed'),'');
  assert.equal(spoolIdle(dir),true);
  for(const [parent,name] of [[dir,'inflight.tmp'],[dir,'native.json'],[dir,'unexpected.completed'],
    [recovery,'job.active'],[group,'work.active'],[group,'work.tmp'],[group,'work.completed.tmp']]){
    const file=path.join(parent,name);
    fs.writeFileSync(file,'');
    assert.equal(spoolIdle(dir),false,name);
    fs.unlinkSync(file);
  }
  assert.equal(spoolIdle(dir),true);
  fs.mkdirSync(path.join(recovery,'unexpected'));
  assert.equal(spoolIdle(dir),false);
});

test('late open for older work cannot displace a verified newer expired completion',t=>{
  const f=fixture(t);
  f.session(other);
  f.observe(other,'user-prompt',start-60000);
  f.observe(other,'stop',start-40000);
  f.baton(source,'expired',end+1000);
  denied(f.read()); // expiry alone never justifies resurfacing an item
  f.baton(other,'open',end+2000);
  const v=f.read();
  assert.equal(v.state,'verified');
  assert.equal(v.closable,false);
  assert.equal(v.row.sid,source);
  assert.match(preview(v),/synthetic request/);
  assert.match(preview(v),/synthetic result/);
  assert.deepEqual(f.read(),v,'repeating the read never consumes a handoff');
  f.observe(other,'stop',end+1);
  denied(f.read());
});

test('a live session may be previewed without claiming or closing it',t=>{
  const f=fixture(t);
  assert.equal(f.read().state,'verified');
  assert.equal(f.read().closable,false,'a receiver cannot trigger finalization');
  assert.equal(f.read({current:undefined}).closable,true,'only a candidate for the separate exit check');
  f.run('UPDATE sessions SET ended_at=?',(end+1000)*1000);
  assert.equal(f.read({current:undefined}).closable,false);
  f.run('UPDATE sessions SET ended_at=NULL');
  f.baton(source,'open',end+1000);
  assert.equal(f.read({current:undefined}).closable,false);
});

test('an expired checkpoint predating a new desktop turn cannot hide new work',t=>{
  const f=fixture(t);
  f.baton(source,'expired',start-1000);
  assert.equal(f.read().state,'verified');
  f.baton(source,'expired',end+1000);
  denied(f.read());
});

test('matching native writes may arrive late without inventing a later task',t=>{
  const f=fixture(t);
  f.run('UPDATE observations SET created_at=created_at+90000000');
  assert.equal(f.read()?.state,'verified');
  f.run('UPDATE observations SET created_at=created_at+300000000');
  denied(f.read());
});

test('manual, directed, owned, cancelled and already accepted handoffs are never replaced',t=>{
  const f=fixture(t);
  f.baton(source,'open',end+1000);
  for(const [field,value] of [['manual',1],['to_agent','codex'],['owner_user','other'],
      ['accepted_by','agy'],['accepted_by_user','other'],['accepted_by_session',id(other)],
      ['state','accepted'],['state','cancelled']]){
    f.run('UPDATE handoffs SET '+field+'=?',value);
    denied(f.read());
    f.run('UPDATE handoffs SET '+field+'=?',field==='state'?'open':field==='manual'?0:null);
  }
  f.baton(other,'open',end+2000);
  f.run('UPDATE handoffs SET manual=1 WHERE from_session_id=?',id(other));
  denied(f.read());
});

test('other projects cannot inject, block, or inherit a result',t=>{
  const f=fixture(t);
  f.session(other,'codex',Q);
  f.observe(other,'user-prompt',end+1,'different project',Q);
  assert.equal(f.read().state,'verified');
  denied(f.read({current:{...f.current,project:'another'}}));
  denied(f.read({current:{...f.current,workspace:'another'}}));
  denied(f.read({rows:[{...f.row,project:'another'}]}));
  f.run('UPDATE sessions SET cwd=? WHERE id=?',path.join(p.root,'subproject'),id(source));
  denied(f.read());
});

test('unmarked receiver requires positive matching native project IDs',t=>{
  const f=fixture(t);
  const current={...f.current,workspace:null,project:null};
  const rows=[{...f.row,workspace:null,project:null}];
  denied(f.read({rows,current}));
  f.session(target,'agy',Q);
  denied(f.read({rows,current}));
  f.run('UPDATE sessions SET project_id=? WHERE id=?',P,id(target));
  assert.equal(f.read({rows,current}).state,'verified');
});

test('a named receiver belonging to another owner is not a missing receiver',t=>{
  const f=fixture(t);
  f.session(target,'agy');
  assert.equal(f.read().state,'verified');
  f.run("UPDATE sessions SET actor_user='another' WHERE id=?",id(target));
  denied(f.read());
});

test('an owned source, private project, or multi-user installation fails closed',t=>{
  const f=fixture(t);
  f.run("UPDATE sessions SET actor_user='another'");
  denied(f.read());
  f.run("UPDATE sessions SET actor_user=NULL,origin='import'");
  denied(f.read());
  f.run('UPDATE sessions SET origin=NULL');
  f.run("UPDATE projects SET access_mode='private'");
  denied(f.read());
  f.run("UPDATE projects SET access_mode='open'");
  f.run('INSERT INTO users VALUES(1)');
  denied(f.read());
});

test('parallel, active, unfinished, duplicate or overlapping receipts block automatic selection',t=>{
  const f=fixture(t);
  const parallel={...f.row,sid:other,started:start-5000,finished:start};
  f.life.codexStatus=(_,sid)=>({state:'completed',completedAt:sid===other?parallel.finished:end});
  denied(f.read({rows:[f.row,parallel]}));
  denied(f.read({rows:[f.row,f.row]}));
  denied(f.read({current:{...f.current,started:end}}));
  denied(f.read({rows:[{...f.row,done:false}]}));
  denied(f.read({rows:[{...f.row,finished:start-1}]}));
  denied(f.read({rows:[{...f.row,finished:Date.now()+30000}]}));
  f.life.codexStatus=()=>({state:'completed',completedAt:end-30001});
  denied(f.read());
  for(const state of ['active','unknown']){
    f.life.codexStatus=()=>({state,completedAt:0});
    assert.equal(f.read().state,'ambiguous');
  }
});

test('a helper is ignored but untracked new native work and another source turn block preview',t=>{
  const f=fixture(t);
  f.session(other);
  f.observe(other,'user-prompt',end+500);
  denied(f.read());
  f.life.codexStatus=(_,sid)=>sid===other?{state:'excluded',completedAt:0}:{state:'completed',completedAt:end};
  const helper={...f.row,sid:other,started:end+500,done:false};
  assert.equal(f.read({rows:[helper,f.row]}).state,'verified');
  f.observe(source,'user-prompt',end+1000);
  denied(f.read());
});

test('an excluded Codex helper with empty stop and automatic open cannot overshadow real work',t=>{
  const f=fixture(t);
  f.session(other);
  f.observe(other,'user-prompt',end+1000,'auxiliary request');
  f.observe(other,'stop',end+2000,'');
  f.baton(other,'open',end+3000);
  const helper={...f.row,sid:other,started:end+1000,finished:end+2000,done:false};
  const rows=[helper,f.row];
  f.life.codexStatus=(_,sid)=>sid===other?{state:'excluded',completedAt:0}:{state:'completed',completedAt:end};
  const v=f.read({rows});
  assert.equal(v?.state,'verified');
  assert.equal(v.row.sid,source);
  assert.equal(v.result,reply);
  assert.doesNotMatch(preview(v),/auxiliary request/);
  f.run("UPDATE observations SET body='real work' WHERE session_id=? AND kind='stop'",id(other));
  denied(f.read({rows}));
});

test('an earlier receiver turn that overlapped the source must not be overwritten',t=>{
  const f=fixture(t);
  f.session(target,'agy');
  f.observe(target,'user-prompt',start-10000);
  f.observe(target,'stop',end+2000);
  denied(f.read({previous:{done:true,started:start-10000,finished:end+2000}}));
});

test('conflicting observations at the exact same native timestamp are ambiguous',t=>{
  const f=fixture(t);
  for(const [kind,time] of [['stop',end],['user-prompt',start]]){
    f.observe(source,kind,time,'conflicting copy');
    denied(f.read());
    f.run("DELETE FROM observations WHERE body='conflicting copy'");
  }
});

test('desktop nanosecond metadata and a delayed prior Stop do not reorder verified receipts',t=>{
  const f=fixture(t);
  f.run('ALTER TABLE sessions ADD COLUMN display_name_updated_ns INTEGER');
  f.run('UPDATE sessions SET display_name_updated_ns=1798533919273656200');
  f.session(other,'agy');
  f.observe(other,'user-prompt',start-40000,task);
  f.observe(other,'stop',start+1000,reply);
  const old={...f.row,client:'agy',sid:other,started:start-40000,finished:start-10000};
  const read=()=>f.read({rows:[old,f.row]});
  assert.equal(read()?.state,'verified');
  old.replyHash=hash('different');
  denied(read());
});

test('AGY must be idle and its completed reply must match both receipts',t=>{
  const f=fixture(t,'agy');
  f.life.agyIdle=()=>false;
  assert.equal(f.read().state,'ambiguous');
  f.life.agyIdle=sid=>sid===source;
  assert.equal(f.read().state,'verified');
  assert.equal(f.read({current:undefined}).closable,false,'AGY does not emit a native SessionEnd');
  for(const field of ['taskHash','replyHash'])denied(f.read({rows:[{...f.row,[field]:hash('changed')}]}));
  f.run("UPDATE observations SET body='edited' WHERE kind='stop'");
  denied(f.read());
});

test('a missing native stop or an overflow of unverified local work fails closed',t=>{
  const f=fixture(t);
  f.run("DELETE FROM observations WHERE kind='stop'");
  denied(f.read());
  f.observe(source,'stop',end,reply);
  assert.equal(f.read().state,'verified');
  for(let n=1;n<=127;n++)f.observe(source,'stop',start-n);
  denied(f.read());
});

test('same receiver and newer previous work are never replaced with older context',t=>{
  const f=fixture(t);
  denied(f.read({current:{...f.row,started:end+50000}}));
  denied(f.read({previous:{done:true,started:end+1}}));
  assert.equal(f.read({previous:{done:true,started:start-1}}).state,'verified');
  assert.equal(resume('继续之前的工作。'),true);
  assert.equal(resume('不要继续之前的工作。'),false);
  assert.equal(receipt(p,'codex',source,path.join(p.root,'nested'),scope,start),undefined);
  assert.equal(receipt(p,'codex','invalid',p.root,scope,start),undefined);
});
