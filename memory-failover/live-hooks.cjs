#!/usr/bin/env node
'use strict';
// Local protocol acceptance. This intentionally writes synthetic events to
// the dedicated test project and bank. It never launches a model or a client.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout:delay} = require('node:timers/promises');
const m = require('./memory.cjs');
const name = 'mf-check-example';
const base = path.join(os.homedir(),'.memory-failover');
const local = process.env.LOCALAPPDATA;
const agents = {codex:'codex',agy:'antigravity-cli',gemini:'gemini-cli'};
const json = file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
let stage = 'preflight';

function check(ok) { if(!ok) throw Error('check') }
function config() {
  const p = json(path.join(base,'probe.json'));
  // Never allow CLI input or a modified probe to redirect test writes.
  check(p.root===path.join(base,name) && fs.realpathSync.native(p.root)===p.root &&
    p.bank===name && p.port===19077 && p.server==='http://127.0.0.1:49374' &&
    p.exe===path.join(local,'Programs','ai-memory','ai-memory.exe') &&
    p.nativePolicy===true && !p.background && !process.env.AI_MEMORY_DATA_DIR);
  for (const dir of [p.root,base,os.homedir()]) {
    for(const marker of ['.ai-memory.toml','.git']) check(!fs.existsSync(path.join(dir,marker)));
  }
  return p;
}

function native(p,client,event,input) {
  stage = client+'.native.'+event;
  const args=['hook','--agent',agents[client],'--event',event,'--server-url',p.server];
  if (event==='stop' && client!=='gemini') args.push('--capture-assistant');
  const env={...process.env,NO_PROXY:'localhost,127.0.0.1,::1'};
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  const result=spawnSync(p.exe,args,{cwd:p.root,input:JSON.stringify(input),env,windowsHide:true,timeout:12000});
  // Native stdout can contain handoff history. Discard both streams.
  check(result.status===0);
}

function agyFixture(id) {
  const brain=path.join(os.homedir(),'.gemini','antigravity-cli','brain');
  check(fs.realpathSync.native(brain)===brain);
  const dir=path.join(brain,id),sub=path.join(dir,'.system_generated'),logs=path.join(sub,'logs');
  for(const d of [dir,sub,logs]) fs.mkdirSync(d); // EEXIST stops before touching any existing file
  const file=path.join(logs,'transcript_full.jsonl');
  fs.writeFileSync(file,'',{flag:'wx'});
  let written='';
  return {file,step(row) {
    const line=JSON.stringify({...row,created_at:new Date().toISOString()})+'\n';
    fs.appendFileSync(file,line); written+=line;
  },close() {
    if(fs.realpathSync.native(file)!==file || fs.readFileSync(file,'utf8')!==written) return;
    fs.unlinkSync(file);
    for(const d of [logs,sub,dir]) if(!fs.readdirSync(d).length) fs.rmdirSync(d);
  }};
}

function primaryEvidence(p,client,id,prompt,answer) {
  const db=new DatabaseSync(path.join(local,'ai-memory','db','memory.sqlite'),{readOnly:true,timeout:500});
  try {
    db.exec('PRAGMA query_only=ON');
    const sid=Buffer.from(id.replaceAll('-',''),'hex');
    const row=db.prepare(`SELECT s.agent_kind=? AS agent,s.cwd=? COLLATE NOCASE AS cwd,
      p.name=? AS scope, s.ended_at IS NOT NULL AS ended, s.summary_page_id IS NOT NULL AS summary
      FROM sessions s JOIN projects p ON s.project_id=p.id WHERE s.id=?`).get(agents[client],p.root,p.bank,sid);
    if(!row)return {};
    const counts=db.prepare(`SELECT count(*) AS events,
      sum(kind='user-prompt') AS prompts,sum(kind='stop') AS stops,
      sum(kind='user-prompt' AND instr(body,?)>0) AS task,
      sum(kind='stop' AND instr(body,?)>0) AS reply FROM observations WHERE session_id=?`).get(prompt,answer,sid);
    const baton=db.prepare(`SELECT count(*) AS handoffs,count(accepted_by_session) AS claimed
      FROM handoffs WHERE from_session_id=?`).get(sid);
    return {...row,...counts,...baton};
  } finally { db.close() }
}

