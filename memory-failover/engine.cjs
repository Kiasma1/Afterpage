'use strict';
// One process per Windows user. Only managed runtimes are ever started/stopped.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {randomBytes,createHash}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const bridge=require('./dual.cjs'), hooks=require('./client-hooks.cjs'), aim=require('./aim-runtime.cjs');
const hs=require('./hs-runtime.cjs'), {save}=require('./memory.cjs');
const base=path.join(process.env.LOCALAPPDATA,'Afterpage','engine');
const file=name=>path.join(base,name);
const pipe='\\\\.\\pipe\\Afterpage-'+createHash('sha256').update(base.toLowerCase()).digest('hex').slice(0,32);
const read=name=>JSON.parse(fs.readFileSync(file(name),'utf8'));
const has=name=>fs.existsSync(file(name));
const legacy=()=>['memory.cjs','projects.json','local.json'].some(n=>fs.existsSync(path.join(os.homedir(),'.memory-failover',n)));
const disabled=()=>has('disabled')||legacy();
function ownsPath(){
  return path.isAbsolute(base)&&fs.statSync(base).isDirectory()&&!path.relative(base,fs.realpathSync.native(base));
}
function listen(address){
  return new Promise((resolve,reject)=>{
    const s=net.createServer(socket=>socket.destroy());
    s.once('error',reject);
    s.listen(address,()=>resolve(s));
  });
}
async function port(){
  const s=await listen({host:'127.0.0.1',port:0});
  const n=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return n;
}
async function lock(){
  try{return await listen({path:pipe,readableAll:false,writableAll:false})}
  catch(e){if(e.code==='EADDRINUSE')return;throw e}
}
async function config(){
  if(!has('api.key'))fs.writeFileSync(file('api.key'),randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  if(!has('ports.json')){
    const a=await port();let b=await port();while(a===b)b=await port();
    save(file('ports.json'),{aim:a,hs:b});
  }
  const cfg=read('ports.json');
  if(![cfg.aim,cfg.hs].every(n=>Number.isInteger(n)&&n>1024&&n<=65535)||cfg.aim===cfg.hs)throw Error('ports');
  return cfg;
}
async function stop(proc){
  if(!proc)return;
  if(proc.stop){await proc.stop();return}
  if(proc.exitCode===null&&!proc.signalCode){
    const done=new Promise(r=>proc.once('exit',r));
    proc.kill();
    await Promise.race([done,wait(3000,undefined,{ref:false})]);
  }
}
async function worker(side,api,db,adapters,cfg,state,stopping){
  const status=state[side];
  const progress=t=>{status.message=String(t).slice(0,125)};
  let prepared=false;
  while(!stopping()){
    let proc;
    try{
      status.online=false;progress('准备本机运行环境');
      if(!prepared){await api.prepare(base,progress);prepared=true}
      if(stopping())break;
      progress('正在启动服务');
      proc=await api.start(base,cfg[side]);
      const child=proc.child||proc;

      const alive=()=>child.exitCode===null&&!child.signalCode;
      let checked=0,attempt=0,next=0;
      while(!stopping()&&alive()){
        if(Date.now()-checked>6500){
          try{
            if(side==='aim')await aim.recent(base,cfg.aim,'mf-'+'0'.repeat(32),1);
            else await bridge.hindsight(base,cfg.hs,'?limit=1');
            attempt=0;status.online=true;checked=Date.now();progress('运行中');
          }catch(e){
            status.online=false;
            if(++attempt>240||[401,403].includes(e.status))throw e;
            await wait(1250);continue;
          }
        }
        if(Date.now()>=next){
          const {count,errors}=await bridge.flush(db,adapters,side);
          if(errors)progress('部分记录待核验，将自动重试');
          else if(count)progress('运行中');
          next=Date.now()+(errors&&!count?8500:1000);
        }
        await wait(450);
      }
    }catch{}
    finally{
      status.online=false;
      await stop(proc).catch(()=>{});
    }
    if(!stopping()){
      progress((prepared?'启动或连接失败':'准备失败，请检查网络与空间')+'，稍后重试');
      for(let i=0;i<(prepared?10:60)&&!stopping()&&!has('retry');i++)await wait(1000);
    }
  }
}
// A virus scanner or a concurrent read may briefly deny replacement on
// Windows. Never bring the database processes down for a stale UI heartbeat.
function publishStatus(value){
  const tmp=file('status.'+randomBytes(12).toString('hex')+'.tmp');
  try{
    fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600});
    fs.renameSync(tmp,file('status.json'));
  }catch{try{fs.unlinkSync(tmp)}catch{}}
}
async function serve(enable){
  if(legacy())return;
  fs.mkdirSync(base,{recursive:true,mode:0o700});
  if(!ownsPath())throw Error('base');
  if(enable)fs.rmSync(file('disabled'),{force:true});
  if(disabled())return;
  const guard=await lock();
  if(!guard){if(enable)save(file('rescan'),'1');return}
  const cfg=await config(),db=bridge.outbox(base);
  const adapters=bridge.stores(base,cfg,aim);
  const state={managerPid:process.pid,aim:{online:false},hs:{online:false},clients:hooks.install(base)};
  const update=()=>publishStatus({...state,at:Date.now(),paused:has('paused'),...bridge.summary(db)});
  let closing=false, retryAt=0, nextScan=Date.now()+60000;
  const stopping=()=>closing||disabled();
  db.prepare('DELETE FROM turns WHERE finished IS NULL AND started<?').run(Date.now()-7*86400000);
  update();
  const jobs=[worker('aim',aim,db,adapters,cfg,state,stopping),worker('hs',hs,db,adapters,cfg,state,stopping)];
  while(!stopping()){
    if(Date.now()>=nextScan){
      nextScan=Date.now()+60000;
      if(!has('paused')&&Object.values(state.clients).includes('absent'))state.clients=hooks.install(base);
    }
    if(has('rescan')){
      fs.rmSync(file('rescan'),{force:true});
      state.clients=hooks.install(base);
      save(file('retry'),'1');retryAt=Date.now();
    }
    if(has('retry')&&Date.now()-retryAt>2500)fs.rmSync(file('retry'),{force:true});
    update();await wait(1750);
  }
  closing=true;
  await Promise.race([Promise.allSettled(jobs),wait(18500,undefined,{ref:false})]);
  state.aim.online=state.hs.online=false;state.at=0;
  publishStatus(state);
  db.close();guard.close();
}
async function remove(){
  if(!fs.existsSync(base))return;
  if(!ownsPath())throw Error('base');
  save(file('disabled'),'1');
  for(let n=0;n<100;n++){
    const guard=await lock();
    if(guard){
      try{
        const result=hooks.remove(base);
        if(Object.values(result).some(x=>!['removed','absent'].includes(x)))throw Error('custom hooks');
        return;
      }finally{guard.close()}
    }
    await wait(250);
  }
  throw Error('busy');
}

