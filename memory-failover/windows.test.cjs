'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {test,after} = require('node:test');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {agyTurn,agyIdle,eligible,capture,codexParent,codexClosed,codexStatus} = require('./windows.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'mf-windows-'));
after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
process.env.USERPROFILE=process.env.HOME=tmp;
process.env.CODEX_HOME=path.join(tmp,'.codex');
process.env.AI_MEMORY_DATA_DIR=path.join(tmp,'data');
const sid='10000000-0000-4000-8000-000000000010';
const agy=path.join(tmp,'.gemini','antigravity');
const logs=path.join(agy,'brain',sid,'.system_generated','logs');
fs.mkdirSync(logs,{recursive:true});
const transcriptPath=path.join(logs,'transcript.jsonl');
const event={conversationId:sid,workspacePaths:[tmp],transcriptPath,invocationNum:0};
const stop={...event,fullyIdle:true,terminationReason:'TERMINATION_REASON_NO_TOOL_CALL'};
const user={type:'USER_INPUT',source:'USER_EXPLICIT',content:'<USER_REQUEST>task</USER_REQUEST>metadata',step_index:0};
const answer={type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'result'};
const write=(...rows)=>fs.writeFileSync(transcriptPath,rows.map(v=>JSON.stringify(v)).join('\n'));

test('accept only an unambiguous top-level turn, including canonical UUID aliases',()=>{
  assert.equal(eligible('agy','before',{...event,rootConversationId:sid.toUpperCase()}),true);
  assert.equal(eligible('agy','after',stop),true);
  assert.equal(eligible('agy','after',{...stop,terminationReason:' model_stop '}),true);
  for (const patch of [{invocationNum:'0'},{invocationNum:null},{invocationNum:1},
     {workspacePaths:[tmp,logs]},{rootConversationId:'a-child'},{cwd:logs}]){
    assert.equal(eligible('agy','before',{...event,...patch}),false);
  }
  for(const patch of [{fullyIdle:false},{error:'failed'},{terminationReason:'cancelled'}])
    assert.equal(eligible('agy','after',{...stop,...patch}),false);
  for(const client of ['codex','gemini']){
    const e={session_id:'owner',agent_type:'main',cwd:tmp};
    assert.equal(eligible(client,'before',e),true);
    for(const patch of [{agent_id:'child'},{agent_type:'worker'},{subagentType:'worker'},
      {parentSessionId:'other'},{parent_session_id:'parent'},{stop_hook_active:true}])
      assert.equal(eligible(client,'after',{...e,...patch}),false);
  }
});

test('recover only visible text, never a prior answer, injected prompt or intermediate step',()=>{
  write(user,{...user,source:'HOOK',content:'injected'},
    {...answer,thinking:'hidden',content:[{type:'thinking',text:'secret'},
      {type:'text',text:'result'},{hidden:true,text:'secret'},{type:'tool',text:'secret'}]});
  assert.deepEqual(agyTurn(event,sid),{prompt:'task',reply:'result',step:'0'});
  assert.equal(agyTurn({...event,transcriptPath:pathToFileURL(transcriptPath).href},sid).reply,'result');
  for(const patch of [{tool_calls:[{}]},{toolCalls:[{}]},{is_final:false},{phase:'intermediate'},
    {channel:'analysis'},{status:'INCOMPLETE'},{content:[{type:'reasoning',text:'hidden'}]}]){
    write(user,answer,{...answer,...patch});
    assert.equal(agyTurn(event,sid).reply,undefined);
  }
  write(user,{...answer,source:'SYSTEM'});
  assert.equal(agyTurn(event,sid).reply,undefined);
  write(user,answer,{...user,step_index:5,content:'new task'});
  assert.deepEqual(agyTurn(event,sid),{prompt:'new task',step:'5'});
});

test('reject a different path, session, traversal, or hard link',()=>{
  write(user,answer);
  assert.deepEqual(agyTurn(event,'other'),{});
  const other=path.join(tmp,'transcript.jsonl');
  fs.copyFileSync(transcriptPath,other);
  for (const file of [other,logs+path.sep+'..'+path.sep+'logs'+path.sep+'transcript.jsonl'])
    assert.deepEqual(agyTurn({...event,transcriptPath:file},sid),{});
  const link=path.join(logs,'transcript_full.jsonl');
  fs.linkSync(other,link);
  assert.deepEqual(agyTurn({...event,transcriptPath:link},sid),{});
});

