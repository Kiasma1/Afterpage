'use strict';
// A journal is written before the first configuration replacement. A restart
// accepts only the original bytes or this transaction's exact result.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto'),m=require('./memory.cjs');
const home=os.homedir(), base=path.join(home,'.memory-failover');
const join=path.join,bytes=f=>fs.readFileSync(f),sha=b=>createHash('sha256').update(b).digest('hex');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const check=(ok,what)=>{if(!ok)throw Error(what)};
function current(file){
  if(!fs.existsSync(file))return null;
  check(fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink(),'拒绝链接或目录');
  return sha(bytes(file));
}
function replace(file,data) {
  const tmp=file+'.'+process.pid+'.new';
  fs.writeFileSync(tmp,data,{flag:'wx',mode:0o600,flush:true});
  fs.renameSync(tmp,file);
}
function transaction(dir,plans,rollback=false,step=()=>{}){
  const journal=join(dir,'journal.json');
  if(!fs.existsSync(journal)){
    check(!rollback,'未发现已部署的事务');
    const backup=json(join(dir,'files.json'));
    const rows=plans.map(({f,next},i)=>{
      const old=backup.find(r=>r.path===f);
      check(old?.saved&&old.sha===current(f)&&old.sha===current(join(dir,old.saved)),'原配置已变化，保留原件');
      const staged='stage-'+i+'.json';
      m.save(join(dir,staged),next);
      return {f,original:old.saved,staged,before:old.sha,after:current(join(dir,staged))};
    });
    m.save(journal,rows);
  }
  const rows=json(journal);
  for(const row of rows){
    check(Object.values(m.clients).some(([f])=>f===row.f),'事务路径不属于已知客户端');
    check([row.before,row.after].includes(current(row.f)),'发现后续编辑，暂停以保留修改');
    check(current(join(dir,row.original))===row.before&&current(join(dir,row.staged))===row.after,'备份校验失败');
  }
  const changed=[];
  try {
    for(const row of rows){
      const target=rollback?row.before:row.after,old=rollback?row.after:row.before;
      if(current(row.f)===target)continue;
      check(current(row.f)===old,'配置并发修改');
      replace(row.f,bytes(join(dir,rollback?row.original:row.staged)));
      changed.push(row);step(changed.length);
      check(current(row.f)===target,'替换校验失败');
    }
  }catch(e){
    for(const r of changed.reverse())if(current(r.f)===(rollback?r.before:r.after))
      replace(r.f,bytes(join(dir,rollback?r.staged:r.original)));
    throw e;
  }
  return rows.length;
}
async function deploy(stamp,root) {
  check(/^\d{8}-\d{6}$/.test(stamp),'缺少备份时间');
  const backup=join(base,'backups',stamp);
  const exe=join(process.env.LOCALAPPDATA,'Programs','ai-memory','ai-memory.exe');
  const defaults={port:19077,server:'http://127.0.0.1:49374',exe,nativePolicy:true,background:true};
  const clients=['codex','agy','gemini','web'];
  root=fs.realpathSync.native(root);
  const bank='mf-'+sha(root.toLowerCase()).slice(0,32),p={...defaults,root,bank,clients};
  const work=['D:\\Documents\\ChatGPT','D:\\WorkSpace','D:\\Desktop',join(home,'.gemini','antigravity','scratch')].filter(x=>fs.existsSync(x));
  const exclude=[...work,join(home,'Documents'),join(home,'Desktop')];
  const block=[process.env.WINDIR,process.env.TEMP,join(home,'AppData'),join(home,'.codex'),join(home,'.ssh'),join(home,'.config'),join(home,'.aws')].filter(Boolean);
  const local={stamp,defaults,work,block,exclude,clients};
  check((await m.primary(p)).state==='healthy','主库预检失败');
  check(await require('./windows.cjs').capture(p,'codex','before',{cwd:root,session_id:'mf-install'}),'策略检查失败');
  const banks=await m.request(defaults.port,'?limit=1000',null,6000);
  if(!banks.banks.some(b=>b.bank_id===bank)){
    await m.request(defaults.port,'/'+bank,{},8000,'PUT');
    check((await m.request(defaults.port,'?limit=1000')).banks.some(b=>b.bank_id===bank),'新 Bank 验证失败');
  }
  const plans=m.editFiles(clients.filter(x=>x!=='web'),true);
  const conf=join(base,'projects.json'),settings=join(base,'local.json');
  for(const [file,data] of [[conf,[p]],[settings,local]]){
    check(!fs.existsSync(file)||JSON.stringify(json(file))===JSON.stringify(data),'已有项目映射，请先核查');
  }
  for(const name of ['windows.cjs','handoff.cjs','memory.cjs','daemon.py','manage.py','deploy.cjs']){
    const source=join(__dirname,name),dest=join(base,name);
    if(current(dest)!==current(source))replace(dest,bytes(source));
    check(current(dest)===current(source),'部署文件校验失败');
  }
  m.save(conf,[p]);m.save(settings,local);
  console.log('核验与安装的客户端配置数',transaction(backup,plans));
}
if(require.main===module){
  const [action,stamp,root]=process.argv.slice(2);
  if(action==='rollback'&&/^\d{8}-\d{6}$/.test(stamp)){
    console.log('恢复客户端配置数',transaction(join(base,'backups',stamp),[],true));
  }else if(action==='deploy')deploy(stamp,root).catch(e=>{console.error(e.message);process.exitCode=1});
  else process.exitCode=2;
}
module.exports={transaction};
