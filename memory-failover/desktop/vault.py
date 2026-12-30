"""Offline recovery sidecar embedded in the Rust desktop executable.

Only the packaged CLI tools create snapshots. The bridge, live databases and
client configuration are never recovery targets. All user input is an opaque ID.
"""
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess as sp
import sys
import tarfile
import time

import win32api
import win32crypt
import win32file
import win32job
import win32process
import win32event

ROOT = Path.home() / ".memory-failover"
STORE = ROOT / "backups"
LOCAL = Path(os.environ["LOCALAPPDATA"])
PG = "Hindsight"
AM = "ai-memory"
DUMP = re.compile(r"hindsight-\d{8}-\d{6}-\d{6}\.dump")
SNAP = re.compile(r"ai-memory-\d{8}-\d{6}-[a-f0-9]{12}\.tar\.gz")
LEGACY = re.compile(r"native-sort-\d{8}-\d{4}")
SECRET_SCOPE = b"memory-failover/desktop/backup/v1"
CLEAN = {key: os.environ[key] for key in (
    "SystemRoot", "SystemDrive", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA",
    "USERPROFILE", "USERNAME", "ProgramData", "ProgramFiles", "ComSpec",
) if key in os.environ}
CLEAN.update(PATH=str(Path(os.environ["SystemRoot"]) / "System32"), NO_PROXY="*",
             PYTHON_DOTENV_DISABLED="1", HF_HUB_OFFLINE="1", OTEL_SDK_DISABLED="true")


class Problem(Exception):
    pass


def check(condition, reason="目录或归档未通过安全检查"):
    if not condition:
        raise Problem(reason)


def safe(path):
    """Reject junctions, links, hard-linked files and redirection of parents."""
    check(path.is_absolute() and path.resolve(strict=True) == path)
    st = path.lstat()
    check(not (st.st_file_attributes & 1024))
    check(path.is_dir() or (path.is_file() and st.st_nlink == 1))
    return path


def locked(path):
    # Prevent replacement between digest verification and pg_restore.
    safe(path)
    handle = win32file.CreateFile(str(path), 0x80000000, 1, None, 3, 128, None)
    return os.fdopen(msvcrt.open_osfhandle(handle.Detach(), os.O_RDONLY | os.O_BINARY), "rb")


def sha(stream):
    stream.seek(0)
    value = hashlib.file_digest(stream, "sha256").hexdigest()
    stream.seek(0)
    return value


def run(args, cwd=ROOT, env=CLEAN, capture=False, timeout=900):
    child = sp.run(args, cwd=cwd, env=env, stdin=sp.DEVNULL,
                   stdout=sp.PIPE if capture else sp.DEVNULL, stderr=sp.DEVNULL,
                   creationflags=sp.CREATE_NO_WINDOW, timeout=timeout, check=True)
    return child.stdout


def seal(path, info):
    tmp = path.with_name(path.name + "." + secrets.token_hex(6) + ".pending")
    blob = win32crypt.CryptProtectData(json.dumps(info).encode(), None, SECRET_SCOPE, None, None, 1)
    with tmp.open("xb") as fp:
        fp.write(blob)
        fp.flush()
        os.fsync(fp.fileno())
    tmp.rename(path)


def receipt(path):
    return path.with_name(path.name + ".dpapi")


def certify(path):
    with locked(path) as fp:
        digest = sha(fp)
        seal(receipt(path), {"name": path.name, "size": path.stat().st_size, "sha256": digest})


def baseline(path):
    try:
        if path.name == "native-snapshot.tar.gz":
            info = json.loads(safe(path.parent / "snapshot.json").read_bytes())
            recorded = json.loads(safe(path.parent / "deployment-sha256.json").read_bytes())
            check(recorded.get(path.name) == info["sha256"])
            check(info["bytes"] == path.stat().st_size)
        else:
            side = safe(receipt(path))
            check(side.stat().st_size < 8192)
            info = json.loads(win32crypt.CryptUnprotectData(
                side.read_bytes(), SECRET_SCOPE, None, None, 1)[1])
            check(info["name"] == path.name and info["size"] == path.stat().st_size)
        check(re.fullmatch(r"[a-f0-9]{64}", info["sha256"]))
        return info["sha256"]
    except Exception:
        # A present but unusable receipt is never silently downgraded to an old dump.
        return None


def key(path):
    return hashlib.sha256(path.relative_to(STORE).as_posix().encode()).hexdigest()[:32]


