'use strict';
// All paths, transcripts, AI executable and Hindsight responses are synthetic.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const {join}=path;
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const tmp=fs.mkdtempSync(join(__dirname,'.test-'));after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
process.env.HOME=tmp;process.env.USERPROFILE=tmp;
for(const k of ['GEMINI_CLI_HOME','CODEX_HOME','MEMORY_AI_EXE','HINDSIGHT_API_TOKEN']) delete process.env[k];
const m=require('./memory.cjs');
const root=join(tmp,'项目 A');
fs.mkdirSync(root);
const p={root,port:9077,bank:'demo',clients:['codex','gemini','agy','web'],exe:join(tmp,'fake-ai-memory.cjs')};
fs.writeFileSync(p.exe,`#!/usr/bin/env node
const cmd=process.argv[2],f=require('node:fs');
if(cmd==='write-page') {f.writeFileSync('saved.md',f.readFileSync(0));process.exit(0)}
if(cmd==='read-page') {
 const path=process.argv[4];
 if(path==='notes/memory-web-1.md')console.log(JSON.stringify({path,body:'from primary'}));
 else if(f.existsSync('saved.md'))console.log(JSON.stringify({path,body:f.readFileSync('saved.md','utf8')}));
 else {console.error('404 Not Found');process.exitCode=1}
 return;
}
if(cmd!=='recent'||!process.argv.includes('--json'))process.exit(2);
const state=f.readFileSync('state','utf8');
if(state==='down-then-forbidden'){
 f.writeFileSync('state','403 Forbidden');
 f.writeSync(2,'Connection refused');process.exitCode=1;return;
}
if(!state.startsWith('[')){f.writeSync(2,state);process.exitCode=1;return}
console.log(state)`,{mode:0o700});
const state=s=>fs.writeFileSync(join(root,'state'),s);
const requestLog=[],docs=new Map();let offline=false;
global.fetch=async(url,options)=>{
  const {pathname,origin}=new URL(url);
  assert.equal(origin,'http://127.0.0.1:9077');
  assert.equal(options.redirect,'error');
  const body=options.body?JSON.parse(options.body):undefined;
  requestLog.push({pathname,body});
  if(offline)throw Error('daemon offline');
  const respond=x=>new Response(JSON.stringify(x));
  if(pathname==='/v1/default/banks')return respond({banks:[{bank_id:'demo'}]});
  assert.ok(pathname.startsWith('/v1/default/banks/demo/'));
  if(pathname.endsWith('/memories')){
    const item=body.items[0];docs.set(item.document_id,item.content);
    return respond({success:true,async:true,bank_id:'demo',operation_id:body.operation_id});
  }
  if(pathname.includes('/operations/'))return respond({status:'completed'});
  if(pathname.includes('/documents/')){
    const id=pathname.split('/').at(-1);
    return respond({bank_id:'demo',id,original_text:docs.get(id)});
  }
  if(pathname.endsWith('/memories/recall'))return respond({results:[{text:'from recall'}]});
  throw Error('unexpected endpoint');
};
const ev={cwd:root,session_id:'session-1',prompt:'测验 password="secret123"'};
test('distinguish empty result, refusal, timeout, 5xx, permission and scope',()=>{
  assert.equal(m.classify({out:'[]'}).state,'healthy');
  for(const [stderr,state] of [['GET /admin/recent 503 Service Unavailable','down'],['Connection refused','down'],['403 Forbidden','denied'],['401 Unauthorized','denied'],['404 Not Found','missing'],['invalid token value','configuration']]){
    assert.equal(m.classify({err:{},stderr}).state,state);
  }
  assert.equal(m.classify({err:{killed:true},stderr:''}).state,'down');
  assert.equal(m.classify({out:'{}'}).state,'invalid');
});
test('only opted-in root; a nested repository and siblings stay separate',()=>{
  fs.mkdirSync(join(root,'nested','.git'),{recursive:true});
  assert.equal(m.matchProject([p],root,'codex'),p);
  assert.equal(m.matchProject([p],join(root,'nested'),'codex'),undefined);
  assert.equal(m.matchProject([p],tmp,'codex'),undefined);
  assert.equal(m.matchProject([p],root,'other'),undefined);
});
test('preserve original hooks across install twice and remove',()=>{
  for(const c of Object.keys(m.clients)){
    const seed=c==='agy'?{'ai-memory':{Stop:[{command:'ai-memory hook'}]}}:{hooks:{Stop:[{hooks:[{command:'ai-memory hook'}]}]}};
    const once=m.amend(seed,c,true);
    assert.deepEqual(m.amend(once,c,true),once);
    assert.deepEqual(m.amend(once,c,false),seed);
    assert.notEqual(m.inspect(c,once).bridge,'-');
  }
});
test('Windows PowerShell and Antigravity command lines use different quoting',()=>{
  const a='C:\\Program Files\\node.exe',b='C:\\Users\\Jane Doe\\.memory-failover\\memory.cjs';
  for(const c of ['codex','gemini'])assert.equal(m.commandFor(c,'before',true,a,b),"& '"+a+"' '"+b+"' hook "+c+' before');
  assert.equal(m.commandFor('agy','after',true,a,b),a.replace(' ','^ ')+' '+b.replace(' ','^ ')+' hook agy after');
});
test('desktop rechecks transient downtime and honors an explicit denial without fallback',async()=>{
  state('down-then-forbidden');
  const result=await m.route({...p,nativePolicy:true},'');
  assert.equal(result.source,'none');
  assert.match(result.text,/denied/);
  assert.equal(requestLog.length,0);
  assert.equal(m.classify({err:{killed:true},stderr:'403 Forbidden'}).state,'denied');
});
test('healthy or denied primary never calls Hindsight; first down reads recall and recovers automatically',async()=>{
  state('[]');assert.equal((await m.route(p,'')).source,'ai-memory');
  // Give the simulated Node executable time to start. This tests a delivered
  // 403, not a timeout before it writes stderr. Keep both routing policies.
  state('403 Forbidden');
  for(const nativePolicy of [false,true]){
    const denial=await m.route({...p,nativePolicy,timeout:10000},'');
    assert.equal(denial.source,'none');
    assert.match(denial.text,/denied/);
  }
  assert.equal(requestLog.length,0);
  state('Connection refused');assert.match((await m.route(p,'继续')).text,/from recall/);
  const count=requestLog.length;state('[]');assert.equal((await m.route(p,'')).source,'ai-memory');
  assert.equal(requestLog.length,count);
});
test('Codex writes one scrubbed pair, no direct primary write, latest checkpoint injected on failure',async()=>{
  state('[]');assert.deepEqual(await m.hook([p],'codex','before',ev),{});
  const stop={...ev,last_assistant_message:'下一步修复测试'};
  await m.hook([p],'codex','after',stop);await m.hook([p],'codex','after',stop);
  assert.equal(docs.size,1);assert.doesNotMatch([...docs.values()][0],/secret123/);
  assert.equal(fs.existsSync(join(root,'saved.md')),false);
  state('GET /admin/recent 502 Bad Gateway');
  const out=await m.hook([p],'codex','before',{...ev,session_id:'session2'});
  assert.match(out.hookSpecificOutput.additionalContext,/下一步修复测试/);
  assert.equal(out.hookSpecificOutput.hookEventName,'UserPromptSubmit');
});
test('Gemini CLI writes after agent. Offline write can retry with the same operation ID',async()=>{
  state('[]');await m.hook([p],'gemini','before',ev);offline=true;
  await m.hook([p],'gemini','after',{...ev,prompt_response:'Gemini 已完成'});
  const last=requestLog.at(-1).body.operation_id;
  offline=false;await m.retry(p);
  assert.equal(requestLog.filter(r=>r.body?.operation_id===last).length,2);
  assert.match([...docs.values()].at(-1),/Gemini 已完成/);
  await m.retry(p);assert.equal(fs.readdirSync(join(m.folder(p),'queue')).length,0);
});
test('Antigravity only captures a completed main conversation and ignores thinking',async()=>{
  const dir=join(tmp,'.gemini','antigravity','brain','ag1','.system_generated','logs');
  fs.mkdirSync(dir,{recursive:true});
  const file=join(dir,'transcript.jsonl');
  const e={conversationId:'ag1',workspacePaths:[root],transcriptPath:file,invocationNum:0};
  fs.writeFileSync(file,JSON.stringify({type:'USER_INPUT',content:'<USER_REQUEST>整理</USER_REQUEST>'})+'\n');
  state('Connection refused');
  assert.deepEqual(await m.hook([p],'agy','before',{...e,rootConversationId:'different'}),{});
  assert.deepEqual(await m.hook([p],'agy','before',{...e,invocationNum:1}),{});
  const out=await m.hook([p],'agy','before',e);
  assert.match(out.injectSteps[0].systemMessage.systemMessage,/Hindsight/);
  const old=docs.size;fs.appendFileSync(file,JSON.stringify({type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',thinking:'not-captured',content:'已整理'}));
  await m.hook([p],'agy','after',{...e,fullyIdle:false,terminationReason:'NO_TOOL_CALL'});
  assert.equal(docs.size,old);
  await m.hook([p],'agy','after',{...e,fullyIdle:true,terminationReason:'NO_TOOL_CALL'});
  const s=[...docs.values()].at(-1);assert.match(s,/已整理/);assert.doesNotMatch(s,/not-captured/);
});
test('browser never lists disabled projects, delivers selected pair to both systems and supports native replies',async()=>{
  const message={action:'save',project:'demo',site:'chatgpt',prompt:'新任务',reply:'本轮已完成'};
  assert.equal((await m.nativeRequest([{...p,clients:['codex']}],message)).ok,false);
  const r=await m.nativeRequest([p],message);
  assert.equal(r.primary,true);assert.equal(r.backup,'accepted');
  assert.match(fs.readFileSync(join(root,'saved.md'),'utf8'),/本轮已完成/);
  assert.match([...docs.values()].at(-1),/本轮已完成/);
  state('[{"path":"notes/memory-web-1.md"}]');
  assert.match((await m.nativeRequest([p],{action:'read',project:'demo'})).text,/from primary/);
  state('[{"path":"notes/memory-web-1.md","updated_at":"2026-12-29T08:00:00Z"}]');
  assert.equal((await m.route(p,'继续之前的工作')).checkpointAt,Date.UTC(2026,11,29,8));
  const native=spawnSync(process.execPath,[join(__dirname,'memory.cjs'),'native'],{input:m.frame({action:'projects'})});
  assert.equal(native.status,0);assert.equal(native.stdout.readUInt32LE(0),native.stdout.length-4);
  assert.deepEqual(JSON.parse(native.stdout.subarray(4).toString()),{ok:true,projects:[]});
});
test('when both are offline the main agent can proceed',async()=>{
  state('Connection refused');offline=true;
  assert.equal((await m.route(p,'下一步')).source,'none');
  offline=false;
});
test('install checks active bank and primary, refuses competing hooks and supports removal',async()=>{
  const file=m.clients.codex[0];
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const init={hooks:{Stop:[{hooks:[{type:'command',command:'ai-memory hook'}]}]}};
  fs.writeFileSync(file,JSON.stringify({...init,hooks:{...init.hooks,UserPromptSubmit:[{hooks:[{command:'hindsight-codex-hook'}]}]}}));
  process.env.MEMORY_AI_EXE=p.exe;state('[]');
  const args=['install',root,'demo','9077','web,codex'];
  await assert.rejects(m.main(args),/Hindsight/);
  fs.writeFileSync(file,JSON.stringify(init));
  await m.main(args);await m.main(args);
  assert.ok(fs.existsSync(join(tmp,'.memory-failover','memory.cjs')));
  assert.equal(JSON.parse(fs.readFileSync(file)).hooks.Stop.length,2);
  await m.main(['remove']);assert.deepEqual(JSON.parse(fs.readFileSync(file)),init);
});
