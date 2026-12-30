'use strict';

// The embedded interpreter and packages are private to this user's Afterpage.
// No shell, Python on PATH, per-user Python registration or global pip index.
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {setTimeout: wait} = require('node:timers/promises');

const wheelUrl = 'https://files.pythonhosted.org/packages/f2/a8/e8761c8414a880d70223723946576069e042765475f73b4436d78b865dba/uv-0.9.30-py3-none-win_amd64.whl';
const wheelHash = '88a2190810684830a1ba4bb1cf8fb06b0308988a1589559404259d295260891c';
const uvHash = '4ababeeF840290ae27e56c41a45813189497bf8ab20ac56bb44160a0bddbac17'.toLowerCase();
const lock = path.join(__dirname, 'hs-requirements.txt');
const worker = path.join(__dirname, 'hs-worker.py');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function locations(base) {
  if (!path.isAbsolute(base)) throw Error('Hindsight 需要绝对路径');
  const home = path.join(base,'hs');
  const py = path.join(home,'py','cpython-3.12.12-windows-x86_64-none');
  const system = path.join(process.env.SystemRoot,'System32');
  const env = {};
  for (const k of ['SystemRoot','SystemDrive','ComSpec','USERNAME','ProgramData','ProgramFiles'])
    if (process.env[k]) env[k] = process.env[k];
  Object.assign(env, {
    USERPROFILE:home, HOME:home, APPDATA:home, LOCALAPPDATA:home,
    PATH:[py,system,process.env.SystemRoot].join(';'),
    TEMP:path.join(home,'tmp'), TMP:path.join(home,'tmp'),
    UV_NO_CONFIG:'1', UV_PYTHON_INSTALL_DIR:path.join(home,'py'),
    UV_PYTHON_BIN_DIR:path.join(home,'bin'), UV_CACHE_DIR:path.join(home,'cache'),
    UV_HTTP_TIMEOUT:'125', UV_HTTP_RETRIES:'4', UV_CONCURRENT_DOWNLOADS:'6',
    UV_PYTHON_PREFERENCE:'only-managed', UV_NO_PROGRESS:'1',
    UV_NATIVE_TLS:'1', UV_LINK_MODE:'hardlink',
    PG0_HOME:path.join(home,'data'), PG0_INSTALLATION_DIR:path.join(home,'pgsql'),
    NO_PROXY:'*', PYTHON_DOTENV_DISABLED:'1', HF_HUB_OFFLINE:'1',
    LITELLM_LOCAL_MODEL_COST_MAP:'True', OTEL_SDK_DISABLED:'true',
    TOKENIZERS_PARALLELISM:'false', OPENBLAS_NUM_THREADS:'1',
  });
  return {
    home, env, system, py:path.join(py,'python.exe'), uv:path.join(home,'uv.exe'),
    venv:path.join(home,'env'), python:path.join(home,'env','Scripts','python.exe'),
    marker:path.join(home,'ready.sha256')
  };
}

function run(loc, exe, args, label, timeout = 1200000) {
  return new Promise((resolve,reject) => {
    const proc = spawn(exe,args,{cwd:loc.home,env:loc.env,windowsHide:true,stdio:'ignore',timeout});
    proc.on('error',err => reject(Error(label+'失败 ('+err.code+')')));
    proc.on('close',code => code === 0 ? resolve() : reject(Error(label+'失败 ('+(code ?? '超时')+')')));
  });
}

async function manager(loc) {
  if (fs.existsSync(loc.uv) && sha(fs.readFileSync(loc.uv)) === uvHash) return;
  const staging = fs.mkdtempSync(path.join(loc.home,'uv-'));
  const wheel = path.join(staging,'uv.whl');
  const exe = path.join(staging,'uv.exe');
  try {
    for (let i=0; ; i++) {
      try {
        const rsp = await fetch(wheelUrl,{redirect:'error',signal:AbortSignal.timeout(180000)});
        if (!rsp.ok) throw Error('HTTP '+rsp.status);
        const buf = Buffer.from(await rsp.arrayBuffer());
        if (buf.length !== 23432208 || sha(buf) !== wheelHash) throw Error('SHA-256');
        fs.writeFileSync(wheel,buf,{flag:'wx'});
        break;
      } catch {
        if (i === 2) throw Error('无法从 PyPI 获取校验通过的 uv 0.9.30');
        await wait(1000*(i+1));
      }
    }
    await run(loc,path.join(loc.system,'tar.exe'),['-xf',wheel,'-C',staging,'--strip-components','2',
      'uv-0.9.30.data/scripts/uv.exe'],'解压 uv',60000);
    if (sha(fs.readFileSync(exe)) !== uvHash) throw Error('uv 校验失败');
    fs.renameSync(exe,loc.uv);
  } finally {
    fs.rmSync(staging,{recursive:true,force:true});
  }
}

async function prepare(base,onProgress = () => {}) {
  const loc = locations(base);
  const signature = sha(fs.readFileSync(lock));
  if (fs.existsSync(loc.marker) && fs.readFileSync(loc.marker,'utf8') === signature &&
      fs.existsSync(loc.py) && fs.existsSync(loc.python) &&
      fs.existsSync(path.join(loc.venv,'Lib','site-packages','pg0','bin','pg0.exe'))) return;
  fs.mkdirSync(loc.env.TEMP,{recursive:true});
  onProgress('准备 Hindsight 运行环境，首次下载约 337 MB');
  await manager(loc);
  onProgress('安装续页专用 Python 3.12.12');
  await run(loc,loc.uv,['python','install','--no-bin','--no-registry','3.12.12'],'获取独立 Python');
  if (!fs.existsSync(loc.python)) {
    await run(loc,loc.uv,['venv','--no-python-downloads','--python',loc.py,loc.venv],'初始化 Hindsight 环境');
  }
  onProgress('下载并校验 Hindsight、PostgreSQL 和本地检索依赖');
  await run(loc,loc.uv,['pip','install','--python',loc.python,'--no-python-downloads','--only-binary=:all:',
    '--require-hashes','--no-deps','--no-index','-r',lock],'安装 Hindsight 依赖');
  await run(loc,loc.python,['-I','-B','-X','utf8',worker,'check'],'验证 Hindsight 运行环境',180000);
  const tmp = loc.marker+'.'+randomUUID();
  fs.writeFileSync(tmp,signature,{flag:'wx'});
  fs.renameSync(tmp,loc.marker);
}

function start(base,port) {
  const loc = locations(base);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Hindsight 端口无效');
  const child = spawn(loc.python,['-I','-B','-X','utf8',worker,String(port)],{
    cwd:loc.home,env:loc.env,windowsHide:true,stdio:['pipe','ignore','ignore']
  });
  const closed = new Promise(resolve => {
    child.once('error',resolve);
    child.once('close',resolve);
  });
  child.stdin.on('error',()=>{});
  let stopping;
  return {child,stop() {
    if (!stopping) {
      child.stdin.end();
      stopping = closed;
    }
    return stopping;
  }};
}

module.exports = {prepare,start};