def inventory():
    safe(ROOT)
    # Listing is read-only, including before the first completed backup.
    # lstat keeps a dangling link distinguishable from a missing directory.
    try:
        STORE.lstat()
    except FileNotFoundError:
        return {}
    safe(STORE)
    check(STORE.is_dir(), "备份位置应为文件夹，请检查同名文件")
    result = {}
    for entry in STORE.iterdir():
        if DUMP.fullmatch(entry.name):
            path, source = entry, PG
        elif SNAP.fullmatch(entry.name):
            path, source = entry, AM
        elif LEGACY.fullmatch(entry.name):
            path, source = entry / "native-snapshot.tar.gz", AM
        else:
            continue
        try:
            safe(entry)
            st = safe(path).stat()
            check(path.is_file() and st.st_size > 0)
        except (Problem, OSError):
            continue
        digest = baseline(path)
        item = dict(id=key(path), source=source, time=st.st_mtime_ns // 1000000,
                    name=path.name, size=st.st_size, trusted=bool(digest), restorable=bool(digest))
        result[item["id"]] = (path, item, digest)
    return result


def snapshot(source):
    if source == PG:
        # The installed daemon uses pg_dump and validates its archive online.
        data = json.loads(run([sys.executable, "-I", "-B", "-X", "utf8",
                               safe(ROOT / "daemon.py"), "backup"], capture=True))
        check(data["status"] == "verified" and DUMP.fullmatch(data["file"]))
        path = safe(STORE / data["file"])
        check(path.stat().st_size == data["bytes"])
    else:
        tool = safe(LOCAL / "Programs/ai-memory/ai-memory.exe")
        db = safe(LOCAL / "ai-memory")
        name = "ai-memory-" + time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(6)
        path = STORE / (name + ".tar.gz")
        partial = STORE / (name + ".pending")
        check(not partial.exists() and not partial.is_symlink())
        run([tool, "--data-dir", db, "--config", safe(db / "config.toml"), "backup", "--to", partial])
        with locked(partial) as fp:
            check(fp.read(2) == b"\x1f\x8b")
        partial.rename(path)
    certify(path)
    return key(path)


def make_pair():
    ids, failed = [], []
    for source in [PG, AM]:
        try:
            ids.append(snapshot(source))
        except Exception:
            failed.append(source)
    check(ids, "两库快照均未完成。请检查服务、备份锁和剩余空间")
    message = ("已生成两库独立快照，已记录 SHA-256" if not failed else
               f"{failed[0]} 快照未完成，请检查服务和磁盘。另一库快照已保留")
    return {"ids": ids, "message": message, "failed": failed}


def pg_bin():
    meta = safe(ROOT / "pg0/instances/memory-failover/instance.json")
    version = json.loads(meta.read_bytes())["version"]
    check(re.fullmatch(r"\d+\.\d+\.\d+", version))
    return safe(ROOT / "pg0-bin" / version / "bin")


def extract_native(fp, dest=None):
    """Whitelist only data. Do not install config, Git objects, links or hooks."""
    database = False
    pages = 0
    with tarfile.open(fileobj=fp, mode="r|gz", bufsize=1024*1024) as tar:
        for item in tar:
            name = item.name
            if not item.isfile():
                check(item.isdir())
                continue
            if name == "db/memory.sqlite":
                check(not database)
                database = True
            elif name.startswith("wiki/") and ".git" not in name.split("/") and name.endswith(".md"):
                pages += 1
            else:
                continue
            parts = name.split("/")
            check(all(p and p.rstrip(" .") == p and not Path(p).is_reserved()
                      and not any(c in p for c in "\\:") for p in parts))
            if dest:
                target = dest.joinpath(*parts)
                check(target.resolve().is_relative_to(dest))
                target.parent.mkdir(exist_ok=True, parents=True)
                safe(target.parent)
                with tar.extractfile(item) as raw, target.open("xb") as out:
                    shutil.copyfileobj(raw, out, 1024 * 1024)
    check(database, "快照未包含主库数据库")
    if dest:
        db = safe(dest / "db/memory.sqlite")
        con = sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)
        try:
            con.execute("PRAGMA trusted_schema=OFF")
            check(con.execute("PRAGMA quick_check").fetchone() == ("ok",), "SQLite 一致性检查失败")
            counts = {t: con.execute("SELECT count(*) FROM " + t).fetchone()[0]
                      for t in ("sessions", "observations", "handoffs")}
            return {**counts, "wiki_pages": pages}
        finally:
            con.close()

