'use strict';
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),rl=require('node:readline'),crypto=require('node:crypto');
const run=process.env.MD_QA_RUN; if(!/^mdqa[a-z0-9-]{4,18}$/.test(run))throw Error('invalid run');
const home='D:\\WorkSpace\\AppSandbox-Control',pin=fs.readFileSync(home+'\\machine-id.txt','utf8').trim();
const child=spawn(process.env.QAPY,['-I','-B','-X','utf8',home+'\\guard.py'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
let n=0,work,generation,frame,active=false,offline=false;
const requests=new Map(), delay=t=>new Promise(r=>setTimeout(r,t));
const safe=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
function ok(x,m){if(!x){let e=Error();e.note=m;throw e}}
function pick(o,s){return Object.fromEntries(s.split(' ').filter(k=>k in o).map(k=>[k,o[k]]))}
rl.createInterface({input:child.stdout}).on('line',line=>{let v=JSON.parse(line);if(v.id&&requests.has(v.id)){requests.get(v.id)(v);requests.delete(v.id)}});
function disconnect(){
 if(offline)return;
 offline=true;active=false;frame=undefined;
 for(const complete of requests.values())complete({error:'disconnected'});
 requests.clear();
}
child.on('error',disconnect);
child.stdin.on('error',disconnect);
child.on('close',code=>{disconnect();if(code)safe({exit:code});process.exitCode=code??1;});
function rpc(method,params,notice=false){return new Promise((resolve,reject)=>{
 ok(!offline,'AI-Desk disconnected');
 const id=notice?undefined:++n;
 if(!notice)requests.set(id,v=>{
  if(!v.error)return resolve(v.result);
  const e=Error('rpc');e.note=offline?'AI-Desk disconnected':'AI-Desk RPC failed';reject(e);
 });
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 if(notice)resolve();
})}
async function call(name,a={},raw=false){
 const o=await rpc('tools/call',{name,arguments:a});
 ok(!o.isError,name+' rejected: '+String(o.content?.[0]?.text||'').slice(0,120).replace(/[A-Za-z0-9_-]{32,}/g,'*'));
 return raw?o:o.structuredContent;
}
const vmKeys='name state running building progress networkMode displayOpen installComplete agentOnline sshState sshPort fileTransferSupported';
const inputKeys='state agent_has_control agent_finished agent_cancelled agent_waiting_for_control revoked user_has_control viewer_open viewer_focused';
async function vmStatus(ready=true){
 const v=await call('vm_status');
 ok(v.name==='AI-Desk' && v.id===pin && v.networkMode===0 && !v.displayOpen && !v.sshState && !v.sshPort,'guest policy');
 ok(JSON.parse(fs.readFileSync('E:\\SandText\\AI-Desk\\display_settings.json','utf8')).shareClipboard===0,'clipboard');
 if(ready)ok(v.state==='online' && v.running && v.agentOnline && v.installComplete,'not ready');
 return v;
}
async function assigned(){
 const v=await vmStatus(),s=await call('input_status');
 ok(active&&s.work_id===work&&s.generation===generation&&s.state==='agent'&&s.agent_has_control&&!s.user_has_control&&!s.agent_cancelled&&!s.revoked&&!s.viewer_focused,'control changed');
 return v;
}
async function init(){
 let res=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Codex',version:'1'}});
 ok(res.serverInfo.name==='ai-desk','wrong endpoint');
 await rpc('notifications/initialized',{},true);
 const t=(await rpc('tools/list',{})).tools;
 ok(t.length===12&&!t.some(i=>i.inputSchema.properties.vm_id),'scope');
 return [res.serverInfo.name,pick(await vmStatus(false),vmKeys),t.filter(i=>['input','screenshot','input_request_control'].includes(i.name)).map(i=>[i.name,Object.keys(i.inputSchema.properties)])];
}
async function claim(){
 const v=await vmStatus(),d=await call('display_status'),s=await call('input_status');
 ok(d.ready===true||d.displayReady===true||d.state==='ready','display');
 ok(!active&&s.state==='available'&&s.agent_finished&&!s.agent_waiting_for_control&&!s.viewer_focused&&!s.revoked&&!s.agent_cancelled,'busy');
 const out=await call('input_request_control',{identity:'Codex',vendor:'OpenAI',model:'GPT-6',purpose:'Memory Desk release UI QA on offline AI-Desk, synthetic data only'});
 work=out.work_id;generation=out.generation;active=true;
 await assigned();return pick(out,inputKeys);
}
async function snap(label){
 await assigned();
 const r=await call('screenshot',{timeoutMs:10000},true),im=r.content.find(b=>b.type==='image');
 ok(im?.mimeType==='image/png','missing guest PNG');
 await assigned();
 const b=Buffer.from(im.data,'base64');ok(b.length>256&&b.length<22000000&&b.toString('ascii',1,4)==='PNG','frame');
 frame={width:b.readUInt32BE(16),height:b.readUInt32BE(20),base64:im.data};
 if(label){ok(/^[a-z0-9-]{1,30}$/.test(label),'label');fs.writeFileSync(path.join(process.cwd(),label+'.png'),b,{flag:'wx'});}
 return {width:frame.width,height:frame.height,bytes:b.length};
}
async function move(name,into=true,version='r1',alias=name){
 ok(/^[a-zA-Z0-9._-]+$/.test(name)&&/^[a-zA-Z0-9._-]+$/.test(alias)&&/^[a-z0-9-]+$/.test(version),'name');
 ok((await assigned()).fileTransferSupported,'transfers');
 const file=into?alias:run+'\\'+alias;
 const r=await call('file_transfer_start',{direction:into?'toGuest':'fromGuest',file,guestPath:'C:\\Users\\Public\\Documents\\'+name});
 ok(r.transferId,'no transfer id');
 for(let i=0;i<2200;i++){
  const s=await call('file_transfer_status',{transfer_id:r.transferId});
  if(s.state==='completed'||s.state==='failed'||s.state==='cancelled')return pick(s,'state bytesTransferred totalBytes bytesDone size errorCode transferredBytes');
  await delay(90);
 }
 return 'timeout';
}
async function send(actions){
 await assigned();
 const r=await call('input',{actions});ok(r.handledActions===actions.length,'input readback needed');
 return r.handledActions;
}
function chord(...codes){
 const key=(n,down)=>({type:'key',scan:Math.abs(n),extended:n<0,down});
 return [...codes.map(n=>key(n,true)),...codes.slice().reverse().map(n=>key(n,false))];
}
async function exec(a){
 switch(a[0]){
 case 'state':return pick(await vmStatus(false),vmKeys);
 case 'ready':return [pick(await vmStatus(),vmKeys),pick(await call('display_status'),'ready displayReady state width height connected available screenWidth screenHeight'),pick(await call('input_status'),inputKeys)];
 case 'start':ok((await vmStatus(false)).state==='stopped','already started');return pick(await call('vm_start'),vmKeys);
 case 'claim':return claim();
 case 'shutdown':ok(!active,'release first');return pick(await call('vm_shutdown',{saved:true,signed_out:true,delivered:true}),vmKeys);
 case 'frame':return snap(a[1]);
 case 'in':case 'out':return move(a[1],a[0]==='in',a[2],a[3]);
 case 'finish':ok(active,'not held');const s=await call('input_finish');active=false;return pick(s,inputKeys);
 case 'end':ok(!active,'release first');child.stdin.end();process.exit(0);break;
 default:ok(false,'unknown');
 }
}
module.exports={init,exec,assigned,call,vmStatus,snap,move,send,chord,safe,delay,ok,pick,getFrame:()=>frame};