test('check Antigravity SQLite ownership even without rootConversationId',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(path.join(agy,'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,nesting_depth INTEGER,parent_conversation_id TEXT,agent_name TEXT,status,not_fully_idle,killed)');
    db.prepare("INSERT INTO conversation_summaries VALUES(?,0,null,null,'CASCADE_RUN_STATUS_IDLE',0,0)").run(sid);
    assert.equal(agyIdle('unknown'),false);
    assert.equal(agyIdle(sid),true);
    const update=db.prepare('UPDATE conversation_summaries SET nesting_depth=?,parent_conversation_id=?,agent_name=?');
    assert.equal(eligible('agy','before',event),true);
    for(const fields of [[1,null,null],[0,'parent',null],[0,null,'worker']]){
      update.run(...fields);
      assert.equal(eligible('agy','before',event),false);
      assert.equal(eligible('agy','after',stop),false);
      assert.equal(agyIdle(sid),false);
    }
    update.run(0,null,null);
  } finally { db.close() }
});

test('AGY idle requires a matching idle main session in every matching store',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const dir=path.join(tmp,'.gemini','antigravity-cli');
  fs.mkdirSync(dir);
  const db=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id,nesting_depth,parent_conversation_id,
      agent_name,status,not_fully_idle,killed,coordinator,has_waiting_steps,spawner_conversation_id,non_top_level)`);
    const insert=db.prepare("INSERT INTO conversation_summaries VALUES(?,0,null,null,'CASCADE_RUN_STATUS_IDLE',0,0,0,0,null,1)");
    insert.run('only-cli');
    assert.equal(agyIdle('only-cli'),true);
    insert.run(sid);
    assert.equal(agyIdle(sid),true);
    for(const col of ['not_fully_idle','killed','coordinator','has_waiting_steps','spawner_conversation_id']){
      db.exec('UPDATE conversation_summaries SET '+col+'=1');
      assert.equal(agyIdle(sid),false);
      db.exec('UPDATE conversation_summaries SET '+col+'=NULL');
    }
    db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'");
    assert.equal(agyIdle(sid),false);
  } finally {db.close()}
});

test('Codex exit requires exact ownership, a completed final turn and stable closure',async()=>{
  const {DatabaseSync}=require('node:sqlite');
  const dir=process.env.CODEX_HOME;
  fs.mkdirSync(dir);
  const saved=Math.floor(Date.now()/1000)-600, at=saved*1000+50;
  assert.equal(codexStatus(tmp,sid).state,'unknown');
  const db=new DatabaseSync(path.join(dir,'state_5.sqlite'));
  const history=new DatabaseSync(path.join(dir,'thread_history_1.sqlite'));
  const queue=new DatabaseSync(path.join(dir,'queue_1.sqlite'));
  try {
    db.exec(`CREATE TABLE threads(id PRIMARY KEY,cwd,source,thread_source,originator,archived,archived_at,
      created_at_ms,updated_at_ms,agent_role,agent_path,agent_nickname,attached_thread_parent_id);
      CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id)`);
    db.prepare(`INSERT INTO threads VALUES (?,?,'vscode','agent_created_thread','Codex Desktop',
      0,NULL,?,?,NULL,NULL,NULL,NULL)`).run(sid,path.toNamespacedPath(tmp),at-20000,at);
    history.exec('CREATE TABLE thread_turns(thread_id,rollout_ordinal,status,started_at,completed_at)');
    const turn=history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?)');
    turn.run(sid,1,'completed',saved-9,saved);
    queue.exec('CREATE TABLE queued_items(thread_id)');
    const closed=(host=null,time=at)=>codexClosed(tmp,sid,host,time);
    assert.deepEqual(codexStatus(tmp,sid),{state:'completed',completedAt:saved*1000});
    assert.equal(await codexParent(tmp,sid),null);
    assert.equal(codexStatus(tmp,'not-a-thread').state,'excluded');
    assert.equal(codexStatus(logs,sid).state,'excluded');
    assert.equal(codexStatus(tmp,sid.replace(/^1/,'2')).state,'excluded');
    assert.equal(await closed(),false,'idle desktop is not an exit');
    db.prepare('UPDATE threads SET archived=1,archived_at=?').run(saved+5);
    assert.equal(await closed(),true);
    assert.equal(await closed(null,Date.now()-1000),false);
    db.prepare('UPDATE threads SET archived_at=?').run(saved+590);
    assert.equal(await closed(),false,'recent archive');
    db.prepare('UPDATE threads SET archived_at=?,updated_at_ms=?').run(saved+5,at+8000);
    assert.equal(await closed(),false,'post-archive activity');
    db.prepare('UPDATE threads SET updated_at_ms=?').run(at);
    for(const column of ['agent_role','agent_path','agent_nickname','attached_thread_parent_id']){
      db.exec("UPDATE threads SET "+column+"='child'");
      assert.equal(codexStatus(tmp,sid).state,'excluded');
      db.exec('UPDATE threads SET '+column+'=NULL');
    }
    db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run('parent',sid);
    assert.equal(await closed(),false);
    db.exec('DELETE FROM thread_spawn_edges');
    queue.prepare('INSERT INTO queued_items VALUES(?)').run(sid);
    assert.equal(codexStatus(tmp,sid).state,'active');
    assert.equal(await closed(),false);
    queue.exec('DELETE FROM queued_items');
    turn.run(sid,2,'inProgress',saved+1,null);
    assert.equal(codexStatus(tmp,sid).state,'active');
    assert.equal(await closed(),false);
    history.exec('DELETE FROM thread_turns WHERE rollout_ordinal=2');
    db.exec("UPDATE threads SET source='exec',thread_source='background',archived=0,archived_at=NULL");
    assert.equal(codexStatus(tmp,sid).state,'excluded');
    db.exec("UPDATE threads SET thread_source='user'");
    const child=require('node:child_process').spawnSync(process.execPath,['-e',''],{windowsHide:true});
    const host={pid:child.pid,created:at-21000};
    assert.equal(await closed(),false,'no process identity');
    assert.equal(await closed({...host,pid:process.pid}),false,'process still alive');
    assert.equal(await closed({...host,created:at-5000}),false,'host started after the thread');
    assert.equal(await closed(host),true,'one-shot host gone, no activity or later turns');
    turn.run(sid,2,'completed',saved-2,saved);
    assert.equal(await closed(host),false,'reused exec thread');
    db.exec('DROP TABLE thread_spawn_edges');
    assert.equal(codexStatus(tmp,sid).state,'unknown','incomplete schema');
    assert.equal(await closed(host),false);
  } finally {db.close();history.close();queue.close()}
});

test('Node test harness is not a standalone Codex exec',async()=>{
  assert.equal(await codexParent(),null);
});

test('fail closed for an unavailable policy checker in production',async()=>{
  const p={root:tmp,nativePolicy:true,exe:path.join(tmp,'missing.exe')};
  assert.equal(await capture(p,'agy','before',event),false);
  assert.equal(await capture({...p,nativePolicy:false},'agy','before',event),true);
});

const exe=path.join(process.env.LOCALAPPDATA || tmp,'Programs','ai-memory','ai-memory.exe');
test('local ai-memory 3.7.5 checks capture without a server or spool',{skip:!fs.existsSync(exe)},async()=>{
  const p={root:tmp,nativePolicy:true,exe};
  let calls=0;
  const onScope=()=>{calls++};
  assert.equal(await capture(p,'codex','before',{cwd:tmp,session_id:'fixture'},onScope),true);
  assert.equal(calls,1);
  for (const client of ['codex','gemini','agy']) {
    const e=client==='agy'?event:{session_id:'fixture',cwd:tmp};
    for (const phase of ['before','after']) assert.equal(await capture(p,client,phase,e),true);
  }
  fs.writeFileSync(path.join(tmp,'.ai-memory.toml'),'workspace = "partial"\n');
  for (const client of ['codex','gemini','agy'])
    assert.equal(await capture(p,client,'before',client==='agy'?event:{cwd:tmp,session_id:'fixture'},onScope),false);
  assert.equal(calls,1);
  assert.equal(fs.existsSync(path.join(process.env.AI_MEMORY_DATA_DIR,'hook-spool')),false);
});
