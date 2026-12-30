"""Windows user-level maintenance. Do not print stderr from service processes."""
import argparse
import contextlib
import datetime as dt
import http.client
import json
import msvcrt
import os
from pathlib import Path
import queue
import shutil
import subprocess as sp
import sys
import threading
import time
import winreg

for stream in (sys.stdout,sys.stderr):
    if stream is not None:
        stream.reconfigure(encoding='utf-8',line_buffering=True)

HOME = Path.home()
BASE = HOME / '.memory-failover'
PY = BASE / 'env/Scripts/python.exe'
PYW = PY.with_name('pythonw.exe')
NODE = (HOME / '.local/bin/node.exe').resolve()
TOOL = HOME / '.local/bin/memory-failover.cmd'
RUN = r'Software\Microsoft\Windows\CurrentVersion\Run'
ENTRY = 'MemoryFailover'
WATCH = f'"{PYW}" -I -B "{BASE / "manage.py"}" watch'
CLI = f'@echo off\r\n"{PY}" -I -B "{BASE / "manage.py"}" %*\r\n'.encode('ascii')
EXE = BASE / 'memory.cjs'
STAMP = BASE / 'watch-state.json'
STOP = BASE / 'disabled'
ID = 'fbikghfbmplifnpecnpimknacgphccme'
VENDORS = {'Chrome': r'Google\Chrome', 'Edge': r'Microsoft\Edge'}

def read(f):
    return json.loads(f.read_text(encoding='utf-8-sig'))

def command(*args, timeout=120, silent=False):
    return sp.run(list(map(str, args)), cwd=BASE, creationflags=sp.CREATE_NO_WINDOW,
                  timeout=timeout, stdout=sp.DEVNULL if silent else None, stderr=sp.DEVNULL).returncode

def daemon(arg, silent=False):
    return command(PY, '-I', '-B', BASE/'daemon.py', arg, timeout=380, silent=silent)

def healthy():
    c = http.client.HTTPConnection('127.0.0.1',19077,timeout=3)
    try:
        c.request('GET','/v1/default/banks?limit=1',headers={'Authorization':'Bearer '+(BASE/'api.key').read_text().strip()})
        r=c.getresponse()
        return r.status == 200 and isinstance(json.loads(r.read())['banks'],list)
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        c.close()

def pending():
    return list((BASE/'data').glob('*/queue/*.json'))

def watch():
    with (BASE/'watch.lock').open('ab') as lock:
        try:
            msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        except OSError:
            return 0
        last=0
        while not STOP.exists():
            report={'pid':os.getpid(),'updated':int(time.time())}
            try:
                if time.monotonic()-last>300 or not last:
                    if daemon('status',True):
                        report['start']=daemon('start',True)
                    if not STOP.exists():
                        report['sweep']=command(NODE,EXE,'sweep',silent=True,timeout=90)
                    last=time.monotonic()
                if not STOP.exists() and pending():
                    report['drain']=command(NODE,EXE,'drain',silent=True,timeout=240)
                    if pending() and not STOP.exists():
                        time.sleep(4)
                        if not STOP.exists():
                            report['confirm']=command(NODE,EXE,'drain',silent=True,timeout=240)
                report['queued']=len(pending())
            except Exception as exc:
                report['error']=type(exc).__name__
            tmp=STAMP.with_suffix('.new')
            tmp.write_text(json.dumps(report),encoding='ascii')
            tmp.replace(STAMP)
            for _ in range(30):
                if STOP.exists():
                    return 0
                time.sleep(2)
    return 0

def run_value():
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER,RUN) as key:
        try:
            return winreg.QueryValueEx(key,ENTRY)[0]
        except FileNotFoundError:
            return None

def host_path(browser):
    return r'Software\%s\NativeMessagingHosts\local.memory_failover'%VENDORS[browser]

def host(browser):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,host_path(browser)) as key:
            return winreg.QueryValueEx(key,'')[0]
    except FileNotFoundError:
        return None

def expected(browser):
    return str(Path(os.environ['LOCALAPPDATA'])/'MemoryFailover'/(browser+'-'+ID)/'local.memory_failover.json')

def start():
    if run_value() not in (None,WATCH) or (TOOL.exists() and TOOL.read_bytes()!=CLI):
        raise ValueError('startup conflict')
    if not TOOL.exists():
        with TOOL.open('xb') as f:
            f.write(CLI)
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER,RUN,0,winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key,ENTRY,0,winreg.REG_SZ,WATCH)
    STOP.unlink(missing_ok=True)
    sp.Popen([str(PYW),'-I','-B',str(BASE/'manage.py'),'watch'],cwd=BASE,
             stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL,
             creationflags=sp.CREATE_NO_WINDOW|sp.CREATE_NEW_PROCESS_GROUP)
    return 0

