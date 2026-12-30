'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shape={
 grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 book:'M4 5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1-2-2z M4 19a2 2 0 0 1 2-2h14 M8 7h8 M8 11h5',
 time:'M6 5v14 M11 5h9 M11 12h6 M11 19h9 M4 5a2 2 0 1 0 4 0a2 2 0 1 0-4 0 M4 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0 M4 19a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
 log:'M12 3L2 20H22Z M12 9v4 M12 16.5v.2',
 vault:'M3 12a9 9 0 1 1 2 6 M3 5v7h6 M12 7v5l4 2',
 refresh:'M20 8a9 9 0 0 0-16 0 M20 3v5h-5 M4 16a9 9 0 0 0 16 0 M4 21v-5h5',
 folder:'M3 5h7l2 2h9v12H3z M3 10h18',
 chevron:'M7 10l5 5 5-5', next:'M9 6l6 6-6 6', x:'M6 6l12 12 M6 18L18 6',
 search:'M16 16l5 5 M3 10.5a7.5 7.5 0 1 0 15 0a7.5 7.5 0 1 0-15 0',
 check:'M4 12l5 5L20 6', done:'M21 12a9 9 0 1 1-9-9q3 0 5 1.6 M8 11l4 4 9-10',
 queue:'M4 5h16 M4 12h9 M4 19h6 M21 17a4 4 0 1 1-8 0a4 4 0 1 1 8 0 M17 15v2l1 1',
 plus:'M5 12h14 M12 5v14',db:'M3 6a9 3 0 1 0 18 0a9 3 0 1 0-18 0 M3 6v12a9 3 0 1 0 18 0V6 M3 12a9 3 0 1 0 18 0',
 shield:'M12 2L3 6v5q0 7 9 11q9-4 9-11V6z M8 12l3 3 5-6'
};
function icon(type,size=18){return '<svg aria-hidden="true" width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+shape[type]+'"/></svg>'}
shape.service='M3 5h18v6H3z M3 14h18v6H3z M6 8h.5 M6 17h.5 M10 8h7 M10 17h7';
const views={home:['grid','双写概览'],browse:['book','记忆浏览'],timeline:['time','会话时间线'],issues:['log','故障记录'],vault:['vault','备份与恢复'],service:['service','服务与托盘']};
const globalView=id=>id==='vault'||id==='service';
const names={codex:'Codex',agy:'Antigravity',gemini:'Gemini CLI',web:'网页端','web-chatgpt':'ChatGPT 网页','web-gemini':'Gemini 网页',read:'读取切换',queue:'待写队列',primary:'ai-memory',worker:'后台任务',hindsight:'Hindsight'};
const codes={accepted:'已接收问答',completed:'备用库回读确认',healthy:'主库读取正常',down:'主库暂时不可用',denied:'访问被拒绝',configuration:'检查配置或项目范围',missing:'未找到项目',invalid:'响应格式异常',hindsight:'已切换到 Hindsight','both-unavailable':'两库均不可用',queued:'写入稍后重试','policy-hold':'采集策略暂缓','queue-full':'队列已满',conflict:'文档内容冲突','primary-written':'网页记忆已写入主库','launch-failed':'后台任务启动失败','end-confirmed':'已确认会话结束','end-unconfirmed':'暂未确认会话结束','sweep-unavailable':'暂时无法补查','resume-verified':'接续内容已核对','resume-native':'使用原生交接','resume-web':'使用网页交接','resume-ambiguous':'并行任务需确认','resume-unavailable':'接续检查未完成','no-final-reply':'未收到最终回复','transcript-unreadable':'无法读取会话记录'};
const roles={user:'用户任务',assistant:'助手回复',pair:'问答摘录',note:'网页交接'};
const reqs=new Map();
let serial=0,view='home',epoch=0,project,projects=[],stats,viewId=0,overviewId=0,toastTimer;
let src='primary',q='',items=[],more=false,offset=0,active=-1,sessionPage=[],sessionOffset=0,detailId=0,loading=false;
let chosenSource='',sourceCheck=null;
let logs='faults',logFilter='',snaps=[],vaultBusy=false,vaultResult='',vaultPath='',registryId=0;
function rpc(action,extra={}){
 const seq=++serial;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{reqs.delete(seq);reject(Error('读取超时，请稍后重试'))},['restore','create','verify'].includes(action)?3600000:90000);
  reqs.set(seq,{resolve,reject,timer});
  const root=extra.bank ? project?.root : undefined;
  window.ipc.postMessage(JSON.stringify({seq,action,root,...extra}));
 });
}
window.deliver=m=>{
 const entry=reqs.get(m.seq);if(!entry)return;
 clearTimeout(entry.timer);reqs.delete(m.seq);
 m.ok?entry.resolve(m.data):entry.reject(Error(m.error));
};
function toast(msg){clearTimeout(toastTimer);$('toast').textContent=msg;$('toast').hidden=false;toastTimer=setTimeout(()=>$('toast').hidden=true,4500)}
window.keepOpen=()=>toast('后台任务仍在运行，请等待完成后再关闭窗口');
const pad=n=>String(n).padStart(2,'0');
function date(t,full=false){
 if(!t)return '暂无记录';
 const x=new Date(t);return (full?x.getFullYear()+'/':'')+pad(x.getMonth()+1)+'/'+pad(x.getDate())+' '+pad(x.getHours())+':'+pad(x.getMinutes())+(full?':'+pad(x.getSeconds()):'');
}
const badge=(label,c='')=>'<span class="pill '+c+'">'+esc(label)+'</span>';
const signal=(label,c)=>'<span class="line '+c+'"><i class="dot"></i>'+esc(label)+'</span>';
const btn=(id,label,path,cls='btn')=>'<button class="'+cls+'" data-act="'+id+'">'+(path?icon(path,16):'')+esc(label)+'</button>';
const spin=(msg='读取中…')=>'<div class="loading">'+esc(msg)+'</div>';
const empty=(title,detail='',retry='')=>'<div class="empty">'+icon('db',28)+'<strong>'+esc(title)+'</strong><span>'+esc(detail)+'</span>'+(retry?btn(retry,'重新读取','refresh'):'')+'</div>';
const baseName=p=>p?.root.split(/[\\/]/).filter(Boolean).pop()||'选择项目';
function panelError(error){$('page').innerHTML=empty('暂时无法显示',error.message,'refresh')}
function showProjects(){
 const box=$('modal');
 box.innerHTML='<div class="line between headrow"><h2>选择项目</h2>'+btn('close','关闭','x','text')+'</div><label class="search">'+icon('search')+'<input aria-label="筛选项目" id="filter" placeholder="按名称或目录筛选" autocomplete="off"></label><div class="scroll" id="options"></div>';
 function filter(){
  const term=$('filter').value.toLowerCase();
  $('options').innerHTML=projects.map((p,i)=>p.root.toLowerCase().includes(term)?'<button class="option '+(p.bank===project?.bank?'on':'')+'" data-project="'+i+'"><div class="line between"><b class="trunc">'+esc(baseName(p))+'</b>'+(p.bank===project?.bank?icon('check'):'')+'</div><small>'+esc(p.root)+'</small></button>':'').join('')||empty('没有匹配的项目');
 }
 filter();$('filter').oninput=filter;box.showModal();$('filter').focus();
}
async function updateProjects(){
 const token=epoch,request=++registryId;
 const data=await rpc('projects');
 if(token!==epoch||request!==registryId)return;
 projects=data;
 if(!project)return projects[0];
 return projects.find(x=>x.bank===project.bank&&x.root===project.root);
}
function noProject(reason){
 project=undefined;epoch++;viewId++;detailId++;overviewId++;
 stats=null;items=[];sessionPage=[];active=-1;q='';view='home';loading=false;
 $('title').textContent='选择项目';$('subtitle').textContent='仅显示本机已登记的项目';
 $('subtitle').title='';$('health').textContent='尚未选择项目';
 $('project').textContent='重新选择项目';$('project').title='';
 $('nav').innerHTML='<button data-nav="vault">'+icon('vault')+'备份与恢复</button><button data-nav="service">'+icon('service')+'服务与托盘</button>'+localEntry();
 $('actions').innerHTML=btn('refresh','刷新项目列表','refresh');
 $('page').innerHTML=empty('请重新选择项目',reason)+btn('choose','选择项目','folder','text');
}
async function refreshProjects(pick=false,first=false){
 const token=epoch,v=viewId,request=registryId+1;
 const current=()=>token===epoch&&v===viewId&&request===registryId;
 try{
  const p=await updateProjects();
  if(!current())return;
  if(!projects.length)return noProject('未发现符合本机策略的已登记项目');
  if(!p)noProject('原项目登记已变化，已清空旧的查看内容。');
  if(pick||(!project&&!first))return showProjects();
  if(first)return selectProject(p);
  go(view,true);
 }catch(e){if(current())noProject(e.message)}
}
function showHealth(){
 const a=stats?.primary,b=stats?.hindsight;
 const row=(name,status,color)=>'<div>'+esc(name)+signal(status,color)+'</div>';
 $('health').innerHTML=row('ai-memory',a==='healthy'?'在线':a==='down'?'离线':a?'待核对':'检测中',a==='healthy'?'good':a?'warn':'muted')+
 row('Hindsight',b===true?'在线':b===false?'未连通':a?'未知':'检测中',b?'good':b===false?'warn':'muted')+
 '<small>'+(stats?.at?'更新于 '+date(stats.at):'本机服务')+'</small>';
}
async function syncStats(current=()=>true){
 const v=++overviewId,token=epoch;
 try{
  const data=await rpc('overview',{bank:project.bank});
  if(v!==overviewId||epoch!==token||!current())return;
  stats=data;showHealth();
  if(view==='home')showHome();
  if(view==='issues')showLogs();
 }catch(e){
  if(v!==overviewId||epoch!==token||!current())return;
  stats={primary:'unknown'};showHealth();
  if(view==='home'||view==='issues')panelError(e);
 }
}
function selectProject(p){
 if(!p)return noProject('项目已变化，请重新选择。');
 items=[];sessionPage=[];active=-1;
 project=p;epoch++;stats=null;src='primary';chosenSource='';q='';logFilter='';
 $('project').innerHTML=icon('folder')+'<span class="trunc">'+esc(baseName(p))+'</span>'+icon('chevron',15);
 $('project').title=p.root;
 showHealth();go(view==='vault'?'home':view,true);
}
function go(to,refresh=false){
 if(!globalView(to)&&!project)return;
 if(to==='service'&&view===to&&!refresh&&service)return loadService(true);
 view=to;viewId++;detailId++;loading=false;
 $('nav').innerHTML=Object.entries(views).filter(([k])=>project||globalView(k)).map(([k,v])=>(k==='issues'?'<div class="rule"></div>':'')+'<button data-nav="'+k+'" '+(k===to?'class="active" aria-current="page"':'')+'>'+icon(v[0],19)+v[1]+'</button>').join('')+localEntry();
 $('title').textContent=views[to][1];
 $('subtitle').textContent=to==='vault'?'本机全部项目 · 每个数据库独立备份':to==='service'?'本机 ai-memory · 操作影响所有项目':project.root;
 $('subtitle').title=$('subtitle').textContent;
 $('actions').innerHTML=btn('refresh','刷新','refresh')+(to==='vault'?btn('create','新建备份','plus','btn primary'):to==='home'?btn('find','搜索记忆','search','btn primary'):'');
 $('page').innerHTML=spin('正在读取本机数据…');
 $('page').scrollTop=0;
 if(to==='vault')return loadVault();
 if(to==='service')return loadService();
 if(to==='browse'||to==='timeline'){
  const check=refresh||!stats?syncStats():null;
  sourceCheck=to==='browse'&&!chosenSource?check:null;
  return browser();
 }
 if(stats?.events&&!refresh){if(to==='home')showHome();else showLogs()}
 else syncStats();
}
function eventsTable(data){
 if(!data.length)return empty(logs==='faults'&&view==='issues'?'当前筛选下没有故障记录':'暂无事件','仅显示本项目保留日志中的事件');
 return '<table class="table"><thead><tr><th>本机时间</th><th>来源</th><th>事件</th><th>状态</th></tr></thead><tbody>'+data.map(e=>{
 const tag=e.kind==='hindsight'?['切换','blue']:e.fault?['需留意','warn']:['正常','good'];
 return '<tr><td>'+date(e.at,true)+'</td><td>'+esc(names[e.client]||e.client)+'</td><td title="'+esc(e.kind)+'">'+esc(codes[e.kind]||e.kind)+'</td><td>'+badge(...tag)+'</td></tr>';
 }).join('')+'</tbody></table>';
}
function chart(days){
 const peak=Math.max(2,...days.flatMap(x=>[x.accepted,x.completed]));
 const top=Math.ceil(peak/2)*2;
 return '<div class="chart">'+[0,1,2].map(i=>'<div class="axis" style="top:calc('+i*50+'% - '+i*12.5+'px)"><span>'+(top-i*top/2)+'</span></div>').join('')+
 days.map(d=>'<div class="chartcol" title="'+esc(d.day)+' · 已接收 '+d.accepted+' · 已确认 '+d.completed+'"><div class="bar" style="height:'+d.accepted/top*100+'%"></div><div class="bar finish" style="height:'+d.completed/top*100+'%"></div><small>'+esc(d.day.slice(5).replace('-','/'))+'</small></div>').join('')+'</div>';
}
function showHome(){
 const s=stats;
 const card=(label,count,unit,detail,path,color)=>'<div class="card"><div class="line between"><h3>'+label+'</h3><span class="tile '+color+'">'+icon(path,19)+'</span></div><div class="metric">'+count+'<small>'+unit+'</small></div><div class="muted">'+detail+'</div></div>';
 const line=(label,html)=>'<div class="statusline"><span>'+label+'</span>'+html+'</div>';
 const live=s.primary==='healthy',switched=s.primary==='down'&&s.hindsight;
 const old=!s.watch||s.at-s.watch>240000;
 const note=live&&s.hindsight&&!s.conflicts&&!old?'':'<div class="notice warn">'+(!live?(switched?'主库不可用，桥接会尝试读取备用库。':'项目暂不可读取，请核对权限和服务。'):'')+(!s.hindsight?' Hindsight 暂未连通。':'')+(old?' 后台巡检已过期。':'')+(s.conflicts?' 检测到写入冲突，请查看故障记录。':'')+'</div>';
 $('page').innerHTML=note+'<div class="cards">'+
 card('备用库已确认',s.receipts,'份',s.lastCompleted?'最近确认 '+date(s.lastCompleted):'按本项目完成回执统计','done','')+
 card('桥接待处理',s.pending,'项',s.pending?'等待写入或校验':'当前项目队列已清空','queue','blue')+
 card('写入冲突',s.conflicts,'项',s.conflicts?'保留冲突记录，等待核对':'当前项目无写入冲突','shield','orange')+'</div>'+
 '<div class="overview"><div class="panel"><div class="line between"><h2>近 7 天写入</h2><div class="legend"><span><i class="received"></i>已接收</span><span><i class="finish"></i>已确认</span></div></div>'+chart(s.days)+'</div>'+
 '<div class="panel"><h2>服务状态</h2>'+
 line('ai-memory',live?signal('读取正常','good'):signal(s.primary==='down'?'不可用':'待核对','warn'))+
 line('Hindsight',s.hindsight?signal('已连接','good'):signal('未连通','warn'))+
 line('读取策略',badge(live?'主库优先':switched?'备用接续':'暂停读取',live?'good':'warn'))+
 line('全机主库排队','<strong>'+(s.spool??'未知')+'</strong>')+
 line('后台巡检','<span class="'+(old?'warn':'')+'">'+date(s.watch)+'</span>')+'</div></div>'+
 '<div class="panel"><div class="line between headrow"><h2>最近活动</h2>'+btn('all','查看全部','next','text')+'</div>'+eventsTable(s.events.slice(0,5))+'</div>'+
 '<div class="muted">统计来自本项目保留的桥接日志。已接收表示问答进入写入流程，已确认表示备用库已回读核对。</div>';
}
function showLogs(){
 const data=stats[logs],list=logFilter?data.filter(e=>e.client===logFilter):data;
 $('page').innerHTML='<div class="toolbar between"><div class="tabs">'+['faults','events'].map(k=>'<button class="tab '+(logs===k?'active':'')+'" data-log="'+k+'">'+(k==='faults'?'故障与切换':'全部活动')+' · '+stats[k].length+'</button>').join('')+'</div><select id="scope" aria-label="筛选事件来源"><option value="">全部来源</option>'+[...new Set(data.map(e=>e.client))].map(k=>'<option value="'+esc(k)+'" '+(k===logFilter?'selected':'')+'>'+esc(names[k]||k)+'</option>').join('')+'</select></div><div class="panel grow tablewrap"><div class="scroll">'+eventsTable(list)+'</div></div><div class="muted">各显示最近 500 条记录，包含当前和上一份轮转日志。历史异常不代表当前仍有故障。</div>';
 $('scope').onchange=e=>{logFilter=e.target.value;showLogs()};
}

