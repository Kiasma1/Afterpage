// Deterministic DOM/host fixtures. No browser, registry, native host or network access.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

test('native registration bound to bundled public key', () => {
  const manifest = require('./extension/manifest.json');
  const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
    .slice(0,32).replace(/[0-9a-f]/g,c => String.fromCharCode(97 + parseInt(c,16)));
  const script = fs.readFileSync(path.join(__dirname,'register.ps1'),'utf8');
  assert.ok(script.includes("$ExtensionId='"+id+"'"));
  assert.deepEqual(manifest.permissions,['activeTab','scripting','nativeMessaging']);
  assert.equal(manifest.host_permissions,undefined);
});

function element(text,query=()=>[]) {
  return {innerText:text, textContent:text, closest:()=>null, matches:()=>false,
    querySelectorAll:query,querySelector(s){return this.querySelectorAll(s)[0] || null;},
    getAttribute:()=>null,hasAttribute:()=>false,getClientRects:()=>[1],
    compareDocumentPosition:()=>4,contains:()=>false};
}

function createTab(gpt,query) {
  const location = new URL(gpt ? 'https://chatgpt.com/c/abc' : 'https://gemini.google.com/app/abc');
  let clock=0, timer, listener;
  const listeners={}, writes=[];
  const document={
    addEventListener:(k,l)=>{listeners[k]=l;}, removeEventListener:k=>{delete listeners[k];},
    querySelector:s=>query(s)[0] || null, querySelectorAll:query
  };
  const runtime={
    id:'extension',getURL:s=>'ext://'+s,onMessage:{addListener:l=>{listener=l;}},
    sendMessage:async m=>{
      if(m.action==='save') writes.push(m);
      return {ok:true,primary:false,primaryQueued:true,backup:'accepted'};
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'extension/tab.js'),'utf8'),{
    URL,location,document,window:{addEventListener(){},removeEventListener(){}},chrome:{runtime},
    setInterval:l=>{timer=l;},clearInterval:()=>{timer=null;},getComputedStyle:()=>({visibility:'visible'}),
    Node:{DOCUMENT_POSITION_FOLLOWING:4,TEXT_NODE:3,ELEMENT_NODE:1},Date:{now:()=>clock}
  });
  const command=(action,project='demo',at=location.href)=>new Promise(resolve=>listener({action,project,at},
    {id:runtime.id,url:'ext://popup.html'},resolve));
  return {location,writes,listeners,command,get timer(){return timer;},
    tick(ms=0){clock+=ms;return timer();}};
}

for (const site of ['chatgpt','gemini']) {
  test('explicit opt-in, completed answer, navigation stop: '+site, async () => {
    const gpt = site === 'chatgpt';
    let complete = false;
    const composer = element('new user message');
    composer.contains = () => true;
    let user = element('old message');
    const answer = element('ignored container');
    answer.closest = s => s.includes('article') ? answer : null;
    const hidden = element('omitted panel');
    hidden.closest = s => s.includes('thinking') ? hidden : null;
    const final = element('final reply');
    answer.querySelectorAll = s => s.includes('copy') ? complete?[element('copy')]:[] :
      s.includes('.markdown') ? [hidden,final] : [];
    const tab=createTab(gpt,s=>{
      if(s.includes(gpt?'#prompt-textarea':'rich-textarea')) return [composer];
      if(s.includes(gpt?'[data-message-author-role="user"]':'user-query')) return [user];
      return s.includes(gpt?'[data-message-author-role="assistant"]':'model-response') ? [answer] : [];
    });
    const {location,writes,listeners,command,tick}=tab;
    assert.equal((await command('status')).project,'');
    assert.equal(tab.timer,undefined);
    assert.equal((await command('start')).project,'demo');
    await tick();
    assert.equal(writes.length,0);
    listeners.keydown({isTrusted:true,type:'keydown',key:'Enter',target:composer});
    user = element(composer.innerText);
    await tick();
    await tick(6000);
    assert.equal(writes.length,0);
    complete = true;
    await tick();
    await tick(4100);
    await tick();
    assert.equal(writes.length,1);
    assert.equal(writes[0].prompt,composer.innerText);
    assert.equal(writes[0].reply,'final reply');
    assert.match((await command('status')).note,/ai-memory 等待补写/);
    await command('save');
    await command('save','different');
    assert.equal(writes.length,1);
    final.innerText='lengthy'.repeat(900);
    await command('save');
    assert.equal(writes[1].reply.length,6300);
    final.innerText='x'.repeat(64001);
    assert.match((await command('save')).note,/未保存/);
    assert.equal(writes.length,2);
    const old=location.href;
    location.pathname += '-other';
    await tick();
    assert.equal(tab.timer,null);
    assert.equal((await command('status')).project,'');
    assert.equal(listeners.keydown,undefined);
    assert.equal((await command('save','demo',old)).changed,true);
    location.search='?temporary-chat=true';
    assert.equal((await command('start')).project,'');
    assert.equal(writes.length,2);
  });
}

