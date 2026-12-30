'use strict';
// User-level hooks only. Installing a command never grants client trust.
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {isDeepStrictEqual: equal} = require('node:util');
const {clients, commandFor} = require('./memory.cjs');
const sha = b => b === null ? null : createHash('sha256').update(b).digest('hex');
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const json = x => Buffer.from(JSON.stringify(x, null, 2) + '\n');

class Conflict extends Error {}
function check(ok) { if (!ok) throw new Conflict(); }

// Never traverse a link/junction, hard-linked configuration or network path.
// The journal never supplies an absolute path to modify.
function profile(dir) {
  check(path.isAbsolute(dir) && (process.platform !== 'win32' || /^[a-z]:\\/i.test(dir)));
  const parent = path.dirname(dir);
  if (parent === dir) return true;
  if (!profile(parent)) return false;
  const s = fs.lstatSync(dir, {throwIfNoEntry:false});
  if (!s) return false;
  check(s.isDirectory() && !s.isSymbolicLink());
  return true;
}

function read(file) {
  const s = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!s) return null;
  check(s.isFile() && s.nlink === 1 && s.size < 8 * 1024 * 1024);
  return fs.readFileSync(file);
}

function replace(file, before, after) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    if (after !== null) {
      fs.writeFileSync(tmp, after, {flag:'wx', mode:0o600, flush:true});
      check(sha(read(tmp)) === sha(after));
    }
    check(sha(read(file)) === sha(before));
    if (after === null) fs.unlinkSync(file);
    else fs.renameSync(tmp, file);
    check(sha(read(file)) === sha(after));
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

// Do not rewrite JSONC, ambiguous duplicate keys or values which cannot be
// represented losslessly by JSON.stringify. Restore original bytes on uninstall.
function parse(bytes) {
  if (bytes === null) return {};
  const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  let keys = 0;
  const obj = JSON.parse(text, (_, value, context) => {
    if (typeof value === 'number') check(context.source === JSON.stringify(value));
    if (object(value)) keys += Object.keys(value).length;
    return value;
  });
  check(object(obj) && (text.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g) || []).length === keys);
  return obj;
}