async function capture(client,phase){
  if(!ownsPath()||disabled()||has('paused')||!['codex','agy','gemini'].includes(client))return {};
  const state=read('status.json');
  if(state.clients?.[client]!=='installed')return {};
  const cfg=read('ports.json');
  const chunks=[];let size=0;
  for await(const chunk of process.stdin){
    size+=chunk.length;if(size>4*1024*1024)return {};
    chunks.push(chunk);
  }
  const event=JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));
  const db=bridge.outbox(base);
  try{return await bridge.hook(base,db,bridge.stores(base,cfg,aim),client,phase,event)}
  finally{db.close()}
}
async function main([cmd,a,b]){
  if(cmd==='hook'){
    const result=await capture(a,b).catch(()=>({}));
    process.stdout.write(JSON.stringify(result));return;
  }
  if(cmd==='remove')return remove();
  if(cmd==='enable'||cmd==='serve'){
    await serve(cmd==='enable');
    process.exit(0);
  }
  if(!ownsPath()||disabled())throw Error('disabled');
  if(cmd==='rescan'){save(file('rescan'),'1');return}
  if(cmd==='pause'){save(file('paused'),'1');return}
  if(cmd==='resume'){fs.rmSync(file('paused'),{force:true});return}
  if(cmd==='read'&&/^\d{1,15}$/.test(a)){
    const db=bridge.outbox(base);
    try{
      const r=db.prepare('SELECT * FROM turns WHERE seq=? AND finished IS NOT NULL').get(Number(a));
      if(!r||r.bank!==bridge.bankFor(r.root)||bridge.projectRoot(r.root,base)!==r.root)throw Error('scope');
      const result=await bridge.loadTurn(r,bridge.stores(base,read('ports.json'),aim));
      if(!result)throw Error('not verified');
      process.stdout.write(JSON.stringify(result));return;
    }finally{db.close()}
  }
  throw Error('command');
}
main(process.argv.slice(2)).catch(()=>{process.exit(1)});