for (const label of ['复制','Copy']) {
  test('ChatGPT visible composer click requires one complete turn and its own '+label+' button',async()=>{
    const hidden=element('inactive composer'),composer=element('新增任务');
    hidden.getClientRects=()=>[];
    const icon=element(''),send=element('发送');
    icon.closest=s=>s.includes('aria-label^="发送"')?send:null;
    let sent=false,complete=false,sameTurn=true,showCopy=false,streaming=false;
    const blockCopy=element(label),copy=element(label);
    blockCopy.closest=s=>s.includes('[data-response-body]')?blockCopy:null;
    const turn=element('',s=>s.includes('button[aria-label="'+label+'"]')?
      (showCopy?[blockCopy,copy]:[blockCopy]):[]);
    const old=element('previous question'),previousTurn=element('');
    const prompt=element(composer.innerText);
    const bubble=element('ignore extra controls',s=>s==='.whitespace-pre-wrap'?[prompt]:[]);
    bubble.closest=s=>s.includes('[data-talvt-turn-state="complete"]')&&complete?
      (sameTurn?turn:previousTurn):null;
    const result=element('可见结果');
    const final='[data-chatgpt-assistant-response][data-final-response]';
    const answer=element('ignore reasoning and controls',s=>
      s.includes('[data-response-body] [data-dil-response]')?[result]:[]);
    answer.matches=s=>s.includes(final);
    answer.closest=s=>s.includes('[data-talvt-turn-state="complete"]')&&complete?turn:null;
    const {command,listeners,writes,tick}=createTab(true,s=>{
      if(s.includes('#prompt-textarea')||s.includes('[data-composer-input]')) {
        const boxes=s.includes('#prompt-textarea')?[hidden]:[];
        if(s.includes('[data-composer-input] .ProseMirror[contenteditable="true"]')) boxes.push(composer);
        return boxes;
      }
      if(s.includes('[data-user-message-bubble]')) return sent?[old,bubble]:[old];
      if(s.includes(final)) return sent?[answer]:[];
      if(s.includes('stop-button')&&streaming) return [element('stop')];
      return [];
    });
    const initial=await command('start');
    listeners.click({isTrusted:false,type:'click',target:icon});
    assert.equal((await command('status')).note,initial.note);
    listeners.click({isTrusted:true,type:'click',target:icon});
    assert.match((await command('status')).note,/等待/);
    sent=true;
    // A copy button inside a code sample cannot confirm the whole answer.
    const notReady=async reason=>{
      await tick();await tick(4200);await command('save');
      assert.equal(writes.length,0,reason);
    };
    showCopy=true;
    await notReady('unfinished turn');
    complete=true;sameTurn=false;
    await notReady('different user and assistant turns');
    sameTurn=true;showCopy=false;
    await notReady('code block only');
    showCopy=true;streaming=true;
    await notReady('stream still active');
    streaming=false;
    await tick();await tick(3000);
    assert.equal(writes.length,0);
    result.innerText='完整结果';
    await tick();await tick(3000);
    assert.equal(writes.length,0,'content change restarts stability timer');
    await tick(1200);await tick(4200);
    assert.equal(writes.length,1);
    assert.equal(writes[0].prompt,composer.innerText);
    assert.equal(writes[0].reply,'完整结果');
  });
}

test('Gemini captures rendered query lines once and excludes response elicitations',async()=>{
  const composer=element('问题第一行\n问题第二行');
  composer.contains=target=>target===composer;
  const lines=composer.innerText.split('\n').map(text=>{
    const line=element(text);
    // Layout-visible Gemini lines are aria-hidden because an H5 repeats them.
    line.matches=s=>s.includes('[aria-hidden=true]')&&!s.includes(':not(user-query .query-text .query-text-line)');
    line.closest=s=>line.matches(s)?line:null;
    return line;
  });
  const duplicate=element(composer.innerText);
  duplicate.closest=s=>s.includes('cdk-visually-hidden')?duplicate:null;
  const query=element(composer.innerText+'\n'+duplicate.innerText,
    s=>s==='.query-text-line'?lines:s==='h5'?[duplicate]:[]);
  const user=element(query.innerText,s=>s==='.query-text'?[query]:[]);
  const old=element('previous question');
  const final=element('本轮回答'),extra=element('建议追问'),hidden=element('隐藏内容');
  extra.closest=s=>s.includes('elicitations')?extra:null;
  hidden.closest=s=>s.includes('[aria-hidden=true]')?hidden:null;
  const answer=element('ignore wrapper',s=>s.includes('copy-button')?[element('复制')]:
    s.includes('message-content .markdown')?[final,extra,hidden]:[]);
  let sent=false;
  // The real Quill clipboard is contenteditable and still has a 1px layout box.
  const clipboard=element('clipboard placeholder');
  const {command,listeners,tick,writes}=createTab(false,s=>{
    if(s.includes('rich-textarea [contenteditable="true"]')) return [composer,clipboard];
    if(s.includes('.ql-editor[contenteditable="true"]')) return [composer];
    if(s.includes('user-query')) return sent?[old,user]:[old];
    if(s.includes('model-response')) return sent?[answer]:[];
    return [];
  });
  await command('start');
  listeners.keydown({type:'keydown',key:'Enter',target:composer,isTrusted:true});
  sent=true;
  await tick();await tick(4200);
  assert.equal(writes.length,1);
  assert.equal(writes[0].prompt,composer.innerText);
  assert.equal(writes[0].reply,final.innerText);
});

