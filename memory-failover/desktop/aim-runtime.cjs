'use strict';

// Native ai-memory 3.7.5. Never run a client in a repository, inherit its
// server selection, or send a token to a service discovered by port alone.
const fs = require('node:fs');
const { join, isAbsolute } = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');

const EXE = join(__dirname, 'aim-ai-memory.exe');
const EXE_SHA = '5ab938e67102ec64d93df1665a4b9eeb602484b2df34ee16e83a4b2ba8568a2e';
const VC_SHA = 'd5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066';
const SYSTEM = join(process.env.SystemRoot, 'System32');
const HOST = '127.0.0.1';
const WORKSPACE = 'afterpage';
const PROBE = 'mf-' + '0'.repeat(32);
const projectId = /^mf-[0-9a-f]{32}$/;
const notePath = /^notes\/ap-[0-9a-f]{32}\.md$/;
const offline = () => failure('ECONNREFUSED');
const denied = () => failure('EACCES', 403);

function failure(code, status) {
  const err = new Error('ai-memory ' + (status || code));
  err.code = code;
  if (status) err.status = status;
  return err;
}
function checkFile(file, digest) {
  if (!fs.lstatSync(file).isFile() ||
      createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== digest) {
    throw failure('EINTEGRITY', 403);
  }
}

function location(base) {
  if (!isAbsolute(base)) throw denied();
  return join(base, 'aim');
}

async function prepare(base, onProgress) {
  const dir = location(base);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of [base, dir, join(dir, 'data')]) {
    if (fs.existsSync(f) && !fs.lstatSync(f).isDirectory()) throw denied();
  }
  checkFile(EXE, EXE_SHA);
}

// Only make the bundled Python runtime visible to this process. No system
// installation, changes to PATH outside the child, or elevated privileges.
function environment(base, token) {
  let path = SYSTEM;
  if (!fs.existsSync(join(SYSTEM, 'vcruntime140.dll'))) {
    const py = join(base, 'hs', 'py', 'cpython-3.12.12-windows-x86_64-none');
    const runtime = join(py, 'vcruntime140.dll');
    if (!fs.existsSync(runtime)) throw failure('EVCRUNTIME');
    checkFile(runtime, VC_SHA);
    path += ';' + py;
  }
  const dir = location(base);
  return {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: path,
    HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, TEMP: dir, TMP: dir,
    AI_MEMORY_HOME: dir, AI_MEMORY_DATA_DIR: join(dir, 'data'),
    AI_MEMORY_AUTH_TOKEN: token, RUST_LOG: 'off', NO_PROXY: '*',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL'
  };
}

function validPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw denied();
}

// A client can outlive the server or run in another process. Verify the
// accepted TCP connection (both endpoints, plus the PID) before writing
// any HTTP bytes. Keep-alive reuses only connections verified for this owner.
function ownerAgent(port, pid) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2, timeout: 10000 });
  agent.createConnection = (_options, done) => {
    const socket = net.connect({ host: HOST, port });
    const fail = err => {
      socket.destroy();
      done(err);
    };
    socket.once('error', fail);
    socket.once('connect', async () => {
      socket.removeListener('error', fail);
      const ignore = () => {};
      socket.on('error', ignore);
      try {
        const peer = HOST + ':' + socket.localPort;
        const { stdout } = await promisify(execFile)(join(SYSTEM, 'netstat.exe'),
          ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 3500, maxBuffer: 4194304 });
        if (socket.destroyed) return fail(offline());
        const owned = stdout.split(/\r?\n/).some(row => {
          const col = row.trim().split(/\s+/);
          return col[0] === 'TCP' && col[1] === HOST + ':' + port &&
            col[2] === peer && Number(col[4]) === pid;
        });
        if (!owned) return fail(denied());
        socket.removeListener('error', ignore);
        done(null, socket);
      } catch {
        fail(denied());
      }
    });
  };
  return agent;
}