function entries(id) {
  const node = process.execPath, script = path.join(__dirname, 'engine.cjs');
  // Disallow PowerShell smart quotes and cmd environment expansion. cmd /c
  // strips its first pair of quotes unless a command token precedes them.
  for (const p of [node,script]) check(!/[\u0000-\u001f\u2018-\u201f"%!\x60$]/u.test(p));
  return ['before','after'].map((phase, i) => {
    const command = id === 'agy'
      ? '@"' + node + '" "' + script + '" hook agy ' + phase
      : commandFor(id,phase,true,node,script);
    const item = {type:'command', command, timeout:id === 'gemini' ? 30000 : 30};
    if (id === 'gemini') item.name = 'afterpage-' + phase;
    return [clients[id][i+1], id === 'agy' ? item : {hooks:[item]}];
  });
}

function conflict(id, data, file) {
  const config = id === 'agy' ? data : data.hooks;
  if (id === 'agy' && Object.hasOwn(data,'afterpage')) return true;
  if (id === 'gemini' && data.hooksConfig?.enabled === false) return true;
  const competing = /ai[-_]memory|hindsight|memory-failover|afterpage-|engine\.cjs(?:\\?["'])?\s+hook\b/i;
  if (config && competing.test(JSON.stringify(config))) return true;
  if (id === 'codex') {
    const toml = read(path.join(path.dirname(file),'config.toml'))?.toString('utf8') || '';
    // Inline client hooks and hooks.json both run. Never edit config.toml.
    if (/\bcommand(?:_windows|Windows)?\s*=[^\n]*(?:ai[-_]memory[^\n]*\bhook\b|hindsight|memory-failover|engine\.cjs)/i.test(toml)) return true;
  }
  return false;
}

function add(id, raw, wanted) {
  const data = parse(raw);
  const hooks = id === 'agy' ? 'afterpage' : 'hooks';
  if (!Object.hasOwn(data,hooks)) data[hooks] = {};
  check(object(data[hooks]));
  for (const [key,entry] of wanted) {
    if (!Object.hasOwn(data[hooks],key)) data[hooks][key] = [];
    check(Array.isArray(data[hooks][key]));
    data[hooks][key].push(entry);
  }
  return json(data);
}

function strip(id, raw, wanted, original) {
  const data = parse(raw), scope = id === 'agy' ? 'afterpage' : 'hooks';
  const prior = parse(original)[scope];
  const list = data[scope];
  if (list === undefined) return {count:0};
  check(object(list));
  let count = 0;
  for (const [key,entry] of wanted) {
    if (!Object.hasOwn(list,key)) continue;
    const a = list[key];
    check(Array.isArray(a));
    const matches = a.filter(x => equal(x,entry));
    check(matches.length <= 1);
    if (!matches.length) continue;
    count++;
    a.splice(a.indexOf(matches[0]),1);
    if (a.length === 0 && !Object.hasOwn(prior || {},key)) delete list[key];
  }
  if (!Object.keys(list).length && prior === undefined) delete data[scope];
  // A user-edited command is theirs. Never guess at ownership from a suffix.
  check(!JSON.stringify(data[scope] || {}).match(/engine\.cjs(?:\\?["'])?\s+hook\s+(?:codex|agy|gemini)\b/i));
  return {count, bytes:json(data)};
}

function update(base, id, installing) {
  const file = clients[id][0], dir = path.dirname(file);
  const state = path.join(base,'client-' + id + '.json');
  check(dir !== path.parse(dir).root);
  const previous = read(state);
  if (!previous && !installing) return 'absent';
  if (!profile(dir)) {
    const parent = path.dirname(dir);
    if (previous || id !== 'agy' || !profile(parent) ||
        !['antigravity','antigravity-ide','antigravity-cli'].some(n => profile(path.join(parent,n))))
      return previous ? 'conflict' : 'absent';
    fs.mkdirSync(dir, {mode:0o700});
    check(profile(dir));
  }
  const raw = read(file);
  // Gemini CLI shares ~/.gemini with Antigravity. Never create settings.json
  // from the mere presence of another Google application.
  if (id === 'gemini' && !raw && !previous) return 'absent';
  const wanted = entries(id);
  const backup = digest => path.join(base, 'client-' + id + '-' + digest + '.bak');
  function saveBackup(bytes) {
    if (bytes === null) return;
    const f = backup(sha(bytes));
    if (!read(f)) replace(f,null,bytes);
    check(sha(read(f)) === sha(bytes));
  }
  if (previous) {
    const mark = parse(previous);
    check(mark.path === sha(file) && mark.owner === sha(json(wanted)));
    check(mark.before === null || /^[a-f0-9]{64}$/.test(mark.before));
    const original = mark.before === null ? null : read(backup(mark.before));
    check(sha(original) === mark.before && sha(add(id,original,wanted)) === mark.after);
    if (!installing) {
      if (sha(raw) === mark.after) {
        replace(file,raw,original);
      } else if (sha(raw) !== mark.before) {
        const kept = strip(id,raw,wanted,original);
        if (kept.count) {
          saveBackup(raw);
          replace(file,raw,kept.bytes);
        }
      }
      replace(state,previous,null);
      return 'removed';
    }
    check(!conflict(id,parse(original),file));
    if (sha(raw) === mark.after) {
      if (mark.pending) replace(state,previous,json({...mark,pending:false}));
      return 'installed';
    }
    // Process stopped after journaling and before publishing the config.
    if (sha(raw) === mark.before) {
      // A later manual opt-out can also restore the original bytes. Only
      // replay a journal which never acknowledged the initial publication.
      check(mark.pending === true);
      replace(file,raw,add(id,original,wanted));
      replace(state,previous,json({...mark,pending:false}));
      return 'installed';
    }
    const current = strip(id,raw,wanted,original);
    check(current.count === 2 && !conflict(id,parse(current.bytes),file));
    return 'installed';
  }

  check(!conflict(id,parse(raw),file));
  const next = add(id,raw,wanted);
  const mark = {pending:true,path:sha(file),owner:sha(json(wanted)),before:sha(raw),after:sha(next)};
  saveBackup(raw);
  replace(state,null,json(mark));
  replace(file,raw,next);
  replace(state,json(mark),json({...mark,pending:false}));
  return 'installed';
}

function apply(base, installing) {
  const result = {};
  for (const id of ['codex','agy','gemini']) {
    try {
      if (!profile(base)) {
        if (!installing) { result[id]='absent'; continue; }
        fs.mkdirSync(base,{recursive:true,mode:0o700});
        check(profile(base));
      }
      result[id] = update(base,id,installing);
    } catch (e) {
      result[id] = e instanceof Conflict || e instanceof SyntaxError || e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
        ? 'conflict' : 'error';
    }
  }
  return result;
}

module.exports = {install:base=>apply(base,true), remove:base=>apply(base,false)};
