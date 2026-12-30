// End-to-end protocol test. Uses loopback only, a temporary user home and fake records.
'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),http=require('node:http'),fs=require('node:fs'),{join}=require('node:path');
const {frame}=require('./memory.cjs');
test('HTTP, installed CLI hooks, failover/failback and Chrome Native Messaging', {timeout:18000},async t=>{
  const home=fs.mkdtempSync(join(__dirname,'.test-'));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const exe=join(home,'test-ai-memory.cjs'),root=join(home,'my project'),codex=join(home,'.codex');
  fs.mkdirSync(codex);fs.mkdirSync(root);
  const state=x=>fs.writeFileSync(join(root,'state'),x);
  fs.writeFileSync(exe,`#!/usr/bin/env node
const fs=require('node:fs');
if(process.argv[2]==='write-page'){fs.writeFileSync('saved',fs.readFileSync(0));process.exit(0)}
if(process.argv[2]==='read-page'){
 if(fs.existsSync('saved'))console.log(JSON.stringify({path:process.argv[4],body:fs.readFileSync('saved','utf8')}));
 else {console.error('404 Not Found');process.exitCode=1}
 return;
}
const text=fs.readFileSync('state','utf8');
if(text!=='online'){console.error(text);process.exit(1)}
console.log('[]')`,{mode:0o700});
  fs.writeFileSync(join(codex,'hooks.json'),JSON.stringify({hooks:{SessionStart:[{hooks:[{command:'ai-memory hook'}]}]}}));
  const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CODEX_HOME:codex,HINDSIGHT_API_TOKEN:'test-fixture-only',MEMORY_AI_EXE:exe};
  const docs={},requests=[];
  const server=http.createServer(async(req,res)=>{
    const reply=(value,code=200)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(value))};
    if(req.headers.authorization!=='Bearer test-fixture-only')return reply({},401);
    const base='/v1/default/banks',prefix=base+'/testbank';
    requests.push(req.url);
    if(req.url.startsWith(base+'?'))return reply({banks:[{bank_id:'testbank'}]});
    if(req.url===prefix+'/memories'&&req.method==='POST'){
      let raw='';for await (const chunk of req)raw+=chunk;
      const data=JSON.parse(raw),item=data.items[0];docs[item.document_id]=item.content;
      return reply({success:true,bank_id:'testbank',async:true,operation_id:data.operation_id},202);
    }
    if(req.url.startsWith(prefix+'/documents/')){
      const id=req.url.split('/').at(-1);return reply({id,bank_id:'testbank',original_text:docs[id]});
    }
    if(req.url.startsWith(prefix+'/operations/'))return reply({status:'completed'});
    return reply({},404);
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close()});
  const run=(args,input,native=false)=>new Promise((resolve,reject)=>{
    const file=args[0]==='hook'?join(home,'.memory-failover','memory.cjs'):join(__dirname,'memory.cjs');
    const child=spawn(process.execPath,[file,...args],{env,cwd:root,timeout:4500});
    const out=[];let stderr='';
    child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>stderr+=b);
    child.on('error',reject);child.on('close',code=>{
      if(code!==0)return reject(new Error('unexpected exit '+code+': '+stderr));
      const result=Buffer.concat(out);
      try{
        if(native)assert.equal(result.readUInt32LE(0),result.length-4);
        resolve(input?JSON.parse((native?result.subarray(4):result).toString()):result.toString());
      }catch(e){reject(e)}
    });
    if(native)child.stdin.write(frame(input)); // Chrome leaves stdin open until reply.
    else child.stdin.end(input?JSON.stringify(input):undefined);
  });
  state('online');
  await run(['install',root,'testbank',String(server.address().port),'codex,web']);
  const e={session_id:'test',turn_id:'t1',cwd:root,prompt:'新任务'};
  const start=o=>run(['hook','codex','before'],{...e,...o});
  assert.deepEqual(await start(),{});assert.equal(requests.length,1);
  await run(['hook','codex','after'],{...e,last_assistant_message:'第一步做好了'});
  assert.equal(Object.values(docs).length,1);
  state('Connection refused (os error 10061)');
  const out=await start({session_id:'other',turn_id:'t2',prompt:'继续'});
  assert.match(out.hookSpecificOutput.additionalContext,/第一步做好了/);
  const host=o=>run(['native'],{...o,project:'testbank'},true);
  assert.equal((await host({action:'read'})).source,'Hindsight');
  state('online');
  const n=requests.length;
  assert.deepEqual(await start({turn_id:'t3'}),{});
  assert.equal((await host({action:'read'})).source,'ai-memory');
  assert.equal(requests.length,n);
  const r=await host({action:'save',site:'gemini',prompt:'转入网页',reply:'线上答复'});
  assert.equal(r.primary,true);assert.equal(r.backup,'accepted');
  assert.match(fs.readFileSync(join(root,'saved'),'utf8'),/线上答复/);
  assert.equal(Object.keys(docs).length,2);
  const check=await run(['verify']);
  assert.match(check,/最近一条已可读/);
  assert.doesNotMatch(check,/线上答复|第一步做好了/);
});
