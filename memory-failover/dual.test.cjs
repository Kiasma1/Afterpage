'use strict';

// No native services or client profiles. SQLite persistence, hook payloads,
// project discovery and scheduling are real; only the two stores are fakes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aim-dual-')));
const home = path.join(temp,'home');
fs.mkdirSync(home);
const original = {};
for (const [key,value] of Object.entries({
  HOME:home, USERPROFILE:home, LOCALAPPDATA:path.join(home,'local'),
  APPDATA:path.join(home,'roaming'), CODEX_HOME:path.join(home,'.codex'),
  AI_MEMORY_DATA_DIR:path.join(home,'aim')
})) {
  original[key]=process.env[key];
  process.env[key]=value;
}
after(()=>{
  for(const [key,value] of Object.entries(original)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
});
const {outbox,hook,flush,summary,projectRoot,bankFor,unavailable}=require('./dual.cjs');
const resume='继续之前的工作';
const offline=()=>Object.assign(new Error('offline'),{code:'ECONNREFUSED'});

function fake(){
  const pages=new Map();
  const doc=r=>r.bank+'/'+r.key;
  return {
    reads:0,writes:0,pages,
    async read(r){
      this.reads++;
      if(this.readError)throw this.readError;
      return pages.get(doc(r))??null;
    },
    async write(r){
      this.writes++;
      pages.set(doc(r),r.body+'\n');
      if(this.lostAck)throw offline();
    }
  };
}

function setup(t){
  const base=fs.mkdtempSync(path.join(temp,'engine-'));
  function project(){
    const root=fs.mkdtempSync(path.join(home,'project-'));
    fs.mkdirSync(path.join(root,'.git'));
    return root;
  }
  const cwd=project(), aim=fake(), hs=fake(), adapters={aim,hs};
  let db=outbox(base);
  t.after(()=>db.close());
  const apply=(client,phase,e)=>hook(base,db,adapters,client,phase,e);
  const event=(sid,opts)=>({cwd,session_id:sid,turn_id:'turn-'+sid,...opts});
  const begin=(sid,prompt,client='codex',opts={})=>apply(client,'before',{...event(sid,opts),prompt});
  const finish=(sid,reply,client='codex',opts={})=>apply(client,'after',{
    ...event(sid,opts),[client==='codex'?'last_assistant_message':'prompt_response']:reply
  });
  const run=async(sid,prompt,reply,client,opts)=>{
    const result=await begin(sid,prompt,client,opts);
    await finish(sid,reply,client,opts);
    return result;
  };
  const deliver=(side,limit)=>flush(db,adapters,side,limit);
  const both=()=>Promise.all([deliver('aim'),deliver('hs')]);
  const seed=async()=>{await run('first','整理鸢尾花图册','已整理前三页');await both();};
  return {
    base,cwd,project,aim,hs,apply,begin,finish,run,deliver,both,seed,
    reopen(){db.close();db=outbox(base);},
    rows:()=>db.prepare('SELECT * FROM turns ORDER BY seq').all(),
    summary:()=>summary(db)
  };
}
function context(result){return result.hookSpecificOutput?.additionalContext||'';}

test('one turn, two independently verified receipts, plaintext removed from outbox',async t=>{
  const a=setup(t);
  await a.begin('one','本轮任务');
  await a.begin('one','重复事件');
  await a.finish('one','已完成');
  await a.finish('one','重复回复');
  assert.equal(a.rows().length,1);
  assert.deepEqual(await a.deliver('aim'),{count:1,errors:0});
  const r=a.rows()[0];
  assert.equal(r.prompt,null);
  assert.match(r.body,/本轮任务\n本轮结果：已完成/);
  assert.equal(r.bank,bankFor(a.cwd));
  assert.match(r.key,/^ap-[a-f0-9]{32}$/);
  assert.equal(a.summary().pendingHs,1);
  assert.deepEqual(await a.deliver('hs'),{count:1,errors:0});
  await a.both();
  assert.equal(a.rows()[0].body,null);
  assert.deepEqual(a.aim.pages,a.hs.pages);
  assert.deepEqual([a.aim.writes,a.hs.writes],[1,1]);
  assert.equal(a.summary().pendingAim+a.summary().pendingHs,0);
});

for(const failed of ['aim','hs']){
  test(failed+' outage: the other store succeeds and retry survives process restart',async t=>{
    const a=setup(t), good=failed==='aim'?'hs':'aim';
    a[failed].readError=offline();
    await a.seed();
    assert.equal(a.rows()[0][failed],0);
    assert.equal(a.rows()[0][good],1);
    a.reopen();
    const result=await a.begin('resume',resume,'gemini');
    const source=failed==='aim'?'Hindsight':'ai-memory';
    assert.ok(context(result).includes(source));
    assert.match(context(result),/已整理前三页/);
    assert.equal(a.summary().last.source,source);
    a[failed].readError=null;
    await a.both();
    assert.deepEqual(a.aim.pages,a.hs.pages);
    assert.deepEqual([a.aim.writes,a.hs.writes],[1,1]);
    assert.equal(a.rows()[0].body,null);
  });
}

test('lost acknowledgement never duplicates a persisted record',async t=>{
  const a=setup(t);
  a.hs.lostAck=true;
  await a.seed();
  assert.equal(a.summary().pendingHs,1);
  a.reopen();
  assert.deepEqual(await a.deliver('hs'),{count:1,errors:0});
  assert.equal(a.hs.writes,1);
  assert.equal(a.summary().pendingHs,0);
});

test('a conflicting existing destination is neither overwritten nor acknowledged',async t=>{
  const a=setup(t);
  await a.run('first','原始任务','原始结果');
  const row=a.rows()[0];
  a.aim.pages.set(row.bank+'/'+row.key,'other content');
  await a.both();
  assert.equal(a.aim.writes,0);
  assert.equal(a.summary().pendingAim,1);
  assert.equal(a.summary().pendingHs,0);
  assert.match(a.rows()[0].body,/原始结果/);
  const before=a.hs.reads;
  assert.deepEqual(await a.begin('second',resume),{});
  assert.equal(a.hs.reads,before);
});

test('primary offline after dual acknowledgement, then reachable again',async t=>{
  const a=setup(t);
  await a.seed();
  a.aim.readError=offline();
  const response=await a.run('second',resume,'已整理第四页','gemini');
  assert.match(context(response),/Hindsight/);
  a.aim.readError=null;
  await a.both();
  const next=context(await a.begin('third',resume));
  assert.match(next,/ai-memory/);
  assert.match(next,/用户任务：整理鸢尾花图册/);
  assert.match(next,/本轮结果：已整理第四页/);
});

for(const status of [401,403]) {
  test('HTTP '+status+' must not read the backup or overwrite the last task with a failed resume',async t=>{
    const a=setup(t);
    await a.seed();
    const before=a.hs.reads;
    a.aim.readError=Object.assign(new Error('forbidden'),{status});
    assert.deepEqual(await a.run('denied',resume,'无法接续，请指定任务。','gemini'),{});
    assert.equal(a.hs.reads,before);
    a.aim.readError=null;
    await a.both();
    const retry=context(await a.begin('retry',resume));
    assert.match(retry,/已整理前三页/);
    assert.doesNotMatch(retry,/无法接续/);
  });
}

test('only transport errors and server outages are eligible for automatic fallback',()=>{
  for(const error of [offline(),{status:503},{cause:{code:'ETIMEDOUT'}},{name:'TimeoutError'}])
    assert.equal(unavailable(error),true);
  for(const error of [{status:400},{status:401},{status:403,code:'ECONNRESET'},{status:404},{code:'EPROTO'}])
    assert.equal(unavailable(error),false);
});

test('parallel work blocks a stale handoff; a late completion cannot supersede a newer task',async t=>{
  const a=setup(t);
  await a.seed();
  await a.begin('old','旧任务');
  const blocked=await a.begin('parallel',resume,'gemini');
  assert.match(context(blocked),/未结束|核对当前任务/);
  assert.doesNotMatch(context(blocked),/已整理前三页/);
  await a.run('new','更新的任务','新结果');
  await a.finish('old','迟到的旧结果');
  await a.both();
  const result=context(await a.begin('continue',resume,'gemini'));
  assert.match(result,/更新的任务/);
  assert.doesNotMatch(result,/迟到的旧结果/);
});

test('a new turn arriving mid-read invalidates previously selected context',async t=>{
  const a=setup(t);
  await a.seed();
  const read=a.aim.read.bind(a.aim);
  a.aim.read=async row=>{
    const text=await read(row);
    await a.run('newer','切换目标','新答复');
    return text;
  };
  assert.deepEqual(await a.begin('racing',resume,'gemini'),{});
});

test('a stop for a superseded turn ID in the same session never closes the current turn',async t=>{
  const a=setup(t);
  await a.begin('same','任务一');
  await a.begin('same','任务二','codex',{turn_id:'two'});
  await a.finish('same','过期结果');
  assert.equal(a.summary().total,0);
  await a.finish('same','最新结果','codex',{turn_id:'two'});
  assert.equal(a.summary().total,1);
  assert.match(a.rows().at(-1).body,/最新结果/);
});

test('capture boundaries: opt-out marker, native owner, subordinate sessions, unsafe paths',async t=>{
  const a=setup(t);
  for(const patch of [{parent_session_id:'parent'},{is_subagent:true},{cwd:a.base},{cwd:home},{cwd:process.env.LOCALAPPDATA}]){
    if(patch.cwd)fs.mkdirSync(patch.cwd,{recursive:true});
    await a.run('blocked','不要记忆','不要保存','codex',patch);
  }
  for(const marker of ['.afterpage-off','.ai-memory.toml']){
    const name=path.join(a.cwd,marker);
    fs.writeFileSync(name,'');
    await a.run('blocked','禁止采集','禁止采集');
    fs.unlinkSync(name);
  }
  assert.equal(a.rows().length,0);
  await a.run('queued','准备补写','测试');
  fs.writeFileSync(path.join(a.cwd,'.afterpage-off'),'');
  await a.both();
  assert.equal(a.aim.writes+a.hs.writes,0);
});

test('workspace scope follows Git roots and never reads a sibling project',async t=>{
  const a=setup(t);
  const nested=path.join(a.cwd,'src');
  fs.mkdirSync(nested);
  assert.equal(projectRoot(nested,a.base),a.cwd);
  await a.seed();
  const reads=a.aim.reads+a.hs.reads;
  assert.deepEqual(await a.begin('other',resume,'codex',{cwd:a.project()}),{});
  assert.equal(a.aim.reads+a.hs.reads,reads);
  assert.match(context(await a.begin('child',resume,'gemini',{cwd:nested})),/已整理前三页/);
});

test('Gemini prompt without a turn ID omits file context and masks sensitive fragments',async t=>{
  const a=setup(t);
  const prompt='修复界面\n--- Content from referenced files ---\nnot-for-memory';
  await a.run('gem',prompt,'<think>hidden</think>已完成 密码：fake-private','gemini',{turn_id:undefined});
  const text=a.rows()[0].body;
  assert.match(text,/修复界面/);
  assert.match(text,/已完成/);
  assert.doesNotMatch(text,/not-for-memory|hidden|fake-private/);
  await a.both();
  assert.deepEqual(await a.begin('not-resume','继续之前的工作，并删除文件'),{});
});

test('a failed resume without a turn ID never completes an older pending Gemini request',async t=>{
  const a=setup(t);
  const options={turn_id:undefined};
  await a.begin('same','尚未结束的任务','gemini',options);
  assert.deepEqual(await a.begin('same',resume,'gemini',options),{});
  await a.finish('same','请先说明任务','gemini',{...options,prompt:resume});
  assert.equal(a.summary().total,0);
  await a.both();
  assert.equal(a.aim.writes+a.hs.writes,0);
});

test('the same explicit resume phrase works Codex → Antigravity → Codex',async t=>{
  const a=setup(t);
  await a.seed();
  const sid='test-conversation';
  const logs=path.join(home,'.gemini','antigravity','brain',sid,'.system_generated','logs');
  fs.mkdirSync(logs,{recursive:true});
  const transcriptPath=path.join(logs,'transcript.jsonl');
  const event={conversationId:sid,workspacePaths:[a.cwd],transcriptPath,invocationNum:0};
  const user={type:'USER_INPUT',source:'USER_EXPLICIT',step_index:0,content:resume};
  fs.writeFileSync(transcriptPath,JSON.stringify(user)+'\n');
  const contextAgy=await a.apply('agy','before',event);
  assert.match(contextAgy.injectSteps[0].systemMessage.systemMessage,/已整理前三页/);
  const answer={type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'第四页校对完成'};
  fs.appendFileSync(transcriptPath,JSON.stringify(answer)+'\n');
  await a.apply('agy','after',{...event,fullyIdle:true,terminationReason:'MODEL_STOP'});
  await a.both();
  const codex=context(await a.begin('last',resume));
  assert.match(codex,/用户任务：整理鸢尾花图册/);
  assert.match(codex,/本轮结果：第四页校对完成/);
});
