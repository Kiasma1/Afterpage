'use strict';
const {test, after} = require('node:test');
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const assert = require('node:assert/strict');

const sandbox = fs.mkdtempSync(join(tmpdir(), "client-续页 & Apps (1) O'Brien-"));
const engine = join(sandbox,'engine');
const node = join(engine,process.platform === 'win32' ? 'node.exe' : 'node');
fs.mkdirSync(engine);
for (const name of ['memory.cjs','windows.cjs','handoff.cjs','client-hooks.cjs']) {
  fs.copyFileSync(join(__dirname,name),join(engine,name));
}
fs.writeFileSync(join(engine,'engine.cjs'),'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
fs.copyFileSync(process.execPath,node);
after(() => {
  const root = fs.realpathSync(sandbox);
  assert.equal(require('node:path').dirname(root), fs.realpathSync(tmpdir()));
  assert.match(require('node:path').basename(root), /^client-/);
  fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
});

function fixture() {
  const home = fs.mkdtempSync(join(sandbox,'home-'));
  const base = join(home,'appdata','engine');
  const codex = join(home,'.codex','hooks.json');
  const agy = join(home,'.gemini','config','hooks.json');
  const gemini = join(home,'.gemini','settings.json');
  const env = {...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:join(home,'appdata'),
    CODEX_HOME:join(home,'.codex'),GEMINI_CLI_HOME:home,NODE_OPTIONS:'',NODE_PATH:''};
  const write = (file,content) => {
    fs.mkdirSync(require('node:path').dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  function run(action, prefix='', code=0) {
    const js = [
      "const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');",
      "const base=path.resolve(process.env.LOCALAPPDATA,'engine');",
      "const {clients}=require('./memory.cjs');",
      "for(const [file] of Object.values(clients)) assert.ok(file.startsWith(process.env.USERPROFILE+path.sep));",
      prefix,
      "console.log(JSON.stringify(require('./client-hooks.cjs')." + action + "(base)));"
    ].join('\n');
    const res = spawnSync(node,['-e',js],{cwd:engine, env, windowsHide:true, encoding:'utf8',timeout:90000});
    assert.equal(res.status,code,res.stderr || String(res.error));
    if (code === 0) return JSON.parse(res.stdout);
  }
  return {home,base,codex,agy,gemini,env,write,read,run};
}

test('absent clients stay absent, Gemini CLI is separate from Antigravity',()=>{
  const {home,run,agy,gemini} = fixture();
  assert.deepEqual(run('install'),{codex:'absent',agy:'absent',gemini:'absent'});
  fs.mkdirSync(join(home,'.gemini','antigravity'),{recursive:true});
  assert.deepEqual(run('install'),{codex:'absent',agy:'installed',gemini:'absent'});
  assert.ok(fs.existsSync(agy) && !fs.existsSync(gemini));
  assert.equal(run('remove').agy,'removed');
  assert.ok(!fs.existsSync(agy));
});

test('repeatable install, real Windows command parsing, byte-exact rollback',()=>{
  const {home,codex,agy,gemini,write,read,run,env} = fixture();
  const seed = '\uFEFF{"hooks": {"Stop":[]}, "description":"保留"}\r\n';
  write(codex,seed);
  write(agy,{other:{Stop:[{type:'command',command:'example'}]}});
  write(gemini,{ui:{theme:'Default'},hooks:{BeforeAgent:[]}});
  const initial = [codex,agy,gemini].map(f=>fs.readFileSync(f));
  const expected = {codex:'installed',agy:'installed',gemini:'installed'};
  assert.deepEqual(run('install'),expected);
  assert.deepEqual(run('install'),expected);
  assert.equal(read(codex).hooks.Stop.length,1);
  assert.equal(read(agy).other.Stop[0].command,'example');
  const commands = [
    [read(codex).hooks.UserPromptSubmit[0].hooks[0].command,'codex','before'],
    [read(agy).afterpage.PreInvocation[0].command,'agy','before'],
    [read(agy).afterpage.Stop[0].command,'agy','after'],
    [read(gemini).hooks.AfterAgent[0].hooks[0].command,'gemini','after']
  ];
  if (process.platform === 'win32') for (const [command,id,phase] of commands) {
    const cmd = id === 'agy';
    const exe = cmd ? process.env.ComSpec : join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const args = cmd ? ['/d','/c',command] : ['-NoProfile','-NonInteractive','-Command',command];
    const res = spawnSync(exe,args,{cwd:home,env,windowsVerbatimArguments:cmd,windowsHide:true,encoding:'utf8',timeout:90000});
    assert.equal(res.status,0,res.stderr || String(res.error));
    assert.deepEqual(JSON.parse(res.stdout),['hook',id,phase]);
  }
  assert.deepEqual(run('remove'),{codex:'removed',agy:'removed',gemini:'removed'});
  assert.deepEqual([codex,agy,gemini].map(f=>fs.readFileSync(f)),initial);
  assert.deepEqual(run('remove'),{codex:'absent',agy:'absent',gemini:'absent'});
});

test('post-install edits survive, unowned lookalikes are never adopted or deleted',()=>{
  const {codex,agy,write,read,run} = fixture();
  write(codex,{hooks:{Stop:[]}});
  write(agy,{});
  assert.equal(run('install').codex,'installed');
  const data = read(codex);
  data.hooks.Stop.push({hooks:[{type:'command',command:'example'}]});
  data.description = 'new';
  write(codex,data);
  const modified = read(agy);
  modified.afterpage.Stop[0].timeout = 70;
  write(agy,modified);
  assert.deepEqual(run('install'),{codex:'installed',agy:'conflict',gemini:'absent'});
  assert.deepEqual(run('remove'),{codex:'removed',agy:'conflict',gemini:'absent'});
  assert.deepEqual(read(codex),{description:'new',hooks:{Stop:[{hooks:[{type:'command',command:'example'}]}]}});
  assert.deepEqual(read(agy),modified);
  write(codex,data);
  assert.equal(run('install').codex,'conflict');
  assert.equal(run('remove').codex,'absent');
  assert.deepEqual(read(codex),data);
});

test('competing hooks, unsafe JSON, links, and client opt-outs are untouched',()=>{
  const {home,codex,agy,gemini,write,run} = fixture();
  write(codex,{hooks:{Stop:[{hooks:[{command:'ai-memory hook'}]}]}});
  write(agy,{'memory-failover':{Stop:[{command:'hindsight hook'}]}});
  write(gemini,{hooksConfig:{enabled:false}});
  const files = [codex,agy,gemini];
  const orig = files.map(f=>fs.readFileSync(f));
  const expected = {codex:'conflict',agy:'conflict',gemini:'conflict'};
  assert.deepEqual(run('install'),expected);
  assert.deepEqual(files.map(f=>fs.readFileSync(f)),orig);
  write(codex,'{"hooks":{}, "hooks":{}}');
  write(agy,'{"n":12345678901234567890}');
  write(gemini,'{ /* custom */ }');
  assert.deepEqual(run('install'),expected);
  write(codex,'{}');
  write(join(home,'.codex','config.toml'),'[[hooks.Stop.hooks]]\ncommand = "ai-memory hook"\n');
  write(agy,{});
  fs.linkSync(agy,join(home,'linked'));
  assert.deepEqual(run('install'),expected);
});

test('crash between journal and publication is recoverable, tampered backup aborts removal',()=>{
  const {base,codex,write,read,run} = fixture();
  write(codex,{description:'original'});
  run('install',[
    'const rename=fs.renameSync;',
    "fs.renameSync=(a,b)=>{rename(a,b);if(b===path.join(base,'client-codex.json'))process.exit(73)};"
  ].join('\n'),73);
  assert.deepEqual(read(codex),{description:'original'});
  assert.equal(run('install').codex,'installed');
  const after = read(codex);
  const saved = join(base,fs.readdirSync(base).find(f=>f.endsWith('.bak')));
  write(saved,'tampered');
  assert.equal(run('remove').codex,'conflict');
  assert.deepEqual(read(codex),after);
  write(saved,{description:'original'});
  assert.equal(run('remove').codex,'removed');
  assert.deepEqual(read(codex),{description:'original'});
});

test('post-publication crash recovers once and later manual opt-out stays in effect',()=>{
  const {codex,write,read,run} = fixture();
  write(codex,{});
  run('install',[
    'const rename=fs.renameSync;',
    'fs.renameSync=(a,b)=>{rename(a,b);if(b===clients.codex[0])process.exit(72)};'
  ].join('\n'),72);
  assert.equal(run('install').codex,'installed');
  assert.equal(read(codex).hooks.Stop.length,1);
  write(codex,{});
  assert.equal(run('install').codex,'conflict');
  assert.deepEqual(read(codex),{});
  assert.equal(run('remove').codex,'removed');
  assert.deepEqual(read(codex),{});
});