let active;
function connection(base, port) {
  validPort(port);
  const file = join(location(base), 'owner.json');
  let owner;
  try {
    if (!fs.lstatSync(file).isFile()) throw denied();
    owner = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw err.code === 'ENOENT' ? offline() : denied();
  }
  if (owner?.port !== port || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.token !== 'string' || !/^[a-f0-9]{64}$/.test(owner.token)) throw denied();
  if (active?.token !== owner.token || active.port !== port || active.pid !== owner.pid) {
    active?.agent.destroy();
    active = { ...owner, agent: ownerAgent(port, owner.pid) };
  }
  return active;
}

function request(server, method, project, fields) {
  if (typeof project !== 'string' || !projectId.test(project)) throw denied();
  const data = { workspace: WORKSPACE, project, ...fields };
  const post = method === 'write-page';
  const query = post ? '' : '?' + new URLSearchParams(data);
  const body = post ? JSON.stringify(data) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port: server.port, agent: server.agent,
      method: post ? 'POST' : 'GET', path: '/admin/' + method + query,
      headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(post ? 10000 : 6000)
    }, res => {
      const status = res.statusCode;
      if (status !== 200) {
        res.resume();
        if (status === 404 && !post) return resolve(null);
        return reject(failure('EHTTP', status));
      }
      let count = 0;
      const chunks = [];
      res.on('error', () => reject(failure('ECONNRESET')));
      res.on('data', data => {
        count += data.length;
        if (count > 12 * 1024 * 1024) return req.destroy(failure('E2BIG'));
        chunks.push(data);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(failure('EPROTO')); }
      });
    });
    req.on('error', err => reject(failure(err.code === 'ABORT_ERR' ? 'ETIMEDOUT' :
      (err.code || 'EIO'), err.status)));
    req.end(body);
  });
}

async function start(base, port) {
  validPort(port);
  await prepare(base);
  const dir = location(base);
  const token = randomBytes(32).toString('hex');
  const child = spawn(EXE, ['serve', '--transport', 'http', '--bind', HOST + ':' + port,
    '--no-watcher'], {
      cwd: __dirname, env: environment(base, token), windowsHide: true, stdio: 'ignore'
    });
  let failed;
  child.on('error', () => { failed = true; });
  const owner = { pid: child.pid, port, token };
  const agent = ownerAgent(port, child.pid);
  const deadline = Date.now() + 20000;
  try {
    while (Date.now() < deadline) {
      if (failed || child.exitCode !== null || child.signalCode !== null) throw offline();
      try {
        const list = await request({ ...owner, agent }, 'recent', PROBE, { limit: 1 });
        if (list !== null && !Array.isArray(list)) throw failure('EPROTO');
        const tmp = join(dir, 'owner-' + randomBytes(12).toString('hex') + '.tmp');
        fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, join(dir, 'owner.json'));
        return child;
      } catch (err) {
        if (err.code !== 'ECONNREFUSED' && err.code !== 'ECONNRESET') throw err;
        await sleep(150);
      }
    }
    throw failure('ETIMEDOUT');
  } catch (err) {
    if (child.pid && child.exitCode === null) child.kill();
    throw err;
  } finally {
    agent.destroy();
  }
}

async function recent(base, port, project, limit = 20) {
  if (!Number.isInteger(limit) || limit <= 0) throw failure('EINVAL');
  const pages = await request(connection(base, port), 'recent', project, { limit: Math.min(limit, 100) });
  if (pages === null) return [];
  if (!Array.isArray(pages)) throw failure('EPROTO');
  return pages.filter(page => notePath.test(page.path));
}

async function read(base, port, project, path) {
  if (typeof path !== 'string' || !notePath.test(path)) throw denied();
  const page = await request(connection(base, port), 'read-page', project, { path });
  if (page === null) return null;
  if (page.workspace !== WORKSPACE || page.project !== project || page.path !== path ||
      typeof page.body !== 'string') throw failure('EPROTO');
  return page;
}

async function write(base, port, project, path, body) {
  if (typeof path !== 'string' || !notePath.test(path)) throw denied();
  if (typeof body !== 'string' || !body.trim()) throw failure('EINVAL');
  const page = await request(connection(base, port), 'write-page', project,
    { path, body, tier: 'episodic' });
  if (page?.path !== path) throw failure('EPROTO');
  return page;
}

module.exports = { ownerAgent, prepare, start, recent, read, write };