def start_local(args, cwd):
    # The process is suspended until it belongs to a private Windows job.
    # Closing the last job handle (including helper crash) ends its descendants.
    job = win32job.CreateJobObject(None, "memorydesk-recovery-" + secrets.token_hex(16))
    cls = win32job.JobObjectExtendedLimitInformation
    info = win32job.QueryInformationJobObject(job, cls)
    info["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, cls, info)
    proc, thread, _, _ = win32process.CreateProcess(
        str(args[0]), sp.list2cmdline([str(a) for a in args]), None, None, False,
        sp.CREATE_NO_WINDOW | 4, CLEAN, str(cwd), win32process.STARTUPINFO())
    try:
        try:
            win32job.AssignProcessToJobObject(job, proc)
        except Exception:
            win32api.TerminateProcess(proc, 1)
            raise
        win32process.ResumeThread(thread)
        check(win32event.WaitForSingleObject(proc, 75000) == 0 and
              win32process.GetExitCodeProcess(proc) == 0, "隔离 PostgreSQL 未能启动")
        return job
    except BaseException:
        job.Close()
        raise
    finally:
        proc.Close()
        thread.Close()


def restore_pg(path, dest):
    """Only a fresh, independently authenticated cluster is ever started/stopped."""
    bindir = pg_bin()
    database = dest / "data"
    init, ctl, psql, restore = [safe(bindir / (tool + ".exe"))
                                for tool in ("initdb", "pg_ctl", "psql", "pg_restore")]
    password = secrets.token_hex(32)
    private = dest / "init-password.tmp"
    with private.open("x", encoding="ascii") as out:
        out.write(password + "\n")
    try:
        run([init, "-D", database, "--username=postgres", "--auth=scram-sha-256",
             "--locale=C", "--encoding=UTF8", "--pwfile=" + str(private)], cwd=dest)
    finally:
        private.unlink()
    safe(database)
    seal(dest / "postgres-password.dpapi", {"username": "postgres", "password": password})
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    env = {**CLEAN, "PGPASSWORD": password, "PGCONNECT_TIMEOUT": "5", "PGCLIENTENCODING": "UTF8"}
    flags = ["-h", "127.0.0.1", "-p", port, "-d", "postgres", "-U", "postgres", "-w"]

    def query(sql):
        data = run([psql, "-X", *flags, "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
                   env=env, cwd=dest, capture=True, timeout=90)
        return data.decode("utf-8").strip()

    job = start_local([ctl, "start", "-w", "-t", "60", "-D", database,
                       "-l", dest / "startup.log", "-o", "-h 127.0.0.1 -p " + port], dest)
    try:
        check(Path(query("SHOW data_directory")).resolve() == database)
        pidfile = safe(database / "postmaster.pid")
        state = pidfile.read_text(encoding="utf-8").splitlines()
        check(Path(state[1]).resolve() == database and state[3] == port)
        run([restore, *flags, "--no-owner", "--no-privileges", "--single-transaction", path],
            env=env, cwd=dest)
        counts = {t: int(query("SELECT count(*) FROM public." + t))
                  for t in ("banks", "documents", "memory_units")}
        check(pidfile.read_text(encoding="utf-8").splitlines()[:4] == state[:4])
        run([ctl, "stop", "-w", "-t", "60", "-m", "fast", "-D", database],
            cwd=dest, timeout=70)
        check(not pidfile.exists())
        return counts
    finally:
        job.Close()


def recover(source, path, fp):
    suffix = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(6)
    target = STORE / ("restored-" + source + "-" + suffix)
    work = STORE / ("restoring-" + source + "-" + suffix)
    work.mkdir()
    safe(work)
    check(work.parent == STORE)
    counts = restore_pg(path, work) if source == PG else extract_native(fp, work)
    work.rename(target)
    return {"path": str(target), "counts": counts, "message": "已恢复到独立副本并校验，在线库未更改"}


def action(op, token):
    entries = inventory()
    if op == "list":
        items = sorted((v[1] for v in entries.values()), key=lambda d: d["time"], reverse=True)
        return {"path": str(STORE), "items": items}
    if op == "create":
        return make_pair()
    check(op in ("verify", "restore") and token in entries, "查无此备份，请刷新列表")
    path, item, expected = entries[token]
    source = item["source"]
    with locked(path) as fp:
        current = sha(fp)
        if expected:
            check(current == expected, "快照 SHA-256 不符，已阻止恢复")
        else:
            check(op == "verify" and source == PG and not receipt(path).exists(),
                  "快照校验记录不可用，已阻止恢复")
        if op == "restore":
            return {"id": token, **recover(source, path, fp)}
        if source == PG:
            restore = safe(pg_bin() / "pg_restore.exe")
            for option in ("--list", "--file=NUL"):
                run([restore, option, path])
        else:
            extract_native(fp)
    msg = "归档及 SHA-256 校验通过" if expected else "历史归档可解压，缺少原始摘要，仅完成结构检查"
    return {"id": token, "sha256": current, "message": msg}


def main(op, token):
    try:
        if op == "list":
            return action(op, token)
        safe(ROOT)
        if op == "create":
            STORE.mkdir(exist_ok=True)
        safe(STORE)
        check(STORE.is_dir())
        with (STORE / "desktop-vault.lock").open("ab") as lock:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise Problem("备份或恢复正在执行，请稍后再试")
            return action(op, token)
    except Problem as exc:
        return {"error": str(exc)}
    except sp.TimeoutExpired:
        return {"error": "工具运行超时，在线数据未替换，请检查系统资源后重试"}
    except Exception:
        return {"error": "操作未完成，请检查归档、数据库工具及剩余空间。在线数据未替换"}


if __name__ == "__main__":
    print(json.dumps(main(*sys.argv[1:])))