def rollback():
    if run_value() not in (None,WATCH) or (TOOL.exists() and TOOL.read_bytes()!=CLI):
        raise ValueError('startup edited')
    if any(host(b) not in (None,expected(b)) for b in VENDORS):
        raise ValueError('native host edited')
    stamp=read(BASE/'local.json')['stamp']
    if command(NODE,BASE/'deploy.cjs','rollback',stamp):
        print('客户端文件有后续编辑或原始备份校验异常，已保留现场。')
        return 1
    STOP.touch()
    if run_value()==WATCH:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,RUN,0,winreg.KEY_SET_VALUE) as k:
            winreg.DeleteValue(k,ENTRY)
    for browser in VENDORS:
        if host(browser)==expected(browser):
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,host_path(browser),0,winreg.KEY_SET_VALUE) as k:
                winreg.DeleteValue(k,'')
    if TOOL.exists() and TOOL.read_bytes()==CLI:
        TOOL.unlink()
    print('已恢复 Hook，停用启动项和 Native Messaging。保留配置备份、数据库、队列和运行文件。')
    return daemon('stop')

def trust(cwd):
    exe=shutil.which('codex.exe')
    if not exe:
        return '未发现 CLI'
    q=queue.Queue()
    proc=sp.Popen([exe,'app-server','--stdio'],cwd=cwd,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL,
                  creationflags=sp.CREATE_NO_WINDOW,text=True,encoding='utf8',errors='replace')
    def receive():
        for line in proc.stdout:
            with contextlib.suppress(ValueError):
                q.put(json.loads(line))
    def rpc(method,params,i=None):
        msg={'method':method,'params':params}
        if i is not None:
            msg['id']=i
        proc.stdin.write(json.dumps(msg)+'\n')
        proc.stdin.flush()
        if i is not None:
            while True:
                result=q.get(timeout=15)
                if result.get('id')==i:
                    return result['result']
    try:
        threading.Thread(target=receive,daemon=True).start()
        rpc('initialize',{'clientInfo':{'name':'mf_doctor','title':'Memory doctor','version':'1.0'},'capabilities':{'experimentalApi':True}},1)
        rpc('initialized',{})
        data=rpc('hooks/list',{'cwds':[str(cwd)]},2)['data']
        return [(h['eventName'],h['enabled'],h['trustStatus']) for entry in data for h in entry['hooks']
                if 'memory.cjs' in json.dumps(h)]
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=4)
        except sp.TimeoutExpired:
            proc.terminate()

def usage():
    def size(path):
        if path.is_file():
            return path.stat().st_size
        return sum(x.stat().st_size for x in path.rglob('*') if x.is_file() and not x.is_symlink())
    ai=Path(os.environ['LOCALAPPDATA'])/'ai-memory'
    for name,directory,parts in [
        ('ai-memory',ai,['db','wiki','wiki/.git','models','raw','logs','webview2','hook-spool']),
        ('Hindsight 和桥接',BASE,['pg0','pg0-bin','env','cache','backups','data'])]:
        print(name,round(size(directory)/1048576,2),'MiB')
        for part in parts:
            print(' ',part,round(size(directory/part)/1048576,2),'MiB')
    print('Markdown MiB',round(sum(p.stat().st_size for p in (ai/'wiki').rglob('*.md'))/1048576,2))
    print('待处理',len(pending()),'项',sum(x.stat().st_size for x in pending()),'B')
    return 0

def main():
    ap=argparse.ArgumentParser(description='Windows 双写维护工具')
    ap.add_argument('action',nargs='?',default='status',choices=['start','watch','status','doctor','retry','test','storage','backup','rollback'])
    action=ap.parse_args().action
    if action=='watch':
        return watch()
    if action=='start':
        return start()
    if action=='storage':
        return usage()
    if action=='backup':
        return daemon('backup')
    if action=='rollback':
        return rollback()
    project=Path(read(BASE/'projects.json')[0]['root'])
    source=project/'memory-failover'
    if action=='test':
        return command(NODE,'--test',*(source/s for s in ['test.cjs','smoke.cjs','windows.test.cjs','handoff.test.cjs','deploy.test.cjs','browser/browser.test.cjs']))
    if action=='retry':
        return command(NODE,EXE,'retry',timeout=600)
    print('备用库认证读取',healthy(),'待处理',len(pending()),'冲突',sum(bool(read(f).get('conflict')) for f in pending()),flush=True)
    if STAMP.exists():
        state=read(STAMP)
        print('最近后台检查',dt.datetime.fromtimestamp(state['updated']).isoformat(),state.get('error',''),flush=True)
    if action=='doctor':
        print('登录启动',run_value()==WATCH,'Native Messaging',{b:host(b)==expected(b) for b in VENDORS})
        for name in ['windows.cjs','handoff.cjs','memory.cjs','daemon.py','deploy.cjs','manage.py']:
            print(name,'源码一致', (source/name).read_bytes()==(BASE/name).read_bytes())
        for name,file in [('Codex',HOME/'.codex/config.toml'),('AGY',HOME/'.gemini/config/mcp_config.json'),('Gemini',HOME/'.gemini/settings.json')]:
            print(name,'ai-memory MCP 条目',file.exists() and 'ai-memory' in file.read_text(encoding='utf-8-sig'))
        try:
            print('Codex Hook 授权',trust(project))
        except Exception as exc:
            print('Codex 授权未确认',type(exc).__name__)
        daemon('status')
        return command(NODE,EXE,'audit',timeout=600)
    return command(NODE,EXE,'verify',timeout=600)

if __name__=='__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print('维护未完成',type(exc).__name__,file=sys.stderr)
        sys.exit(1)
