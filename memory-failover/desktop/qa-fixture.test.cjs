'use strict';
// Non-interactive test. No listener, WebView, client histories or running services.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const {join,dirname,basename} = require('node:path');
const {execFileSync} = require('node:child_process');
const {location,seed,inspect,response} = require('./qa-fixture.cjs');

test('synthetic profile is isolated and the release adapters accept the data',t=>{
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(join(temp,'mdqa-'));
  t.after(()=>{
    const actual = fs.realpathSync.native(home);
    assert.equal(actual,home);
    assert.equal(dirname(actual),temp);
    assert.match(basename(actual),/^mdqa-[a-z0-9]+$/i);
    fs.rmSync(actual,{recursive:true});
  });
  const paths = location(home);
  const docs = seed(paths,Date.now());
  const before = inspect(paths);
  assert.deepEqual(before.counts,[
    {primary:66,hindsight:33,receipts:33,queue:0},
    {primary:2,hindsight:1,receipts:1,queue:1},
    {primary:2,hindsight:1,receipts:1,queue:0}
  ]);
  assert.equal(before.snapshots,1);
  assert.equal(before.restored,0);
  assert.ok(JSON.stringify(before).length<400);
  assert.throws(()=>seed(paths,Date.now()),/already used/);
  const env = {...process.env,USERPROFILE:home,LOCALAPPDATA:paths.local,HOME:home};
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  const settings = {cwd:paths.base,env,windowsHide:true,encoding:'utf8',timeout:10000};
  const embedded = fs.readFileSync(join(__dirname,'access.cjs'),'utf8');
  const access = bank=>JSON.parse(execFileSync(process.execPath,
    ['--no-warnings','--input-type=commonjs','-e',embedded,'--',bank],settings));
  const projects = access('');
  assert.deepEqual(projects.map(p=>basename(p.root)),['项目甲','项目乙','项目丙']);
  assert.deepEqual(projects.map(p=>access(p.bank).state),['healthy','healthy','down']);
  const request = (suffix,method='GET',authorization='Bearer synthetic')=>
    response(docs,'synthetic',{method,headers:{authorization},url:'/v1/default/banks'+suffix});
  assert.equal(request('','POST')[0],405);
  assert.equal(request('','GET','')[0],403);
  const [a,b] = projects.map(p=>'/'+p.bank+'/documents');
  const keyword = '?q='+encodeURIComponent('蓝莓核验');
  const [status,results] = request(a+keyword);
  assert.equal(status,200);
  assert.equal(results.items.length,1);
  const row = results.items[0];
  assert.match(request(a+'/'+row.id)[1].original_text,/用户任务：蓝莓核验.*\n本轮结果：.*41 箱/);
  assert.equal(request(b+keyword)[1].items.length,0);
  assert.equal(request(b+'/'+row.id)[0],404);
  assert.deepEqual(inspect(paths),before);
  const vault = (op,id='')=>JSON.parse(execFileSync('python.exe',
    ['-I','-B','-X','utf8','-',op,id],{...settings,input:fs.readFileSync(join(__dirname,'vault.py'))}));
  const list = vault('list');
  assert.equal(list.items.length,1);
  const [snapshot] = list.items;
  assert.equal(snapshot.restorable,true);
  assert.match(vault('verify',snapshot.id).sha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(vault('restore',snapshot.id).counts,{sessions:4,observations:70,handoffs:0,wiki_pages:0});
  assert.deepEqual(inspect(paths),{...before,restored:1});
  const archive = join(paths.store,'native-sort-20261229-1200','native-snapshot.tar.gz');
  fs.appendFileSync(archive,'QA intentional corruption');
  assert.match(vault('restore',snapshot.id).error,/校验|摘要|快照/);
  assert.equal(inspect(paths).restored,1);
});
