'use strict';
// Unit tests for state & HTML serialization only. No browser, input injection or live profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'app.js'),'utf8');
const beforeBindings = source.split("document.addEventListener('click'")[0];
function unit(code){
  return vm.runInNewContext(beforeBindings + '\n(async()=>{'+code+'})()', {
    window:{}, document:{getElementById:()=>({})}, setTimeout, clearTimeout,
    a:{bank:'a',root:'D:\\work\\a'}, b:{bank:'b',root:'D:\\work\\b'}
  },{timeout:1000});
}
test('project removal never falls through to another root',async()=>{
  const bank=await unit("project=a;rpc=async()=>[b];return (await updateProjects())?.bank");
  assert.equal(bank,undefined);
});
test('same bank reassigned to a different root is not the same selection',async()=>{
  const found=await unit("project=a;rpc=async()=>[{...b,bank:a.bank}];return (await updateProjects())?.root");
  assert.equal(found,undefined);
});
test('initial project list picks first registered project',async()=>{
  assert.equal(await unit("rpc=async()=>[a,b];return (await updateProjects()).root"),'D:\\work\\a');
});
test('overview failure keeps backup health unknown',async()=>{
  assert.equal(await unit("project=a;view='browse';rpc=async()=>{throw Error('logs unavailable')};await syncStats();return stats.hindsight"),undefined);
});
test('project page requests are safe without a project',async()=>{
  assert.equal(await unit("project=undefined;view='vault';go('browse');return view"),'vault');
});
test('late responses cannot select a project after switching',async()=>{
  assert.equal(await unit("project=a;projects=[a,b];rpc=async()=>{epoch++;project=b;return [a]};await updateProjects();return projects.length"),2);
});
function browseUnit(code){
  return unit(`
    const fields={},reads=[],offline={primary:'down',hindsight:true,clients:['codex']};
    document.getElementById=id=>fields[id]??={};
    let activeSource;
    document.querySelectorAll=()=>['primary','hindsight'].map(src=>({
      dataset:{src},classList:{toggle:(name,on)=>{if(on)activeSource=src}}
    }));
    let release;
    rpc=(op,args)=>{
      if(op==='overview')return new Promise(r=>{release=r});
      reads.push([args.bank,args.source,args.query].join('/'));
      return {items:[],clients:[]};
    };
    project=a;
    ${code}
  `);
}
test('only confirmed, authorized primary outages default to Hindsight, never the timeline',async()=>{
  const result=await browseUnit(`
    for(const state of [offline,{primary:'healthy'},{primary:'unknown'},{primary:'denied'},
      {primary:'blocked'},{hindsight:false},{hindsight:null},{clients:[]},{clients:null}]){
      stats={...offline,...state};await go('browse');
    }
    stats=offline;await go('timeline');
    return reads.join(',');
  `);
  assert.equal(result,['a/hindsight/',...Array(9).fill('a/primary/')].join(','));
});
test('changing project while browsing routes the latest search without rebuilding the input',async()=>{
  const result=await browseUnit(`
    view='browse';
    const page=$('page');
    let paints=0;
    Object.defineProperty(page,'innerHTML',{set(){paints++}});
    selectProject(b);
    const before=paints;
    $('keyword').value='柑橘';
    $('searchForm').onsubmit({preventDefault(){}});
    $('keyword').value='待输入';
    release(offline);
    await Promise.resolve();await Promise.resolve();
    return [reads.join(','),activeSource,$('keyword').value,paints-before].join('|');
  `);
  assert.equal(result,'b/hindsight/柑橘|hindsight|待输入|0');
});
test('manual source choice wins over a late outage and resets on project switch',async()=>{
  const result=await browseUnit(`
    const pending=go('browse');
    $('keyword').value='当前搜索';
    await browser('primary');
    release(offline);await pending;
    await go('browse');
    selectProject(b);release(offline);
    await Promise.resolve();await Promise.resolve();
    return reads.join(',');
  `);
  assert.equal(result,'a/primary/当前搜索,a/primary/当前搜索,b/hindsight/');
});
test('late routing for the last project cannot replace the next project or a manual Hindsight search',async()=>{
  const result=await browseUnit(`
    const pending=go('browse'),late=release;
    selectProject(b);
    $('keyword').value='青梅';
    await browser('hindsight');
    release({...offline,primary:'healthy'});late(offline);
    await pending;
    await go('timeline');
    await go('browse');
    return reads.join(',');
  `);
  assert.equal(result,'b/hindsight/青梅,b/primary/青梅,b/hindsight/青梅');
});
test('a delayed search cannot replace its successor or clear its loading state',async()=>{
  const value=await unit(`
    project=a; view='browse'; let release;
    rpc=()=>new Promise(r=>{release=r});
    const first=fetchItems(false);
    viewId++;items=[{id:'new'}];offset=5;loading=true;
    release({items:[{id:'old'}],offset:1,more:false,clients:[]});
    await first;
    return [items[0].id,offset,loading].join('/');
  `);
  assert.equal(value,'new/5/true');
});
test('a stale overview failure cannot blank the next project',async()=>{
  assert.equal(await unit(`
    project=a;view='browse';let fail;
    rpc=()=>new Promise((_,reject)=>{fail=reject});
    const first=syncStats();
    epoch++;project=b;stats={primary:'healthy'};
    fail(Error('late'));await first;return stats.primary;
  `),'healthy');
});
test('untrusted text and literal query terms are escaped',async()=>{
  assert.equal(await unit("q='[x]';return highlight('<tag>[x]&')"),'&lt;tag&gt;<mark>[x]</mark>&amp;');
});
test('today and empty days are both represented',async()=>{
  const chart=await unit("return chart([{day:'2026-12-28',accepted:0,completed:0},{day:'2026-12-29',accepted:3,completed:1}])");
  assert.match(chart,/12\/28/);assert.match(chart,/12\/29/);assert.doesNotMatch(chart,/NaN|Infinity/);
});
test('service page shows native controls and distinct spool count without exposing secrets',async()=>{
  const html=await unit(`stats={primary:'healthy',pending:8};project=a;return serviceHtml({available:true,serviceState:'running',autostart:true,backupDir:'D:/snapshots',spool:15,secret:'do-not-show'})`);
  assert.match(html,/服务运行中/);
  assert.match(html,/主库可读/);
  assert.equal((html.match(/data-tray=/g)||[]).length,10);
  assert.match(html,/待回灌 15 条/);
  assert.match(html,/data-tray="window"[^>]*>高级管理/);
  assert.doesNotMatch(html,/>打开主窗口</);
  assert.match(html,/托盘开机自启 · 已开启/);
  assert.match(html,/D:\/snapshots/);
  assert.doesNotMatch(html,/do-not-show/);
  assert.match(html,/自动复制密码到剪贴板/);
});
test('unverified tray blocks every command and escapes errors',async()=>{
  const html=await unit("return serviceHtml({available:false,reason:'<test>',spool:null})");
  assert.match(html,/&lt;test&gt;/);
  assert.equal((html.match(/ disabled/g)||[]).length,10);
  assert.doesNotMatch(html,/data-tray="start-tray"/);
});
test('without a project, a stopped service permits start and tray-only exit, never stop',async()=>{
  const html=await unit(`
    const page={};document.getElementById=()=>page;
    rpc=async action=>{
      if(action!=='tray-status')throw Error(action);
      return {available:true,serviceState:'stopped',spool:0};
    };
    view='service';await loadService();return page.innerHTML;
  `);
  assert.match(html,/服务已停止/);
  assert.doesNotMatch(html,/主库待核对/);
  assert.match(html,/data-tray="stop"\s+disabled/);
  assert.match(html,/data-tray="stop-exit"\s+disabled/);
  assert.match(html,/data-tray="restart"\s*>/);
  assert.match(html,/data-tray="exit"\s*>/);
});
test('native process ownership gates stop and restart independently of project access',async()=>{
  const result=await unit(`
    const s={available:true};const cases=[];
    for(const state of ['running','stopped','unknown',undefined]){
      s.serviceState=state;
      for(const id of ['stop','stop-exit','restart','exit'])cases.push(+allowedTray(id,s));
      project=a;stats={primary:'healthy'};
    }
    return cases.join('');
  `);
  assert.equal(result,'1111001100010001');
});
test('tray actions require live state and cannot overlap a vault operation',async()=>{
  const result=await unit(`
    const s={available:true,serviceState:'running',autostart:false,spool:7};project=a;stats={primary:'healthy'};
    const cases=[allowedTray('drain',s),allowedTray('stop-exit',s),allowedTray('autostart-on',s),
      allowedTray('autostart-off',s),allowedTray('start-tray',s),allowedTray('constructor',s)];
    stats.primary='down';cases.push(allowedTray('drain',s));
    stats.primary='healthy';s.spool=0;cases.push(allowedTray('drain',s));
    vaultBusy=true;cases.push(allowedTray('restart',s));return cases.join(',');
  `);
  assert.equal(result,'true,true,true,false,false,false,false,false,false');
});
test('dangerous controls only show a confirmation. Cancel has no side effects',async()=>{
  const r=await unit(`
    const modal={open:false,showModal(){this.open=true},close(){this.open=false}},approve={};
    let calls=0;
    document.getElementById=k=>k==='modal'?modal:approve;
    rpc=async()=>{calls++};
    project=a;view='service';service={available:true,serviceState:'running',autostart:true,backupDir:'<storage>',spool:9};
    stats={primary:'healthy'};
    for(const id of ['browser','drain','backup','restart','stop','autostart-off','exit','stop-exit']){
      confirmTray(id);
      if(!modal.open||!modal.innerHTML.includes('取消')||modal.innerHTML.includes('<storage>'))return -1;
      modal.close();
    }
    return calls;
  `);assert.equal(r,0);
});
for(const connected of [true,false]){
  test('switching to service during verification rechecks '+(connected?'connected':'disconnected')+' tray on completion',async()=>{
    const result=await unit(`
      const page={};
      document.getElementById=id=>id==='page'?page:{querySelector:()=>({})};
      toast=()=>{};
      let finish,reads=0;
      rpc=async action=>{
        if(action==='verify')return new Promise(r=>{finish=r});
        if(action!=='tray-status')throw Error(action);
        return {available:++reads===1||${connected},serviceState:'running',autostart:reads===1,spool:reads};
      };
      view='vault';
      const verifying=runVault('verify',{id:'sample'});
      await go('service');
      const locked=(page.innerHTML.match(/ disabled/g)||[]).length;
      finish({message:'ok'});
      await verifying;
      return {locked,html:page.innerHTML};
    `);
    assert.equal(result.locked,10);
    assert.match(result.html,/待回灌 2 条/);
    if(connected){
      assert.match(result.html,/data-tray="autostart-on"\s*>/);
      assert.match(result.html,/data-tray="restart"\s*>/);
    }else{
      assert.match(result.html,/托盘未连接/);
      assert.equal((result.html.match(/ disabled/g)||[]).length,10);
    }
  });
}
test('tray status arriving late cannot replace another view',async()=>{
  const result=await unit(`
    view='service';let accept;
    rpc=()=>new Promise(r=>{accept=r});
    const pending=loadService();
    view='vault';viewId++;accept({available:true,spool:89});await pending;return service;
  `);assert.equal(result,null);
});
function trayUnit(code){
  return unit(`
    let timer=null,reads=0,commands=0;
    const delays=[],modal={open:false},page={scrollTop:180,
      set innerHTML(v){this.html=v;this.scrollTop=0}};
    document.getElementById=id=>id==='page'?page:modal;
    setTimeout=(fn,ms)=>{if(timer)throw Error('overlap');delays.push(ms);return timer=fn};
    clearTimeout=t=>{if(timer===t)timer=null};
    const tick=()=>{const fn=timer;timer=null;return fn()};
    const running={available:true,serviceState:'running',autostart:false};
    const stopped={...running,serviceState:'stopped'};
    const offline={...stopped,available:false,canStart:true};
    const unknown={...running,serviceState:'unknown'};
    let read=()=>running;
    rpc=async action=>{
      if(action==='tray-command'){commands++;return {message:'submitted'}}
      if(action!=='tray-status')throw Error(action);
      return read(++reads);
    };
    view='service';service=running;
    `+code);
}
test('tray starts before the listener and reaches running without replay or scroll jumps',async()=>{
  const r=await trayUnit(`
    service=offline;read=n=>[unknown,stopped,running][n-1];
    await runTray('start-tray');
    await tick();page.scrollTop=230;
    await tick();await tick();
    return {commands,reads,done:!timer,delays:delays.join(','),html:page.html,top:page.scrollTop};
  `);
  assert.equal(r.commands,1);assert.equal(r.reads,3);assert.ok(r.done);
  assert.equal(r.delays,'1300,1600,2000');assert.equal(r.top,230);
  assert.match(r.html,/服务运行中/);
  assert.match(r.html,/data-tray="stop"\s*>/);
});
test('restart waits beyond an old running result and the intermediate stop',async()=>{
  const result=await trayUnit(`
    read=n=>[running,stopped,unknown,running,running][n-1];
    await runTray('restart');
    while(timer&&reads<8)await tick();
    return [reads,commands,service.serviceState,page.scrollTop].join();
  `);
  assert.equal(result,'5,1,running,180');
});
test('stop, exit and autostart each wait for their own expected state',async()=>{
  const result=await trayUnit(`
    const counts=[];
    for(const [id,desired] of [['stop',stopped],['stop-exit',offline],['exit',{...offline,serviceState:'running'}],
      ['autostart-on',{...running,autostart:true}],['autostart-off',running]]){
      service={...running,autostart:id==='autostart-off'};
      const initial=service;reads=0;read=n=>n===1?initial:desired;
      await runTray(id);while(timer&&reads<8)await tick();
      counts.push(reads);
    }
    return [...counts,commands].join();
  `);
  assert.equal(result,'2,2,2,2,2,5');
});
test('rechecks stop after a bounded delay and allow manual refresh without clearing the panel',async()=>{
  const r=await trayUnit(`
    service=offline;read=()=>unknown;
    await runTray('start-tray');while(timer&&reads<8)await tick();
    const timeout=page.html;
    let complete;read=()=>new Promise(resolve=>{complete=resolve});
    const refresh=go('service');
    const kept=page.html===timeout;page.scrollTop=199;
    complete(running);await refresh;
    return {timeout,kept,reads,commands,top:page.scrollTop,html:page.html,done:!timer};
  `);
  assert.match(r.timeout,/尚未确认结果/);assert.ok(r.done&&r.kept);
  assert.equal(r.reads,7);assert.equal(r.commands,1);assert.equal(r.top,199);
  assert.match(r.html,/服务运行中/);assert.doesNotMatch(r.html,/尚未确认结果/);
});
test('a late status read cannot repaint a new task, page, project, modal or vault operation',async()=>{
  for(const change of ["view='home';viewId++","epoch++;project=b","modal.open=true","vaultBusy=true",
    "await runTray('autostart-on')","read=()=>running;await go('service')"]){
    const result=await trayUnit(`
      let complete;read=()=>new Promise(resolve=>{complete=resolve});
      await runTray('stop');const pending=tick();
      ${change};
      const previous=page.html,next=timer;
      complete(stopped);await pending;
      return page.html===previous&&timer===next&&service===running;
    `);
    assert.ok(result,change);
  }
});

