'use strict';
// Scoped live outage checks. Only test traffic is redirected. No database
// writes, no production service interruption and no output of stored text.
const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const base=path.join(os.homedir(),'.memory-failover'),m=require(path.join(base,'memory.cjs'));
const p=JSON.parse(fs.readFileSync(path.join(base,'web-probe.json'),'utf8'));
async function run(){
  if(p.bank!=='mf-web-check-example'||p.root!==path.join(base,p.bank)||p.port!==19077||
    p.server!=='http://127.0.0.1:49374'||p.exe!==path.join(process.env.LOCALAPPDATA,'Programs','ai-memory','ai-memory.exe'))
    throw Error('fixture');
  const id=m.refs(p)[0],doc=await m.hs(p,'/documents/'+id,null,8000);
  if(doc.id!==id || doc.bank_id!==p.bank || !doc.original_text)throw Error('fixture');
  let code=200,calls=0,probes=0;
  const real=global.fetch;
  global.fetch=(...args)=>{calls++;return real(...args)};
  const server=http.createServer((req,res)=>{
    probes++;req.resume();
    if(!code)return;
    res.writeHead(code,{'content-type':'application/json'});
    res.end(code===200?'[]':'{"error":"synthetic"}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const bad={...p,server:'http://127.0.0.1:'+server.address().port,timeout:1700};
  async function expect(proj,want) {
    probes=0;calls=0;
    const r=await m.route(proj,'');
    const ok=r.source===want&&(want==='Hindsight'?r.text.includes(doc.original_text.trim().slice(-24)):calls===0);
    console.log(JSON.stringify({code,probes,calls,source:r.source,ok}));
    if(!ok)process.exitCode=1;
  }
  try{
    for(code of [200,401,403,404,429,503,0]){
      await expect(bad,code===200?'ai-memory':code===503||code===0?'Hindsight':'none');
    }
  }finally{
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }
  code='refused';await expect(bad,'Hindsight');
  code='failback';await expect(p,'ai-memory');
  const result=await m.hs(p,'/memories/recall',{query:'MF-1229-7202',max_tokens:700,budget:'low'},45000);
  const hit=result.results.some(v=>v.text.includes('7202'));
  console.log('semantic retrieval',hit);
  if(!hit)process.exitCode=1;
}
run().catch(e=>{console.error('test failed',e.name,e.status);process.exitCode=1});