function highlight(raw){
 const text=String(raw||'');
 if(!q)return esc(text);
 const re=new RegExp(q.replace(/[.*+?^$()|[\]\\]/g,'\\$&'),'giu');
 let i=0,out='';
 for(const match of text.matchAll(re)){
   out+=esc(text.slice(i,match.index))+'<mark>'+esc(match[0])+'</mark>';
   i=match.index+match[0].length;
 }
 return out+esc(text.slice(i));
}
function defaultSource(){
 return stats?.primary==='down'&&stats.hindsight===true&&Array.isArray(stats.clients)&&stats.clients.length?'hindsight':'primary';
}
function browser(choice){
 const tl=view==='timeline';
 if(choice){chosenSource=choice;sourceCheck=null;q=$('keyword').value.trim()}
 src=tl?'primary':chosenSource||defaultSource();
 $('page').innerHTML='<div class="toolbar">'+(tl?'':'<div class="tabs">'+['primary','hindsight'].map(k=>'<button class="tab '+(src===k?'active':'')+'" data-src="'+k+'">'+names[k]+'</button>').join('')+'</div>')+
 '<form class="toolbar" id="searchForm" style="flex:1"><label class="search">'+icon('search')+'<input id="keyword" autocomplete="off" maxlength="160" value="'+esc(q)+'" aria-label="搜索项目记忆" placeholder="'+(tl?'按对话内容查找会话':'在 '+names[src]+' 搜索项目记忆')+'">'+
 '<button type="button" title="清空搜索" aria-label="清空搜索" data-act="clear">'+icon('x',16)+'</button></label><button class="btn primary" type="submit">搜索</button></form></div>'+
 '<div class="grow panel split"><div class="list scroll" id="list"></div><div class="article scroll" id="article"></div></div><div class="muted" id="count"></div>';
 $('searchForm').onsubmit=e=>{e.preventDefault();q=$('keyword').value.trim();fetchItems(false)};
 return fetchItems(false);
}
async function fetchItems(append){
 if(append&&loading)return;
 const token=++viewId;
 loading=true;
 if(!append){
   detailId++;items=[];more=false;offset=0;active=-1;
   $('list').innerHTML=spin('读取'+(view==='browse'?'记忆':'会话')+'…');
   $('article').innerHTML='';$('count').textContent='';
 }else if($('list').lastElementChild){$('list').lastElementChild.disabled=true;$('list').lastElementChild.textContent='读取中…'}
 try{
  if(view==='browse'&&sourceCheck){
   // Wait for this project's routing decision without replacing a focused search field.
   await sourceCheck;
   if(token!==viewId)return;
   sourceCheck=null;src=defaultSource();
   document.querySelectorAll('[data-src]').forEach(b=>b.classList.toggle('active',b.dataset.src===src));
   $('keyword').placeholder='在 '+names[src]+' 搜索项目记忆';
  }
  const data=await rpc('records',{bank:project.bank,source:src,query:q,offset});
  if(token!==viewId)return;
  const unique=x=>view==='timeline'?x.session:x.id;
  const seen=new Set(items.map(unique));
  for(const row of data.items)if(!seen.has(unique(row))){seen.add(unique(row));items.push(row)}
  more=data.more;offset=data.offset;
  if(!items.length){
   $('list').innerHTML=empty(q?'没有匹配的记忆':'本项目暂无记录',q?'试试更短的关键词':'已按项目和会话权限筛选');
   $('article').innerHTML=empty('没有选中的记录',src==='primary'?'可以尝试从 Hindsight 读取已确认的问答':'可切换到 ai-memory 查看主库');
  }else{
   if(active<0)active=0;
   showList();if(!append)selectItem(active);
  }
  $('count').textContent=(view==='timeline'?'已载入 '+items.length+' 个主库会话 · 按匹配到的最新活动排列，右侧按时间正序显示。':'已载入 '+items.length+' 条 · '+(src==='primary'?'已隐藏工具记录和无法核实的会话。':'备用库保存问答摘录，原生会话归属请在主库核对。'))+(data.clients.length?'   可读来源 '+data.clients.map(x=>names[x]).join('、'):'');
 }catch(e){
  if(viewId!==token)return;
  if(append){showList();toast(e.message)}else{
    $('list').innerHTML='';$('article').innerHTML=empty('读取未完成',e.message,'reload-items');
  }
 }finally{if(viewId===token)loading=false}
}
function showList(){
 const prev=$('list').scrollTop;
 $('list').innerHTML=items.map((r,i)=>'<button class="item '+(i===active?'on':'')+'" data-index="'+i+'"><div class="line between">'+badge(names[r.client]||r.client,r.client==='codex'?'blue':r.client==='agy'?'purple':'good')+'<time>'+date(r.at)+'</time></div>'+
 '<div class="summary">'+highlight(r.text.slice(0,128))+'</div><div class="muted trunc">'+(view==='timeline'?'会话 · '+esc(r.session.slice(0,13)):esc(roles[r.role]||r.role))+'</div></button>').join('')+(more?btn('more','加载更早记录','chevron','more text'):'');
 $('list').scrollTop=prev;
}
function turn(r){
 const primary=r.role==='user';
 return '<article class="'+(primary?'':'ai')+'"><div class="line between"><h3>'+esc(primary?'你':(names[r.client]||'助手'))+'</h3><time>'+date(r.at,true)+'</time></div><div class="prose">'+highlight(r.text)+'</div></article>';
}
function selectItem(index){
 active=index;detailId++;
 document.querySelectorAll('[data-index]').forEach(el=>el.classList.toggle('on',Number(el.dataset.index)===active));
 const r=items[index];
 if(!r)return;
 const area=$('article');area.scrollTop=0;
 if(view==='timeline')return session(r,false);
 const srcName=esc(names[r.client]||r.client);
 area.innerHTML='<div class="line between headrow"><div><h2>'+srcName+' · '+esc(roles[r.role])+'</h2><time>'+date(r.at,true)+' · '+esc(names[r.source])+'</time></div>'+(r.source==='primary'?btn('thread','查看会话','time'):'')+'</div>'+
 '<div class="prose">'+highlight(r.text)+'</div><div class="muted path">'+(r.source==='primary'?'会话':'文档')+' · '+esc(r.session)+'</div>';
}
async function session(r,append){
 const token=++detailId,area=$('article'),prev=area.scrollHeight,top=area.scrollTop;
 if(!append){sessionPage=[];sessionOffset=0;area.innerHTML=spin('正在整理会话时间线…')}
 else{const btn=area.querySelector('[data-act="older"]');if(btn){btn.disabled=true;btn.textContent='加载中…'}}
 try{
  const result=await rpc('session',{bank:project.bank,id:r.session,offset:sessionOffset});
  if(token!==detailId)return;
  const seen=new Set(sessionPage.map(x=>x.id));
  sessionPage=sessionPage.concat(result.items.filter(x=>!seen.has(x.id)));
  sessionOffset=result.offset;
  area.innerHTML='<div class="headrow"><h2>'+esc(names[r.client])+' · 会话时间线</h2><div class="muted path">'+esc(r.session)+'</div></div>'+
  (result.more?btn('older','加载更早消息','chevron','text more'):'')+
  '<div class="timeline">'+[...sessionPage].reverse().map(turn).join('')+'</div>';
  if(append)area.scrollTop=top+area.scrollHeight-prev;
  else if(q){const hit=[...area.querySelectorAll('mark')].pop();if(hit) hit.scrollIntoView({block:'center'});else if(result.more)toast('匹配项位于更早消息，可在时间线上方继续加载')}
  else area.scrollTop=area.scrollHeight;
 }catch(e){if(detailId===token){if(append){toast(e.message);const old=area.querySelector('[data-act="older"]');if(old){old.disabled=false;old.textContent='重试'}}else area.innerHTML=empty('会话读取失败',e.message,'thread')}}
}
function bytes(n){return n>1024*1024*1024?(n/1073741824).toFixed(2)+' GB':n>1048576?(n/1048576).toFixed(1)+' MB':Math.ceil(n/1024)+' KB'}
async function loadVault(){
 const token=++viewId;
 try{const data=await rpc('list');if(token!==viewId)return;snaps=data.items;vaultPath=data.path;showVault()}
 catch(e){if(viewId===token)panelError(e)}
}
function showVault(){
 if(view!=='vault')return;
 $('actions').querySelector('[data-act="create"]').disabled=vaultBusy;
 $('page').innerHTML='<div class="notice">新建备份会分别保存两库的完整快照。恢复只生成独立数据副本，保留在线库和现有自动双写。</div>'+
 (vaultBusy?'<div class="panel line"><span class="spinner"></span>正在处理，请保持窗口打开。你仍可浏览其他页面。</div>':vaultResult)+
 '<div class="panel tablewrap"><div class="scroll">'+(snaps.length?'<table class="table"><thead><tr><th>创建时间</th><th>数据库</th><th>大小</th><th>校验基准</th><th>操作</th></tr></thead><tbody>'+
 snaps.map((s,i)=>'<tr><td title="'+esc(s.name)+'">'+date(s.time,true)+'</td><td>'+badge(s.source,s.source==='Hindsight'?'blue':'good')+'</td><td>'+bytes(s.size)+'</td><td>'+badge(s.trusted?'有摘要':'无原始摘要',s.trusted?'':'warn')+'</td><td><div class="line"><button class="btn" data-verify="'+i+'" '+(vaultBusy?'disabled':'')+'>校验</button><button class="btn" data-restore="'+i+'" '+(!s.restorable||vaultBusy?'disabled':'')+'>恢复副本</button></div></td></tr>').join('')+'</tbody></table>':empty('尚无可识别的备份','点击「新建备份」保存两个数据库。'))+'</div></div>'+
 '<div class="quiet">备份位置　<span class="path">'+esc(vaultPath)+'</span><br>旧备份缺少可信摘要时只做结构校验。请保留同目录的校验凭据，使用当前 Windows 账户恢复。备份包含所有项目的本地数据，请妥善保管。</div>';
}
function confirmVault(op,s){
 if(vaultBusy)return;
 const create=op==='create';
 const detail=create?'将分别备份 ai-memory 和 Hindsight 的全部项目。主库快照包含配置和 Wiki 历史，文件未加密，请妥善保管。两库保持在线，打包时部分写入可能延迟。':
 '将校验 '+s.source+' 的备份，并恢复到新的本地目录。原库和其他备份不会被覆盖。\n\n'+s.name+'\n'+(s.source==='Hindsight'?'临时启动隔离的本地 PostgreSQL 校验数据，完成后关闭。':'提取 SQLite 数据库及 Wiki 正文，检查数据库完整性。不会恢复配置和 Git 历史。');
 const modal=$('modal');modal.innerHTML='<h2>'+(create?'新建两库备份？':'恢复独立副本？')+'</h2><p>'+esc(detail)+'</p><div class="btnrow" style="justify-content:flex-end">'+btn('close','取消')+'<button class="btn primary" id="approve">'+(create?'开始备份':'校验并恢复')+'</button></div>';
 modal.showModal();$('approve').onclick=()=>{modal.close();runVault(op,s)};
}
async function runVault(action,s){
 if(vaultBusy)return;
 vaultBusy=true;vaultResult='';showVault();
 try{
  const r=await rpc(action,{id:s?.id||'',confirm:true});
  const labels={sessions:'会话',observations:'观察',handoffs:'交接',wiki_pages:'Wiki 页面',banks:'项目库',documents:'文档',memory_units:'记忆单元'};
  vaultResult='<div role="status" class="notice '+(r.failed?.length?'warn':'')+'">'+esc(r.message)+
  (r.sha256?'<div class="path">SHA-256　'+esc(r.sha256)+'</div>':'')+
  (r.path?'<div class="path">'+esc(r.path)+'</div>':'')+
  (r.counts?Object.entries(r.counts).map(([k,v])=>esc(labels[k]||k)+' '+esc(v)).join('　'):'')+'</div>';
 }catch(e){vaultResult='<div class="notice warn" role="alert">'+esc(e.message)+'</div>'}
 finally{
  vaultBusy=false;
  if(view==='vault')loadVault();
  else{
   toast('备份任务已结束，请到备份与恢复查看结果');
   if(view==='service')await loadService();
  }
 }
}
// Native ai-memory companion. No tokens, file paths or arbitrary commands from the UI.
const trayActions={
 window:['高级管理','打开 ai-memory 原生控制台。'],
 browser:['在默认浏览器打开','原托盘会将本机控制台密码复制到系统剪贴板，覆盖当前内容。请注意剪贴板历史和跨设备同步。'],
 logs:['打开日志目录','打开本机 ai-memory 的日志目录。'],
 drain:['立即回灌','将全机积压的主库事件交回 ai-memory 处理。完成后可刷新查看剩余数量。'],
 backup:['立即热备份','仅备份 ai-memory。热备份由原托盘执行，保存到下方指定位置。需要同时备份 Hindsight 时，请使用“备份与恢复”。'],
 restart:['启动 / 重启服务','原托盘将尝试停止已有的主库服务再启动。期间会中断主库读写，等待超时后可能强制结束进程。建议先等当前写入和回灌完成。'],
 stop:['停止服务','所有项目的主库读写会中断。等待超时后托盘可能强制结束服务进程。自动双写仍会尝试写入，待恢复后请核对队列。'],
 'autostart-on':['开启自启','在下次登录 Windows 时自动启动 ai-memory 托盘。不会改变双写桥接的启动设置。'],
 'autostart-off':['关闭自启','下次登录将不再自动启动 ai-memory 托盘。请留意主库的可用性。'],
 exit:['仅退出托盘','退出原托盘并关闭其控制台，保留主库服务和续页窗口。托盘巡检与自动回灌将暂停。'],
 'stop-exit':['停止服务并退出托盘','将中断所有项目的主库读写，并退出原托盘。等待超时后可能强制结束服务进程。续页窗口会保持打开。'],
 'start-tray':['启动托盘','以最小化方式启动已核验的原托盘。托盘可能启动本机主库和自动回灌。']
};
let service,serviceBusy=false,serviceNotice='',serviceError=false,serviceTimer;
function allowedTray(id,s=service){
 if(!s||!Object.hasOwn(trayActions,id)||serviceBusy||vaultBusy)return false;
 if(id==='start-tray')return s.canStart===true&&!s.available;
 if(!s.available)return false;
 if(id==='drain')return !!project&&stats?.primary==='healthy'&&s.spool>0;
 if(id==='stop'||id==='stop-exit')return s.serviceState==='running';
 if(id==='restart')return s.serviceState==='running'||s.serviceState==='stopped';
 if(id.startsWith('autostart-'))return s.autostart===(id==='autostart-off');
 return true;
}
function serviceHtml(s){
 const button=id=>'<button class="btn'+(['stop','stop-exit'].includes(id)?' bad':'')+'" data-tray="'+id+'" '+(allowedTray(id,s)?'':'disabled')+'>'+trayActions[id][0]+'</button>';
 const row=(title,detail,...ops)=>'<div class="serviceRow"><div><h3>'+title+'</h3><p>'+detail+'</p></div><div class="btnrow">'+ops.map(button).join('')+'</div></div>';
 const auto=s.autostart===true?'已开启':s.autostart===false?'已关闭':'未能核对';
 const primary=stats?.primary==='healthy'?'主库可读':stats?.primary==='down'?'主库离线':'主库待核对';
 const running=s.serviceState==='running',stopped=s.serviceState==='stopped';
 const state=running?'服务运行中':stopped?'服务已停止':'服务状态未确认';
 const detail=running?'停止或重启会影响所有项目的读写。':stopped?'可启动服务，或仅退出托盘。':'暂时无法核对服务进程和端口，请稍后刷新。';
 const queued=s.spool==null?'待回灌数量未知':'待回灌 '+s.spool+' 条';
 return (serviceNotice?'<div role="status" class="notice'+(serviceError?' warn':'')+'">'+esc(serviceNotice)+'</div>':'')+
 '<div class="panel servicePanel"><div class="line between"><h2>ai-memory</h2><div class="line">'+badge(s.available?'托盘运行中':'托盘未连接',s.available?'good':'warn')+
 badge(state,running?'good':'warn')+(project?badge(primary,stats?.primary==='healthy'?'good':'warn'):'')+badge(queued,s.spool===0?'':'warn')+'</div></div>'+
 (!s.available?'<div class="notice warn">'+esc(s.reason||'请确认原生托盘已启动，然后刷新。')+'</div>'+(s.canStart?row('原生托盘','复用已安装的 ai-memory Windows 程序。','start-tray'):''):'')+
 row('ai-memory 控制台','托盘双击打开续页。浏览器入口会自动复制密码到剪贴板。','window','browser')+
 row('主库积压','全机原生队列，与单个项目的桥接待处理分开统计。','drain')+
 row('主库热备份','仅保存 ai-memory，位置为 <span class="path">'+esc(s.backupDir||'待核对')+'</span>。','backup')+
 row('运行日志','在文件资源管理器中查看原生日志。','logs')+'</div>'+
 '<div class="panel servicePanel"><h2>启动与退出</h2>'+
 row('托盘开机自启 · '+auto,'仅影响 ai-memory 托盘。',s.autostart?'autostart-off':'autostart-on')+
 row('主库服务',detail,'restart','stop')+
 row('退出托盘','仅退出托盘会保留后台服务。','exit','stop-exit')+'</div>'+
 '<div class="muted">更新于 '+date(s.at,true)+'　操作由原托盘执行，提交后请核对服务状态和托盘通知。</div>';
}
function paintService(){
 const page=$('page'),top=page.scrollTop,focus=document.activeElement?.dataset?.tray;
 page.innerHTML=serviceHtml(service);
 if(focus&&Object.hasOwn(trayActions,focus))page.querySelector('[data-tray="'+focus+'"]')?.focus({preventScroll:true});
 page.scrollTop=top;
}
async function loadService(keep=false){
 clearTimeout(serviceTimer);
 const token=++viewId;
 if(!keep)service=null;
 serviceNotice='';serviceError=false;
 const current=()=>token===viewId&&view==='service';
 try{
  const [s]=await Promise.all([rpc('tray-status'),project?syncStats(current):null]);
  if(!current())return;
  service=s;paintService();
 }catch(e){if(current())panelError(e)}
}
// PostMessage confirms submission only. Never replay a command while waiting
// for the companion, service or Run key to reach the requested state.
function recheckService(id,current){
 const delays=[1300,1600,2000,2500,3500,4000];
 let attempt=0,wasRunning=false;
 function reached(s){
  switch(id){
   case 'start-tray':return s.available&&s.serviceState==='running';
   case 'restart':{
    // The old process may still be running on the first read.
    const running=s.available&&s.serviceState==='running',stable=running&&wasRunning;
    wasRunning=running;return stable;
   }
   case 'stop':return s.serviceState==='stopped';
   case 'stop-exit':return s.canStart&&s.serviceState==='stopped';
   case 'exit':return s.canStart;
   case 'autostart-on':case 'autostart-off':return s.autostart===(id==='autostart-on');
   default:return true;
  }
 }
 const active=()=>current()&&!serviceBusy&&!vaultBusy&&!$('modal').open;
 function schedule(){serviceTimer=setTimeout(check,delays[attempt++])}
 async function check(){
  if(!active())return;
  let s;
  try{s=await rpc('tray-status')}catch(e){
   if(active()){
    if(attempt<delays.length)schedule();
    else{serviceError=true;serviceNotice=e.message;paintService()}
   }
   return;
  }
  if(!active())return;
  service=s;
  const done=reached(s);
  if(!done&&attempt<delays.length){paintService();schedule();return}
  if(!done){serviceError=true;serviceNotice='已提交操作，尚未确认结果，请稍后刷新。'}
  paintService();
  if(project){await syncStats(active);if(active())paintService()}
 }
 schedule();
}
function confirmTray(id){
 if(view!=='service'||!allowedTray(id))return;
 if(['window','logs'].includes(id))return runTray(id);
 const [title,text]=trayActions[id],modal=$('modal');
 const detail=id==='backup'?'\n\n'+service.backupDir:'';
 modal.innerHTML='<h2>'+esc(title)+'？</h2><p>'+esc(text+detail)+'</p><div class="btnrow" style="justify-content:flex-end">'+btn('close','取消')+'<button class="btn primary" id="approve">'+esc(title)+'</button></div>';
 modal.showModal();$('approve').onclick=()=>{modal.close();return runTray(id)};
}
async function runTray(id){
 if(view!=='service'||!allowedTray(id))return;
 clearTimeout(serviceTimer);
 const token=++viewId,scope=epoch;
 const current=()=>view==='service'&&token===viewId&&scope===epoch;
 serviceBusy=true;serviceError=false;serviceNotice='正在提交给原托盘…';
 paintService();
 let message,failed=false;
 try{
  const r=await rpc('tray-command',{id,confirm:true,...(id==='drain'?{bank:project.bank}:{})});
  message=r.message;
 }catch(e){failed=true;message=e.message}
 finally{
  serviceBusy=false;
  if(current()){
   serviceNotice=message;serviceError=failed;
   paintService();
   recheckService(failed?'':id,current);
  }else{
   if(view==='service'&&service)paintService();
   toast(message);
  }
 }
}
// Local notes live in their own SQLite database. Never send note text to either bridge.
const localEntry=()=>'<div class="rule"></div><button id="local-entry">'+icon('book',19)+'本地记忆</button>';
const inbox='收件箱';
let localBank=inbox,localNames=[],localRows=[],localQuery='',localOffset=0,localTimer,localRequest=0,localBridge='missing';
function localProjectList(rows,selected){
 return rows.map((p,i)=>'<button data-local-project="'+i+'" title="'+esc(p.name)+'"'+(selected===p.name?' class="active" aria-current="page"':'')+'>'+icon(p.name===inbox?'book':'folder',17)+'<span class="trunc">'+esc(p.name)+'</span><small>'+esc(p.count)+'</small></button>').join('');
}
function localCards(rows){
 return rows.map((r,i)=>'<article class="panel local-note"><div class="line between"><time>'+date(r.at,true)+'</time><div class="line"><button class="text" data-local-edit="'+i+'">编辑</button><button class="text bad" data-local-remove="'+i+'">删除</button></div></div><p>'+esc(r.text)+'</p></article>').join('');
}
let managed=false,engineState={},engineTick,engineRequest=0;
function engineSummary(s){
 if(s.starting)return '正在初始化本机双库…';
 if(s.stale)return '后台连接中断';
 if(s.paused)return '采集已暂停';
 if(s.aim?.online&&s.hs?.online)return '双库运行中';
 if(s.hs?.online)return '备用库接续中';
 return s.aim?.online?'主库运行中':'正在准备双库';
}
function enginePanel(s){
 const service=(name,x,n)=>'<div><b>'+name+'</b>'+badge(!s.stale&&x?.online?'在线':'未就绪',!s.stale&&x?.online?'ok':'')+
   '<small>'+esc(s.stale?'请重新检测服务':x?.message||'等待服务启动')+' · 待补写 '+esc(n||0)+'</small></div>';
 return '<div class="line between"><strong>'+esc(engineSummary(s))+'</strong><button class="text" id="engine-history">查看接续记录 →</button></div>'+
  '<div class="engine-grid">'+service('ai-memory',s.aim,s.pendingAim)+service('Hindsight',s.hs,s.pendingHs)+'</div>'+
  '<small>AI 会话按项目自动双写。下方的手动笔记只存在本机收件箱或所选项目。</small>';
}
async function refreshEngine(){
 clearTimeout(engineTick);
 if(!managed||view!=='local'||!$('engine-panel'))return;
 const current=++engineRequest;
 let s;
 try{s=await rpc('engine-status')}catch{s={stale:true}}
 if(current!==engineRequest||!managed||view!=='local'||!$('engine-panel'))return;
 engineState=s;
 const html=enginePanel(s);
 if($('engine-panel').innerHTML!==html)$('engine-panel').innerHTML=html;
 $('local-status').textContent=engineSummary(s);
 if($('engine-modal-state'))$('engine-modal-state').textContent=engineSummary(s);
 engineTick=setTimeout(refreshEngine,s.aim?.online&&s.hs?.online?5500:2400);
}
function engineModal(){
 const s=engineState,box=$('modal');
 const labels={installed:'已接入 · 待客户端授权或重启',absent:'未检测到',conflict:'配置有冲突，已保留原件',error:'接入未完成'};
 const names={codex:'Codex',agy:'Antigravity',gemini:'Gemini CLI'};
 const clients=Object.entries(names).map(([k,name])=>'<div class="line between"><b>'+name+'</b><small>'+esc(labels[s.clients?.[k]]||'检测中')+'</small></div>').join('');
 const rows=(s.recent||[]).map(r=>'<button class="option" data-turn="'+esc(r.seq)+'"><div class="line between"><strong class="trunc">'+esc(baseName(r))+'</strong><small>'+esc(names[r.client])+' · '+date(r.started)+'</small></div><small>'+esc(r.root)+'</small><small>主库 '+(r.aim?'已核验':'待补写')+'　备用 '+(r.hs?'已核验':'待补写')+(r.source?'　接续自 '+esc(r.source):'')+'</small></button>').join('');
 box.innerHTML='<div class="line between headrow"><h2>双库与接续</h2>'+btn('close','关闭','x','text')+'</div><b id="engine-modal-state">'+esc(engineSummary(s))+'</b><div class="line engine-actions"><button class="btn" id="engine-retry">重新检测</button><button class="btn" id="engine-toggle">'+(s.paused?'恢复采集':'暂停采集')+'</button></div>'+clients+
 '<p>重启客户端并按提示授权。Codex 需在 /hooks 中信任续页的两条命令。用另一个客户端打开同一项目，说「继续之前的工作」。</p>'+
 '<p class="muted">只记录今后的用户任务与最终回复摘录，保存在本机。项目根放置 .afterpage-off 可排除该项目。暂停采集后旧队列仍会补写。</p>'+
 '<h3>最近记录 · '+esc(s.total||0)+' 条</h3><div class="scroll">'+(rows||'<p>完成首轮已接入的 AI 会话后，这里将显示写入回执。</p>')+'</div>';
 if(!box.open)box.showModal();
}
async function engineClick(el){
 if(el.id==='engine-open'||el.id==='engine-history'||el.id==='engine-back'){await refreshEngine();if(view==='local')engineModal();return}
 if(el.dataset.turn!=null){
   try{
     const r=await rpc('engine-read',{id:String(el.dataset.turn)});
     if(!$('modal').open||!$('engine-modal-state'))return;
     $('modal').innerHTML='<div class="line between"><h2>'+esc(r.source)+'</h2>'+btn('close','关闭','x','text')+'</div><p class="local-sample">'+esc(r.text)+'</p><button class="btn" id="engine-back">返回记录</button>';
   }catch(e){toast(e.message)}
   return;
 }
 el.disabled=true;
 try{
   const a=el.id==='engine-toggle'?(engineState.paused?'engine-resume':'engine-pause'):'engine-rescan';
   await rpc(a);await refreshEngine();
   if(a==='engine-rescan')toast('正在检查服务和已安装的客户端');
   if($('modal').open&&$('engine-modal-state'))engineModal();
 }catch(e){toast(e.message)}
 finally{el.disabled=false}
}
function localContext(){
 if(managed){
  $('health').innerHTML='<small id="local-status" role="status">准备本机双库…</small><button class="btn" id="engine-open">双库与接续</button><small>在 Codex 的 /hooks 信任续页命令</small>';
  return;
 }
 $('health').innerHTML='<small id="local-status" role="status">'+(localBridge==='ready'?'本地内容独立保存':localBridge==='missing'?'尚未配置双库桥接':'双库桥接需要检查')+'</small><button class="text" id="local-guide">如何接入双库</button><button class="btn" id="local-retry">'+icon('refresh',15)+(localBridge==='ready'?'返回双库':'重新检测双库')+'</button>';
}
function showLocalGuide(){
 const box=$('modal');
 box.innerHTML='<h2>连接 ai-memory 和 Hindsight</h2><p>本地记忆保存在当前 Windows 用户的电脑上，不会自动写入其他数据库。</p><p>如果你已单独安装 ai-memory、Hindsight 和 Node.js，请按项目维护指南配置双库桥接并登记项目。确认两项服务可用，再点击「重新检测双库」。</p><p class="muted">本地文件　%LOCALAPPDATA%\\Afterpage\\local.sqlite3</p><div class="line">'+btn('close','知道了','','btn primary')+'</div>';
 box.showModal();
}
function localView(){
 epoch++;viewId++;detailId++;registryId++;overviewId++;
 clearTimeout(serviceTimer);project=undefined;view='local';loading=false;
 $('project').hidden=true;
 document.querySelector('aside .caption').textContent='本地项目';
 $('nav').innerHTML='';localContext();
 $('actions').innerHTML='<button class="btn primary" id="local-add">'+icon('plus',17)+'新建记忆</button>';
 $('page').innerHTML='<div id="local-view">'+(managed?'<div class="panel" id="engine-panel">正在读取双库状态…</div>':'')+'<div class="local-tools"><label class="search">'+icon('search')+'<input type="search" maxlength="160" aria-label="搜索当前本地项目" placeholder="搜索当前项目　Ctrl + K" id="local-search" autocomplete="off"></label><button class="btn" id="local-refresh">'+icon('refresh',16)+'刷新</button></div><div id="local-results"></div></div>';
 if(managed)refreshEngine();
 const search=$('local-search');
 search.value=localQuery;
 search.oninput=()=>{
  clearTimeout(localTimer);localRequest++;
  localQuery=search.value;localOffset=0;
  localTimer=setTimeout(loadLocal,180);
 };
 search.onkeydown=e=>{if(!e.isComposing&&e.key==='Enter'){e.preventDefault();loadLocal()}};
 return loadLocal();
}
async function loadLocal(){
 clearTimeout(localTimer);
 if(view!=='local')return;
 const request=++localRequest,latest=()=>view==='local'&&request===localRequest;
 const pane=$('local-view'),results=$('local-results');
 pane.dataset.ready='false';
 localRows=[];
 $('title').textContent=localBank;$('title').title=localBank;
 $('subtitle').textContent='本地记忆 · 仅保存在这台电脑上';$('subtitle').title='';
 results.innerHTML=spin();$('page').scrollTop=0;
 try{
  const data=await rpc('local-list',{bank:localBank,query:localQuery.trim(),offset:localOffset});
  if(!latest())return;
  if(!data.items.length&&localOffset){localOffset=0;return loadLocal()}
  localNames=data.projects;
  localRows=data.items;
  $('nav').innerHTML=localProjectList(localNames,localBank);
  const count=localQuery.trim()?'找到 '+data.total+' 条记忆':'共 '+data.total+' 条记忆';
  $('subtitle').textContent='本地记忆 · '+count+' · 仅保存在这台电脑上';
  if(localRows.length){
   const paging=(data.more||localOffset)?'<div class="line between local-paging"><button id="local-prev" class="btn" '+(!localOffset?'disabled':'')+'>上一页</button><small>'+(localOffset+1)+' – '+(localOffset+localRows.length)+' / '+data.total+'</small><button id="local-next" class="btn" '+(!data.more?'disabled':'')+'>下一页</button></div>':'';
   results.innerHTML=localCards(localRows)+paging;
  }else{
   results.innerHTML=localQuery.trim()?empty('没有匹配的记忆','换个关键词，或清空搜索框。'):'<div class="panel empty local-welcome"><span class="tile">'+icon('book',23)+'</span><h2>写下第一条记忆</h2><span>记录一个想法、一项决定，或下次要接着做的事。<br>保存时填写新项目名，就能把记忆分开整理。</span><button class="btn" id="local-first">'+icon('plus',15)+'开始记录</button></div>';
  }
  pane.dataset.ready='true';
 }catch(e){
  if(latest())results.innerHTML=empty('本地记忆读取失败',e.message)+'<button class="btn" id="local-reload">重新读取</button>';
 }
}
function localWrite(row,bank,text,remove){
 if(remove)return rpc('local-delete',{bank:localBank,id:row.id,query:String(row.at),confirm:true});
 return rpc('local-save',{bank:row?localBank:bank,id:row?.id||'',query:row?String(row.at):'',text});
}
function localEditor(row=null,remove=false){
 const box=$('modal'),title=remove?'删除这条记忆？':row?'编辑记忆':'新建记忆';
 const input='<label>所属项目<input required maxlength="48" id="local-project-name" list="local-choices" value="'+esc(localBank)+'" autocomplete="off" '+(row?'readonly':'')+'></label>'+
  (row?'':'<datalist id="local-choices">'+localNames.map(p=>'<option value="'+esc(p.name)+'"></option>').join('')+'</datalist><small>可直接输入新的项目名，也可以选择已有项目。</small>')+
  '<label>记忆内容<textarea required maxlength="16000" id="local-text" rows="7" placeholder="这次想记住什么？"></textarea></label>';
 box.innerHTML='<form id="local-form"><h2>'+title+'</h2>'+(remove?'<p>将从「'+esc(localBank)+'」永久删除这条本地记忆。此操作无法撤销。</p><p class="local-sample">'+esc(row.text.slice(0,110))+'</p>':input)+'<div role="alert" class="bad" id="local-error"></div><div class="line"><button type="button" class="btn" data-act="close">取消</button><button class="btn primary" type="submit" id="local-save">'+(remove?'确认删除':'保存')+'</button></div></form>';
 const form=$('local-form'),save=$('local-save'),area=$('local-text'),field=$('local-project-name');
 if(area)area.value=row?.text||'';
 let busy=false;
 const onCancel=e=>{if(busy)e.preventDefault()};
 box.addEventListener('cancel',onCancel);
 box.addEventListener('close',()=>{box.removeEventListener('cancel',onCancel);form.remove()},{once:true});
 form.onsubmit=async e=>{
  e.preventDefault();if(busy)return;
  const bank=remove?localBank:field.value.trim(),text=area?.value;
  if(!remove&&(!bank||!text.trim())){$('local-error').textContent='请填写项目名和记忆内容。';return}
  busy=true;form.querySelectorAll('input,textarea,button').forEach(el=>el.disabled=true);
  try{
   await localWrite(row,bank,text,remove);
  }catch(err){
   busy=false;form.querySelectorAll('input,textarea,button').forEach(el=>el.disabled=false);
   $('local-error').textContent=err.message;return;
  }
  box.close();
  if(!remove){localBank=bank;localOffset=0;localQuery='';$('local-search').value=''}
  else if(localNames.some(p=>p.name===localBank&&p.count===1)){localBank=inbox;localQuery='';$('local-search').value='';localOffset=0}
  toast(remove?'已删除本地记忆':'已保存到「'+localBank+'」');
  await loadLocal();
 };
 box.showModal();
 (area||form.querySelector('[data-act="close"]')).focus();
}
async function chooseMode(){
 const retry=view==='local',key=epoch;
 if(retry)$('local-retry').disabled=true;
 try{const mode=await rpc('mode');localBridge=mode.bridge;managed=mode.managed===true}catch{localBridge='incomplete'}
 if(epoch!==key)return;
 if(localBridge!=='ready'){
  if(retry){localContext();toast('尚未连接双库，请检查本机桥接配置。');return}
  return localView();
 }
 clearTimeout(localTimer);localRequest++;
 $('project').hidden=false;
 document.querySelector('aside .caption').textContent='当前项目';
 $('title').title='';$('health').textContent='正在读取项目…';
 $('nav').innerHTML=localEntry();$('actions').innerHTML='';$('page').innerHTML=spin();
 view='home';
 return refreshProjects(false,true);
}
document.addEventListener('click',async e=>{
 const el=e.target.closest('button');if(!el||el.disabled)return;
 const d=el.dataset;
 if(managed&&(el.id.startsWith('engine-')||el.dataset.turn!=null))return engineClick(el);
 if(el.id==='local-entry')return localView();
 if(el.id==='local-guide')return showLocalGuide();
 if(el.id==='local-retry')return chooseMode();
 if(el.id==='local-first'||el.id==='local-add')return localEditor();
 if(el.id==='local-refresh'||el.id==='local-reload')return loadLocal();
 if(el.id==='local-next'||el.id==='local-prev'){
  localOffset=Math.max(0,localOffset+(el.id==='local-next'?localRows.length:-28));return loadLocal();
 }
 if(d.localProject!=null){
  localBank=localNames[Number(d.localProject)].name;localOffset=0;localQuery='';$('local-search').value='';return loadLocal();
 }
 if(d.localEdit!=null||d.localRemove!=null){
  const row=localRows[Number(d.localEdit??d.localRemove)];if(row)return localEditor(row,d.localRemove!=null);return;
 }
 if(d.tray)return confirmTray(d.tray);
 if(d.nav){if(d.nav==='issues'){logs='faults';logFilter=''}if(d.nav!==view||d.nav==='issues')go(d.nav);return}
 if(d.project!=null){$('modal').close();selectProject(projects[Number(d.project)]);return}
 if(d.log){logs=d.log;logFilter='';showLogs();return}
 if(d.src)return browser(d.src);
 if(d.index!=null)return selectItem(Number(d.index));
 if(d.verify!=null)return runVault('verify',snaps[Number(d.verify)]);
 if(d.restore!=null)return confirmVault('restore',snaps[Number(d.restore)]);
 switch(d.act){
  case 'refresh':
    if(globalView(view))return go(view);
    return refreshProjects();
  case 'choose':return refreshProjects(true);
  case 'clear':q='';$('keyword').value='';fetchItems(false);$('keyword').focus();break;
  case 'find':find();break;
  case 'all':logs='events';logFilter='';go('issues');break;
  case 'reload-items':fetchItems(false);break;
  case 'more':fetchItems(true);break;
  case 'older':session(items[active],true);break;
  case 'thread':{
    if(view==='timeline')return selectItem(active);
    const row=items[active];if(!row)break;
    src='primary';view='timeline';viewId++;detailId++;loading=false;
    $('nav').querySelectorAll('button').forEach(b=>{b.classList.toggle('active',b.dataset.nav===view);if(b.dataset.nav===view)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current')});
    $('title').textContent=views.timeline[1];
    document.querySelector('.toolbar .tabs')?.remove();
    $('keyword').placeholder='按对话内容查找会话';
    items=[row];active=0;more=false;offset=0;
    showList();selectItem(0);
    $('count').innerHTML=btn('reset-timeline','查看全部会话','time','text')+'　当前显示所选记忆的完整会话，较早消息可分页加载。';break;
  }
  case 'reset-timeline':q='';go('timeline');break;
  case 'close':$('modal').close();break;
  case 'create':confirmVault('create');break;
 }
});
function find(){if(view==='local'){$('local-search').focus();$('local-search').select();return}if(!project)return;if(view!=='browse')go('browse');$('keyword').focus();$('keyword').select()}
$('project').onclick=()=>refreshProjects(true);
document.addEventListener('keydown',e=>{if($('modal').open)return;if(e.ctrlKey&&e.key.toLowerCase()==='k'){e.preventDefault();find()}});
window.addEventListener('error',()=>toast('界面显示异常，请刷新当前页面'));
setInterval(()=>{if(project&&!document.hidden&&!$('modal').open&&view==='home'&&!vaultBusy)syncStats()},60000);
chooseMode();