test('local notes and project names render as text, not markup',async()=>{
 const html=await unit("return localProjectList([{name:'<img onerror=1>',count:8}],'<img onerror=1>')+localCards([{text:'<svg onload=1>&\\n\"x\"',at:1000}])");
 assert.match(html,/aria-current="page"/);
 assert.ok(html.includes('&lt;img onerror=1&gt;')&&html.includes('&lt;svg onload=1&gt;&amp;\n&quot;x&quot;'));
 assert.doesNotMatch(html,/<img|<svg onload/);
});
test('local writes use stable string IDs and version checks, and edits cannot switch projects',async()=>{
 const changes=await unit("const rows=[];rpc=(a,r)=>rows.push([a,r]);localBank='first';const old={id:'0'.repeat(32),at:1712345678912};localWrite(null,'new','A');localWrite(old,'other','B');localWrite(old,'other','',true);return JSON.stringify(rows)");
 assert.deepEqual(JSON.parse(changes),[
  ['local-save',{bank:'new',id:'',query:'',text:'A'}],
  ['local-save',{bank:'first',id:'0'.repeat(32),query:'1712345678912',text:'B'}],
  ['local-delete',{bank:'first',id:'0'.repeat(32),query:'1712345678912',confirm:true}]
 ]);
});
test('missing, incomplete and failed bridge detection all open local notes without querying the bridge',async()=>{
 for(const reply of ["return {bridge:'missing'}","return {bridge:'incomplete'}","throw Error('offline')"]){
  const actions=await unit("const calls=[];rpc=async a=>{calls.push(a);"+reply+"};localView=()=>calls.push('local');await chooseMode();return calls.join(',')");
  assert.equal(actions,'mode,local');
 }
});
test('a late local response cannot repaint another project or replace a new search',async()=>{
 const result=await unit("const nodes={};document.getElementById=id=>nodes[id]??={dataset:{}};view='local';let done;rpc=()=>new Promise(r=>done=r);const pending=loadLocal();localRequest++;nodes['local-results'].innerHTML='new';done({projects:[],items:[],total:0,more:false});await pending;return nodes['local-results'].innerHTML");
 assert.equal(result,'new');
});
