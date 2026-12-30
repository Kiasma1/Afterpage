'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {fileURLToPath} = require('node:url');

const apps = ['antigravity', 'antigravity-cli', 'antigravity-ide'];
const agents = {codex:'codex', gemini:'gemini-cli', agy:'antigravity-cli'};
const appRoot = app => path.join(os.homedir(), '.gemini', app);
const present = value => value != null && String(value).trim() !== '';
const canonicalId = s => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s) ? s.toLowerCase() : s;
const samePath = (a,b) => path.relative(a,b) === '';
const localPath = p => process.platform==='win32' && p.startsWith('\\\\?\\') && /^[A-Za-z]:\\/.test(p.slice(4)) ?
  p.slice(4) : p;

// Only recognize a single, local MSIX exec reading its prompt from stdin.
// WMI compares fixed public invocations. Never retrieve or log command lines.
async function codexParent(root,sid) {
  if (process.platform !== 'win32' || !process.ppid) return null;
  if(root!==undefined || sid!==undefined){
    try { if(codexThread(root,sid)?.source!=='exec')return null } catch{return null}
  }
  const shell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const script=String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$id=${process.ppid}
$limit=${Math.ceil(Date.now()-process.uptime()*1000)+100}
for($i=0;$i -lt 4;$i++){
  $q="FROM Win32_Process WHERE Handle='$id'"
  $p=Get-CimInstance -Query "SELECT Name,ParentProcessId,CreationDate,ExecutablePath $q"
  if(!$p -or !$p.CreationDate){exit}
  $created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
  if($created -gt $limit){exit}
  if($p.Name -eq 'codex.exe'){
    if($p.ExecutablePath -notmatch '^C:\\Program Files\\WindowsApps\\OpenAI\.Codex_[\d.]+_x64__2p2nqsd0c76g0\\app\\resources\\codex\.exe$'){exit}
    $prefix='"'+$p.ExecutablePath.Replace('\','\\')+'" --no-daemon exec --json'
    $where="CommandLine='$prefix' OR CommandLine='$prefix -' OR CommandLine='$prefix --skip-git-repo-check -'"
    if(Get-CimInstance -Query "SELECT ProcessId $q AND ($where)"){Write-Output "$id $created"}
    exit
  }
  if($p.Name -notin 'cmd.exe','powershell.exe','pwsh.exe'){exit}
  $limit=$created
  $id=$p.ParentProcessId
}`;
  const encoded=Buffer.from(script,'utf16le').toString('base64');
  return new Promise(resolve=>execFile(shell,['-NoProfile','-NonInteractive','-EncodedCommand',encoded],
    {windowsHide:true,timeout:3300,maxBuffer:4096},(err,out)=>{
      const fields=!err && /^(\d+) (\d{13})$/.exec(out.trim());
      resolve(fields?{pid:Number(fields[1]),created:Number(fields[2])}:null);
    }));
}

function codexRow(dir,file,sql,sid) {
  const dbFile=path.join(dir,file);
  const st=fs.lstatSync(dbFile);
  if(!st.isFile() || st.nlink!==1 || !samePath(dbFile,fs.realpathSync.native(dbFile))) throw Error('untrusted path');
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(dbFile,{readOnly:true,timeout:120});
  try {db.exec('PRAGMA query_only=ON');return db.prepare(sql).get(sid)}
  finally {db.close()}
}

function codexThread(root,sid) {
  const dir=path.join(os.homedir(),'.codex');
  if(typeof sid!=='string'||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sid) ||
     !path.isAbsolute(root) || !samePath(localPath(root),fs.realpathSync.native(root)) ||
     (process.env.CODEX_HOME && !samePath(dir,process.env.CODEX_HOME)))return;
  const t=codexRow(dir,'state_5.sqlite',`SELECT cwd,source,thread_source,originator,archived,archived_at,
    created_at_ms,updated_at_ms FROM threads WHERE id=? AND attached_thread_parent_id IS NULL
    AND agent_role IS NULL AND agent_path IS NULL AND agent_nickname IS NULL
    AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=threads.id)`,sid);
  if(!t || !path.isAbsolute(t.cwd) || !samePath(localPath(root),localPath(t.cwd)))return;
  const desktop=t.source==='vscode' && t.originator==='Codex Desktop' &&
    ['agent_created_thread','user'].includes(t.thread_source);
  if(desktop || (['exec','cli'].includes(t.source) && t.thread_source==='user'))return t;
}

// These databases contain private chats. Only fetch ownership and lifecycle metadata.
function codexEvidence(root,sid) {
  const dir=path.join(os.homedir(),'.codex');
  const reject=state=>({state,completedAt:0});
  try {
    const t=codexThread(root,sid);
    if(!t)return reject('excluded');
    const turn=codexRow(dir,'thread_history_1.sqlite',`SELECT status,started_at,completed_at,count(*) OVER() AS total
      FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`,sid);
    if(codexRow(dir,'queue_1.sqlite','SELECT 1 FROM queued_items WHERE thread_id=? LIMIT 1',sid) ||
       ['running','active','inProgress','in_progress','pending'].includes(turn?.status))return reject('active');
    if(turn?.status!=='completed' || !Number.isSafeInteger(turn.started_at) ||
       !Number.isSafeInteger(turn.completed_at) || turn.started_at<=0 ||
       turn.completed_at<turn.started_at || turn.completed_at*1000>Date.now())return reject('unknown');
    return {state:'completed',completedAt:turn.completed_at*1000,t,turn};
  } catch {return reject('unknown')}
}

function codexStatus(root,sid) {
  const {state,completedAt}=codexEvidence(root,sid);
  return {state,completedAt};
}

function codexTurnId(root,sid){
  if(codexEvidence(root,sid).state!=='completed')return;
  const dir=path.join(os.homedir(),'.codex');
  const t=codexRow(dir,'thread_history_1.sqlite','SELECT turn_id,status FROM thread_turns '+
    'WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',sid);
  return t?.status==='completed'?t.turn_id:undefined;
}

async function codexClosed(root,sid,host,savedMillis) {
  const {state,completedAt,t,turn}=codexEvidence(root,sid);
  const cutoff=Date.now()-300000;
  if(state!=='completed' || ![savedMillis,t.created_at_ms,t.updated_at_ms].every(Number.isSafeInteger) ||
     t.created_at_ms<=0 || t.created_at_ms>savedMillis || t.updated_at_ms<t.created_at_ms ||
     Math.max(savedMillis,completedAt,t.updated_at_ms)>=cutoff || turn.started_at*1000+999>savedMillis ||
     Math.abs(completedAt-savedMillis)>30000)return false;
  if(t.archived===1){
    const archived=t.archived_at*1000;
    return Number.isSafeInteger(t.archived_at) && archived+999<cutoff &&
      archived+999>=Math.max(savedMillis,completedAt,t.updated_at_ms);
  }
  if(t.archived!==0 || t.archived_at!==null || t.source!=='exec' || turn.total!==1 ||
     !Number.isSafeInteger(host?.pid) || host.pid<=0 || host.pid>2147483647 ||
     !Number.isSafeInteger(host.created) || host.created>t.created_at_ms || t.created_at_ms-host.created>120000 ||
     t.updated_at_ms>Math.max(savedMillis,completedAt+999))return false;
  // Reused/live PID or insufficient permissions are inconclusive.
  try {process.kill(host.pid,0);return false}
  catch(e){return e.code==='ESRCH'}
}

// The IDE sometimes omits rootConversationId. Consult only ownership fields,
// never conversation titles, previews or transcripts in the summaries DB.
function agyOwner(sid,requireIdle=false) {
  let found=false;
  for (const app of apps) {
    const file = path.join(appRoot(app),'conversation_summaries.db');
    if (!fs.existsSync(file)) continue;
    let db;
    try {
      if (!fs.lstatSync(file).isFile()) return false;
      const {DatabaseSync} = require('node:sqlite');
      db = new DatabaseSync(file,{readOnly:true, timeout:150});
      db.exec('PRAGMA query_only=ON');
      const extra = requireIdle ? ',status,not_fully_idle,killed'+
        (app==='antigravity-cli'?',coordinator,has_waiting_steps,spawner_conversation_id':'') : '';
      const rows = db.prepare('SELECT nesting_depth, parent_conversation_id, agent_name'+extra+' '+
        'FROM conversation_summaries WHERE conversation_id = ? COLLATE NOCASE').all(sid);
      found ||= rows.length>0;
      if (rows.some(r => Number(r.nesting_depth ?? 0) !== 0 ||
          present(r.parent_conversation_id) || present(r.agent_name))) return false;
      if(requireIdle && rows.some(r=>r.status!=='CASCADE_RUN_STATUS_IDLE' ||
         r.not_fully_idle || r.killed || r.coordinator || r.has_waiting_steps ||
         present(r.spawner_conversation_id)))return false;
    } catch { return false }
    finally { db?.close() }
  }
  return !requireIdle || found;
}

function agyIdle(sid) {
  return typeof sid==='string' && /^[-\w]{1,128}$/.test(sid) && agyOwner(sid,true);
}

function eligible(client,phase,e) {
  if (!Object.hasOwn(agents,client) || !['before','after'].includes(phase) || !e) return false;
  const ag = client === 'agy', sid = ag ? e.conversationId : e.session_id;
  if (typeof sid !== 'string' || !sid.trim() || sid.trim() !== sid || sid.length>256) return false;
  const child = ['subagentType','subagent_type','agent_id','parentSessionId',
    'parent_session_id','parent_conversation_id','parentConversationId','agent_name','agentName'];
  if ((present(e.agent_type) && e.agent_type !== 'main') || child.some(k=>present(e[k])) || e.is_subagent || e.isSubagent ||
      Number(e.nesting_depth ?? e.nestingDepth ?? 0) !== 0) return false;
  if (phase === 'after' && (e.stop_hook_active === true || (e.error && present(e.error)))) return false;
  if (!ag) return typeof e.cwd === 'string' && path.isAbsolute(e.cwd);
  if (!/^[-\w]{1,128}$/.test(sid)) return false;
  if (present(e.rootConversationId) && canonicalId(String(e.rootConversationId).trim()) !== canonicalId(sid)) return false;
  const roots = e.workspacePaths;
  if (!Array.isArray(roots) || roots.length !== 1 || typeof roots[0] !== 'string' ||
      !path.isAbsolute(roots[0])) return false;
  if (e.cwd && (typeof e.cwd !== 'string' || !samePath(e.cwd,roots[0]))) return false;
  if (phase === 'before' && e.invocationNum !== 0) return false;
  if (phase === 'after' && (e.fullyIdle !== true ||
      !/^(?:TERMINATION_REASON_)?(?:NO_TOOL_CALL|MODEL_STOP)$/i.test(String(e.terminationReason).trim()))) return false;
  return agyOwner(sid);
}

function transcriptTail(file,sid) {
  if (typeof file !== 'string' || !/^[-\w]{1,128}$/.test(sid)) return '';
  if (/^file:/i.test(file)) file = fileURLToPath(file);
  if (!path.isAbsolute(file) || file.split(/[\\/]/).some(s=>s==='.' || s==='..')) return '';
  const name = path.basename(file);
  if (!['transcript.jsonl','transcript_full.jsonl'].includes(name)) return '';
  // Check the declared path before touching it. A hook must not choose a
  // different account, network path, conversation, or linked file.
  if (!apps.some(a=>samePath(file,path.join(appRoot(a),'brain',sid,'.system_generated','logs',name)))) return '';
  if (!samePath(file,fs.realpathSync.native(file))) return '';
  const original = fs.lstatSync(file,{bigint:true});
  if (!original.isFile() || original.nlink !== 1n) return '';
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd,{bigint:true});
    if (stat.ino !== original.ino || stat.dev !== original.dev || !stat.isFile() ||
        !samePath(file,fs.realpathSync.native(file))) return '';
    const size = Number(stat.size), data = Buffer.alloc(Math.min(size,2*1024*1024));
    const start = size-data.length;
    if (fs.readSync(fd,data,0,data.length,start) !== data.length) return '';
    const first = start ? data.indexOf(10) : -1;
    return start && first < 0 ? '' : data.toString('utf8',first+1);
  } finally { fs.closeSync(fd) }
}

function visibleText(content) {
  const parts = Array.isArray(content) ? content : [content];
  return parts.map(p=>{
    if (typeof p === 'string') return p;
    if (p && !p.thought && !p.thinking && !p.hidden && typeof p.text === 'string' &&
        (p.type === undefined || ['text','output_text'].includes(p.type))) return p.text;
    return '';
  }).filter(Boolean).join('\n').trim();
}

function agyTurn(e,sid) {
  if (typeof sid !== 'string' || e?.conversationId !== sid) return {};
  let raw;
  try { raw = transcriptTail(e.transcriptPath,sid) } catch { return {} }
  if (!raw) return {};
  let turn = {};
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    let m;
    try { m = JSON.parse(row) } catch { turn = {}; continue }
    if (!m || typeof m.type !== 'string') continue;
    if (/(^|_)USER_INPUT$/i.test(m.type.trim())) {
      if (m.source !== undefined && !/(^|_)USER_EXPLICIT$/i.test(String(m.source).trim())) continue;
      const text = visibleText(m.content);
      const inner = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
      turn = {prompt:(inner ? inner[1] : text.split('<ADDITIONAL_METADATA>')[0]).trim()};
      if (/^\d+$/.test(String(m.step_index))) turn.step = String(m.step_index);
    } else if (m.type.trim()==='PLANNER_RESPONSE' && m.source==='MODEL') {
      delete turn.reply;
      if (m.status !== undefined && !/^DONE$/i.test(String(m.status).trim())) continue;
      if ([m.tool_calls,m.toolCalls,m.tool_call,m.toolCall].some(v=>Array.isArray(v) ? v.length>0 : present(v)) ||
          m.is_intermediate || m.isIntermediate || m.is_final===false || m.isFinal===false ||
          [m.channel,m.phase,m.finish_reason].some(v=>/^(analysis|commentary|intermediate|progress|tool_calls)$/i.test(v))) continue;
      const reply = visibleText(m.content);
      if (reply) turn.reply = reply;
    }
  }
  return turn;
}

// The fork evaluates capture rules locally, even when its server is down.
// Only the event envelope is needed for prompt/stop policy. Never give the
// checker prompt, reply, reasoning, tool output or transcript paths.
async function capture(p,client,phase,e,onScope) {
  if (p.nativePolicy !== true) return true;
  if (!Object.hasOwn(agents,client) || (!['before','after'].includes(phase) && !(client==='codex'&&phase==='end'))) return false;
  const ag = client==='agy', event = phase==='end'?'session-end':phase==='after' ? 'stop' : ag ? 'pre-invocation' : 'user-prompt-submit';
  const args = ['hook','--agent',agents[client],'--event',event,'--check-capture'];
  const input = ag ? {conversationId:e.conversationId, workspacePaths:e.workspacePaths, invocationNum:e.invocationNum}
    : {cwd:e.cwd, session_id:e.session_id};
  return new Promise(resolve=>{
    try {
      const child = execFile(p.exe,args,{cwd:p.root,windowsHide:true,timeout:1800,maxBuffer:65536,encoding:'utf8'},
        (err,out)=>{
          if (err) return resolve(false);
          try {
            const v = JSON.parse(out);
            const admitted=v.version===1 && v.admits_capture===true && v.policy_admits_capture===true &&
              v.event_admits_capture===true && v.disposition==='keep' && !v.external_capture &&
              ['active','inactive'].includes(v.policy_state) && v.server_profile===null && v.server_resolution==='install-default' &&
              ['server-derived','explicit'].includes(v.scope_resolution);
            if(admitted)onScope?.(v.scope);
            resolve(admitted);
          } catch { resolve(false) }
        });
      child.stdin.on('error',()=>resolve(false));
      child.stdin.end(JSON.stringify(input));
    } catch { resolve(false) }
  });
}

module.exports = {agyTurn,agyIdle,eligible,capture,codexParent,codexClosed,codexStatus,codexTurnId};
