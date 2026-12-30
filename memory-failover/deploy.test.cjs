'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process'),{createHash}=require('node:crypto');
const {join}=path,sha=b=>createHash('sha256').update(b).digest('hex');
const dir=fs.mkdtempSync(join(os.tmpdir(),'mf-transaction-'));
const home=join(dir,'user');
process.env.USERPROFILE=home;process.env.HOME=home;
for(const k of ['CODEX_HOME','GEMINI_CLI_HOME'])delete process.env[k];
const m=require('./memory.cjs'),{transaction}=require('./deploy.cjs');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const files=Object.entries(m.clients).map(([c,[f]],i)=>{
  const original=c==='agy'?{'ai-memory':{Stop:[{command:'ai-memory hook'}]}}:{hooks:{Stop:[{hooks:[{command:'ai-memory hook'}]}]}};
  const saved='old'+i,body=JSON.stringify(original);
  fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,body);
  fs.writeFileSync(join(dir,saved),body);return {path:f,saved,sha:sha(body)};
});
m.save(join(dir,'files.json'),files);
const plans=m.editFiles(['codex','gemini','agy'],true);
const verify=()=>files.forEach(r=>assert.equal(sha(fs.readFileSync(r.path)),r.sha));
test('exception rolls back, process interruption is recoverable; later edits survive',()=>{
  assert.throws(()=>transaction(dir,plans,false,()=>{throw Error('interruption')}),/interruption/);verify();
  const child=spawnSync(process.execPath,['-e',"require('./deploy.cjs').transaction(process.argv[1],[],false,()=>process.exit(73))",dir],{cwd:__dirname,env:process.env});
  assert.equal(child.status,73);assert.notEqual(sha(fs.readFileSync(plans[0].f)),files[0].sha);
  transaction(dir,[],true);verify();
  transaction(dir,plans);
  const before=fs.readFileSync(plans[1].f);
  fs.appendFileSync(plans[1].f,' ');assert.throws(()=>transaction(dir,[],true),/后续编辑/);
  fs.writeFileSync(plans[1].f,before);
  transaction(dir,[],true);verify();
  transaction(dir,plans);transaction(dir,[],true);verify();
});
test('sensitive material and hidden blocks are removed',()=>{
  const text=m.clean('口令：样例秘密\npostgres://user:probe@example.org/db\n<think>thinking-only</think>ok\nCookie: session=probe\nAuthorization: Bearer probe\napi_key="probe"');
  assert.doesNotMatch(text,/样例秘密|probe|thinking-only/);assert.match(text,/ok/);
});
test('permission, validation and project mismatch cannot downgrade to fallback',()=>{
  for(const stderr of ['401 unauthorized 500','403 forbidden','400 scope mismatch','404 project not found','invalid token: connection refused','429 Too Many Requests'])
    assert.notEqual(m.classify({err:{},stderr}).state,'down');
});
test('report oversized CLI output without reading a backup',()=>{
  const err={killed:true,code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'};
  assert.equal(m.classify({err,stderr:''}).state,'invalid');
});
test('remove plain language credentials, multiword labels and auth schemes',()=>{
  for(const value of ['password is probe-123','API key: probe-123','access_token=Bearer probe-123',
      'api-key = "probe-123 xy"','密码是probe-123','private_token: probe-123']){
    assert.doesNotMatch(m.clean(value),/probe-123/);
  }
});
test('privacy hold retains both queue items without any replay',async()=>{
  const p={root:dir,bank:'policy-test',port:19077,exe:join(dir,'missing-policy.exe'),nativePolicy:true};
  const q=join(m.folder(p),'queue');
  for(const item of [{id:'x',client:'codex'},{id:'y',page:'notes/memory-web-y.md',client:'web-gemini'}])
    m.save(join(q,item.id+'.json'),item);
  const old=global.fetch;let calls=0;
  global.fetch=async()=>{calls++;throw Error('network should be idle')};
  try{await m.retry(p,10,true)}finally{global.fetch=old}
  assert.equal(calls,0);assert.equal(fs.readdirSync(q).length,2);
  assert.equal(fs.readFileSync(join(m.folder(p),'events.log'),'utf8').match(/policy-hold/g)?.length,2);
});