async function drive(p,client) {
  stage=client+'.fixture';
  const ag=client==='agy', gemini=client==='gemini';
  const id=randomUUID(),mark=randomUUID().slice(0,8);
  const prompt='MF probe '+client+' task '+mark, answer='MF probe '+client+' done '+mark;
  const tr=ag ? agyFixture(id) : null;
  const common=ag ? {conversationId:id,rootConversationId:id,workspacePaths:[p.root],transcriptPath:tr.file}
    : {cwd:p.root,session_id:id};
  const turn=client==='codex'?{turn_id:randomUUID()}:{};
  let cleanRead=false, entry;
  try {
    native(p,client,'session-start',{...common,hook_event_name:'SessionStart',source:'startup'});
    tr?.step({type:'USER_INPUT',source:'USER_EXPLICIT',step_index:0,status:'DONE',content:prompt});
    const start=ag ? {...common,invocationNum:0} :
      {...common,...turn,prompt,hook_event_name:gemini?'BeforeAgent':'UserPromptSubmit'};
    native(p,client,ag?'pre-invocation':'user-prompt-submit',start);
    stage=client+'.before';
    const out=await m.hook([p],client,'before',start);
    cleanRead=!JSON.stringify(out).includes('Hindsight');
    tr?.step({type:'PLANNER_RESPONSE',source:'MODEL',step_index:1,status:'DONE',content:answer});
    const stop=ag ? {...common,fullyIdle:true,terminationReason:'NO_TOOL_CALL'} :
      gemini ? {...common,hook_event_name:'AfterAgent',prompt,prompt_response:answer} :
      {...common,...turn,hook_event_name:'Stop',stop_hook_active:false,last_assistant_message:answer};
    native(p,client,'stop',stop);
    stage=client+'.after';
    await m.hook([p],client,'after',stop);
    await m.hook([p],client,'after',stop); // duplicate delivery on the bridge
    if(!ag)native(p,client,'session-end',{...common,hook_event_name:'SessionEnd',reason:'exit'});
    stage=client+'.queue';
    const dir=path.join(m.folder(p),'queue');
    const jobs=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>json(path.join(dir,f)))
      .filter(v=>v.client===client && v.content.includes(prompt));
    check(jobs.length===1 && jobs[0].pending && jobs[0].content.includes(answer));
    entry=jobs[0];
  } finally { tr?.close() }
  stage=client+'.verify';
  let nativeDB, status, doc;
  const deadline=Date.now()+60000;
  do {
    nativeDB=primaryEvidence(p,client,id,prompt,answer);
    status=(await m.hs(p,'/operations/'+encodeURIComponent(entry.pending))).status;
    if(status==='completed')doc=await m.hs(p,'/documents/'+encodeURIComponent(entry.id));
    if(doc && nativeDB.stops && (ag || nativeDB.ended)) break;
    if(['cancelled','failed'].includes(status))break;
    await delay(650);
  } while (Date.now()<deadline);
  const list=await m.hs(p,'/documents?limit=100');
  const seen=list.items.filter(v=>v.id===entry.id && v.bank_id===p.bank).length;
  const matched=doc?.id===entry.id && doc?.bank_id===p.bank && doc?.original_text===entry.content;
  if(matched && status==='completed') await m.retry(p,10);
  const receipt=fs.existsSync(path.join(m.folder(p),'done',entry.id+'.ok'));
  const passed=!!(nativeDB.agent && nativeDB.scope && nativeDB.cwd && nativeDB.task===1 &&
    nativeDB.prompts===1 && nativeDB.stops===1 && nativeDB.reply===(gemini?0:1) &&
    (ag || nativeDB.ended) && !nativeDB.claimed && cleanRead && status==='completed' && seen===1 && matched && receipt);
  console.log(JSON.stringify({client,nativeDB,cleanRead,status,documents:seen,matched,receipt,passed}));
  return passed;
}

async function main(){
  const clients=process.argv.slice(2);
  if(!clients.length)clients.push(...Object.keys(agents));
  check(clients.every(c=>Object.hasOwn(agents,c)) && new Set(clients).size===clients.length);
  const p=config();
  check(clients.every(c=>p.clients.includes(c)));
  const state=(await m.primary(p)).state;
  check(['healthy','missing'].includes(state));
  check(Array.isArray((await m.hs(p,'/documents?limit=1')).items));
  for(const client of clients){
    try { if(!await drive(p,client)) process.exitCode=1 }
    catch { console.error(JSON.stringify({client,stage,passed:false})); process.exitCode=1 }
  }
}
main().catch(()=>{ console.error(JSON.stringify({stage,passed:false}));process.exitCode=1 });
