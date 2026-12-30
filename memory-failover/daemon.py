"""Local Windows launcher and online PostgreSQL backup for Hindsight."""
import argparse
import ctypes
from datetime import datetime
import http.client
import json
import msvcrt
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import threading
import time

ROOT = Path.home() / ".memory-failover"
PYTHON = ROOT / "env/Scripts/python.exe"
OLLAMA = Path(r"D:\Ollama\ollama.exe")
MODELS = Path(r"D:\ollama-models")
HOST = "127.0.0.1"
PORT = 19077
MODEL = "bge-m3:latest"
BANKS = "/v1/default/banks?limit=1"
WIN = ctypes.WinDLL("kernel32", use_last_error=True)
WIN.OpenProcess.restype = ctypes.c_void_p


class LaunchError(Exception):
    pass


def secret(name, create=False):
    file = ROOT / name
    if create and not file.exists():
        with file.open("x", encoding="ascii") as f:
            f.write(secrets.token_hex(32))
    value = file.read_text(encoding="ascii").strip()
    if not re.fullmatch("[a-f0-9]{64}", value):
        raise LaunchError("invalid-key-file")
    return value


def env():
    # No inherited proxies, unrelated model credentials, project .env or telemetry.
    clean = {k: os.environ[k] for k in (
        "SystemRoot", "SystemDrive", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA",
        "USERPROFILE", "USERNAME", "ProgramData", "ProgramFiles", "ComSpec",
    ) if k in os.environ}
    clean.update(PATH=os.pathsep.join(map(str, (
        PYTHON.parent, OLLAMA.parent, Path(clean["SystemRoot"]) / "System32",
        clean["SystemRoot"],
    ))), NO_PROXY="*", PYTHON_DOTENV_DISABLED="1", HF_HUB_OFFLINE="1",
        LITELLM_LOCAL_MODEL_COST_MAP="True", OTEL_SDK_DISABLED="true",
        OLLAMA_HOST=f"{HOST}:11434", OLLAMA_MODELS=str(MODELS),
        OLLAMA_NO_CLOUD="1", OLLAMA_KEEP_ALIVE="3m",
        PG0_HOME=str(ROOT / "pg0"), PG0_INSTALLATION_DIR=str(ROOT / "pg0-bin"))
    return clean


def settings():
    dbpass = secret("pg.key")
    cfg = dict(
        HOST=HOST, PORT=str(PORT), WORKERS="1", ACCESS_LOG="false", LOG_LEVEL="warning",
        DATABASE_URL=f"pg0://postgres:{dbpass}@memory-failover",
        TENANT_EXTENSION="hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension",
        TENANT_API_KEY=secret("api.key"), MCP_ENABLED="false",
        LLM_PROVIDER="none", RETAIN_EXTRACTION_MODE="chunks",
        ENABLE_OBSERVATIONS="false", ENABLE_AUTO_CONSOLIDATION="false",
        OTEL_TRACES_ENABLED="false", LLM_TRACE_ENABLED="false", RERANKER_PROVIDER="rrf",
        STORE_DOCUMENT_TEXT="true", ENABLE_FILE_UPLOAD_API="false",
        EMBEDDINGS_PROVIDER="openai", EMBEDDINGS_OPENAI_API_KEY="local",
        EMBEDDINGS_OPENAI_BASE_URL=f"http://{HOST}:11434/v1",
        EMBEDDINGS_OPENAI_MODEL=MODEL, EMBEDDINGS_MAX_CONCURRENT_REQUESTS="1",
    )
    return {"HINDSIGHT_API_" + k: v for k, v in cfg.items()}


def request(port, route, key=None):
    c = http.client.HTTPConnection(HOST, port, timeout=3)
    try:
        c.request("GET", route, headers={"Authorization": "Bearer " + key} if key else {})
        r = c.getresponse()
        return r.status, json.loads(r.read()) if r.status == 200 else {}
    except (OSError, ValueError, http.client.HTTPException):
        return 0, {}
    finally:
        c.close()


def process(pid, birth=None, terminate=False, expected=None):
    # Check creation time on the SAME process handle before stopping an owned Ollama.
    handle = ctypes.c_void_p(WIN.OpenProcess(0x1000 | int(terminate), False, pid))
    if not handle:
        return None
    try:
        if expected:
            buf, size = ctypes.create_unicode_buffer(32768), ctypes.c_uint32(32768)
            if not WIN.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return None
            if Path(buf.value) != expected:
                return None
        times = [ctypes.c_uint64() for _ in range(4)]
        if not WIN.GetProcessTimes(handle, *(ctypes.byref(t) for t in times)):
            return None
        created, exited = times[0].value, times[1].value
        if exited or (birth is not None and birth != created):
            return None
        if terminate and birth and not WIN.TerminateProcess(handle, 0):
            raise LaunchError("ollama-stop-failed")
        return created
    finally:
        WIN.CloseHandle(handle)


def record(name, pid):
    stamp = process(pid)
    if not stamp:
        raise LaunchError(name + "-exited")
    tmp = ROOT / (name + ".new")
    tmp.write_text(json.dumps([pid, stamp]), encoding="ascii")
    tmp.replace(ROOT / (name + ".owner"))


def owned(name):
    f = ROOT / (name + ".owner")
    if f.exists():
        pid, stamp = json.loads(f.read_text(encoding="ascii"))
        if process(pid, stamp):
            return pid, stamp
    return None


def listeners(port):
    from hindsight_embed.daemon_embed_manager import DaemonEmbedManager
    return set(DaemonEmbedManager._windows_listening_pids(port))