test('worker sends complete text only from an authorized, unchanged top-level conversation', async () => {
  let listener;
  const writes=[];
  const runtime = {id:'ext',onMessage:{addListener:l=>{listener=l;}},
    sendNativeMessage:async (name,m)=>{assert.equal(name,'local.memory_failover');writes.push(m);return {ok:true};}};
  let current='https://chatgpt.com/c/example';
  const chrome={runtime,tabs:{get:async ()=>({url:current})}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'extension/worker.js'),'utf8'), {chrome,URL});
  const sender={id:'ext',frameId:0,url:current,tab:{id:5,url:current}};
  const req={action:'save',project:'demo',at:current,prompt:'甲'.repeat(32000),reply:'乙'.repeat(64000)};
  const send=(payload=req,s=sender)=>new Promise(resolve=>{
    if (!listener(payload,s,resolve)) resolve(false);
  });
  assert.equal((await send()).ok,true);
  assert.equal(writes[0].prompt.length,32000);
  assert.equal(writes[0].reply.length,64000);
  assert.equal(writes[0].at,undefined);
  assert.equal(writes[0].site,'chatgpt');
  assert.equal(await send(req,{...sender,frameId:2}),false);
  assert.equal(await send(req,{...sender,tab:{...sender.tab,incognito:true}}),false);
  assert.equal(await send(req,{...sender,id:'another-extension'}),false);
  assert.equal(await send(req,{...sender,url:'https://other.invalid/'}),false);
  assert.equal((await send({...req,at:current+'-other'})).ok,false);
  assert.match((await send({...req,prompt:req.prompt+'x'})).error,/未保存/);
  current+='-other';
  assert.equal((await send()).ok,false);
  assert.equal(writes.length,1);
});

test('popup shows project labels and reads only on request, then blocks copying after navigation', async () => {
  const actions=[], clipboard=[], ui={}, options=[];
  const element=id=>ui[id]??={value:'',add:option=>options.push(option)};
  const tab={id:2,url:'https://gemini.google.com/app/demo'};
  let changed=false;
  const chrome={
    runtime:{sendNativeMessage:async (_,msg)=>{
      actions.push(msg.action);
      if (msg.action==='projects') return {ok:true,projects:['bank-a','bank-b'],labels:{'bank-a':'项目甲'}};
      return {ok:true,text:'synthetic handoff',source:'ai-memory'};
    }},
    tabs:{query:async()=>[tab],sendMessage:async(_,m)=>{
      assert.equal(m.at,tab.url);
      if (changed) return {changed:true};
      return {project:m.project||'',stable:true,note:'ok'};
    }},
    scripting:{executeScript:async()=>[{documentId:'1'}]}
  };
  await vm.runInNewContext(fs.readFileSync(path.join(__dirname,'extension/popup.js'),'utf8'),{
    chrome,document:{getElementById:element},
    Option:function (text,value) {Object.assign(this,{text,value});},
    navigator:{clipboard:{writeText:async text=>clipboard.push(text)}}
  });
  assert.equal(options[0].text,'项目甲 · bank-a');
  assert.equal(options[1].text,'bank-b');
  ui.projects.value=options[0].value;
  ui.projects.onchange();
  await ui.start.onclick();
  assert.deepEqual(actions,['projects']);
  await ui.read.onclick();
  assert.deepEqual(actions,['projects','read']);
  assert.equal(ui.text.value,'synthetic handoff');
  changed=true;
  await ui.copy.onclick();
  assert.equal(ui.text.value,'');
  assert.equal(ui.copy.disabled,true);
  assert.deepEqual(clipboard,[]);
});