def ollama_ready():
    pids = listeners(11434)
    if len(pids) != 1 or not process(next(iter(pids)), expected=OLLAMA):
        return False
    code, data = request(11434, "/api/tags")
    return code == 200 and any(m.get("name") == MODEL for m in data.get("models", []))


def ready():
    owner = owned("api")
    if not owner or listeners(PORT) != {owner[0]}:
        return False
    status, data = request(PORT, BANKS, secret("api.key"))
    return status == 200 and isinstance(data.get("banks"), list) and request(PORT, BANKS)[0] in (401, 403)


def launch(cmd):
    return subprocess.Popen(cmd, cwd=ROOT, env=env(), stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)


def start():
    if listeners(PORT) and not owned("api"):
        raise LaunchError("api-port-conflict")
    if not ollama_ready():
        if not listeners(11434) and not owned("ollama"):
            child = launch([OLLAMA, "serve"])
            record("ollama", child.pid)
        for _ in range(30):
            if ollama_ready():
                break
            time.sleep(0.5)
        else:
            raise LaunchError("ollama-conflict-or-bge-m3-missing")
    child = None
    if not owned("api"):
        secret("api.key", True)
        secret("pg.key", True)
        child = launch([PYTHON, "-I", "-B", Path(__file__).resolve(), "_serve"])
    for _ in range(180):
        if ready():
            return
        if child and child.poll() is not None:
            raise LaunchError("hindsight-exited-" + str(child.returncode))
        time.sleep(1)
    raise LaunchError("hindsight-not-ready")


def stop():
    api = owned("api")
    if api:
        (ROOT / "stop.request").write_text(str(api[1]), encoding="ascii")
        for _ in range(90):
            if not owned("api"):
                break
            time.sleep(0.5)
        else:
            raise LaunchError("hindsight-drain-timeout")
    ollama = owned("ollama")
    if ollama and listeners(11434) == {ollama[0]} and ollama_ready():
        code, data = request(11434, "/api/ps")
        if code == 200 and all(m.get("name") == MODEL for m in data.get("models", [])):
            process(*ollama, terminate=True, expected=OLLAMA)


def backup():
    # pg_dump's online snapshot is consistent while writes continue. Never pass
    # the database credential as a command-line argument or print its diagnostics.
    instance = ROOT / "pg0/instances/memory-failover"
    meta = json.loads((instance / "instance.json").read_text(encoding="utf-8"))
    version = meta["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise LaunchError("unexpected-pg-version")
    bindir = ROOT / "pg0-bin" / version / "bin"
    if (Path(meta["data_dir"]) != instance / "data"
        or meta["database"] != "hindsight" or meta["username"] != "postgres"
        or listeners(meta["port"]) != {meta["pid"]}
        or not process(meta["pid"], expected=bindir / "postgres.exe")):
        raise LaunchError("local-database-not-running")
    target = ROOT / "backups" / datetime.now().strftime("hindsight-%Y%m%d-%H%M%S-%f.dump")
    temp = target.with_suffix(".partial")
    opts = dict(cwd=ROOT, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW, timeout=600, check=True)
    with temp.open("xb") as out:
        subprocess.run([bindir / "pg_dump.exe", "-h", HOST, "-p", str(meta["port"]),
                        "-U", "postgres", "-d", "hindsight", "--no-password", "-Fc"],
                       stdout=out, env={**env(), "PGPASSWORD": secret("pg.key")}, **opts)
        out.flush()
        os.fsync(out.fileno())
    # Also decompress all entries without opening or modifying a target database.
    for flag in ("--list", "--file=NUL"):
        subprocess.run([bindir / "pg_restore.exe", flag, temp],
                       stdout=subprocess.DEVNULL, env=env(), **opts)
    temp.rename(target)
    print(json.dumps({"status": "verified", "file": target.name, "bytes": target.stat().st_size}))


def serve():
    os.chdir(ROOT)
    record("api", os.getpid())
    birth = str(process(os.getpid()))
    os.environ.update(settings())
    import uvicorn
    from hindsight_api.server import app
    server = uvicorn.Server(uvicorn.Config(
        app, host=HOST, port=PORT, access_log=False, log_level="warning",
        proxy_headers=False, loop="winloop:new_event_loop",
    ))

    def drain():
        signal = ROOT / "stop.request"
        while not server.should_exit:
            if signal.exists() and signal.read_text(encoding="ascii") == birth:
                server.should_exit = True
                return
            time.sleep(1)

    threading.Thread(target=drain, daemon=True).start()
    server.run()
    return 0 if server.started else 3


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("start", "stop", "status", "backup"))
    action = parser.parse_args().action
    if action != "status":
        with (ROOT / "daemon.lock").open("ab") as lock:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            if action == "backup":
                backup()
                return 0
            (start if action == "start" else stop)()
    api, model = ready(), ollama_ready()
    print(json.dumps({"api": api, "port": PORT, "ollama": model,
                      "ollama_owned": bool(owned("ollama"))}))
    return 0 if action == "stop" or (api and model) else 1


if __name__ == "__main__":
    try:
        if Path(sys.executable) != PYTHON:
            sys.exit(subprocess.call([PYTHON, "-I", "-B", Path(__file__).resolve(), *sys.argv[1:]],
                                     cwd=ROOT, env=env(), stdout=sys.stdout, stderr=sys.stderr,
                                     creationflags=subprocess.CREATE_NO_WINDOW))
        sys.exit(serve() if sys.argv[1:] == ["_serve"] else main())
    except Exception as exc:
        print(json.dumps({"error": str(exc) if isinstance(exc, LaunchError)
                          else type(exc).__name__}), file=sys.stderr)
        sys.exit(2)
