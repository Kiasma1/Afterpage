"""Private Hindsight worker. Its owner holds the stdin pipe until shutdown."""
import hashlib
import json
import math
import msvcrt
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import unicodedata

HOST = "127.0.0.1"
HOME = Path.cwd()
PG_HOME = HOME / "data"
PG_BIN = Path(sys.prefix) / "Lib" / "site-packages" / "pg0" / "bin" / "pg0.exe"
INSTANCE = "afterpage"


def vector(text):
    """Signed character n-grams for local lexical matching, including CJK."""
    normalized = " ".join(unicodedata.normalize("NFKC", text).casefold().split())
    vs = [0.0] * 1024
    for n, weight in ((1, 0.35), (2, 1.0), (3, 0.7)):
        for i in range(len(normalized) - n + 1):
            h = hashlib.blake2s(normalized[i:i+n].encode("utf-8"), digest_size=2).digest()
            vs[int.from_bytes(h, "little") % len(vs)] += weight if h[1] & 128 else -weight
    norm = math.sqrt(sum(x*x for x in vs))
    if norm == 0:
        vs[0] = 1.0
        return vs
    return [x / norm for x in vs]


def windows_path(directory):
    # PostgreSQL initdb expects UTF-8, even when Win32 encodes a path in
    # the system ANSI code page. Prefer an equivalent ASCII short path.
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    if str(directory).isascii():
        return str(directory)
    import ctypes
    buf = ctypes.create_unicode_buffer(32768)
    n = ctypes.windll.kernel32.GetShortPathNameW(str(directory), buf, len(buf))
    if 0 < n < len(buf) and buf.value.isascii() and Path(buf.value).samefile(directory):
        return buf.value
    # Some 8.3 names still contain CJK characters. Give pg0 a short ASCII
    # junction, leaving every byte of user data in the profile. Never reuse
    # another directory or follow a substituted target.
    import _winapi
    marker = HOME / "pg-alias.id"
    if not marker.exists():
        with marker.open("x", encoding="ascii") as f:
            f.write(secrets.token_hex(16))
    name = marker.read_text(encoding="ascii")
    if not re.fullmatch("[a-f0-9]{32}", name):
        raise ValueError("Invalid local alias")
    parent = Path(os.environ["ProgramData"])
    alias = parent / ("Afterpage-" + name)
    if not alias.is_absolute() or not str(alias).isascii():
        raise ValueError("No ASCII alias available")
    if not os.path.lexists(alias):
        _winapi.CreateJunction(str(HOME), str(alias))
    if not os.path.isjunction(alias) or not alias.samefile(HOME):
        raise RuntimeError("Unexpected pg0 alias")
    return str(alias / directory.relative_to(HOME))


def pg(*args, password=None):
    # A pipe would be inherited by postgres and hang the start command.
    env = {**os.environ}
    for key in ('PG0_HOME', 'PG0_INSTALLATION_DIR', 'TMP', 'TEMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'):
        env[key] = windows_path(env[key])
    if password:
        env["PG0_PASSWORD"] = password
    with tempfile.TemporaryFile() as out:
        subprocess.run([PG_BIN, *args], stdin=subprocess.DEVNULL, stdout=out,
                       stderr=subprocess.DEVNULL, env=env, cwd=windows_path(HOME), check=True,
                       timeout=150, creationflags=subprocess.CREATE_NO_WINDOW)
        out.seek(0)
        return out.read()


def pg_info():
    info = json.loads(pg("info", "--name", INSTANCE, "-o", "json"))
    if (info.get("database") != "hindsight" or info.get("username") != "postgres" or
            Path(info["data_dir"]).resolve() != (PG_HOME / "instances" / INSTANCE / "data").resolve()):
        raise RuntimeError("Unexpected database owner")
    return info


def configure(db_url, key, port):
    options = dict(
        HOST=HOST, PORT=str(port), WORKERS="1", ACCESS_LOG="false", LOG_LEVEL="warning",
        DATABASE_URL=db_url, TENANT_API_KEY=key,
        TENANT_EXTENSION="hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension",
        MCP_ENABLED="false", LLM_PROVIDER="none", RETAIN_EXTRACTION_MODE="chunks",
        ENABLE_OBSERVATIONS="false", ENABLE_AUTO_CONSOLIDATION="false",
        OTEL_TRACES_ENABLED="false", LLM_TRACE_ENABLED="false", RERANKER_PROVIDER="rrf",
        STORE_DOCUMENT_TEXT="true", ENABLE_FILE_UPLOAD_API="false",
    )
    os.environ.update({"HINDSIGHT_API_" + k: v for k, v in options.items()})


def application():
    from hindsight_api import MemoryEngine
    from hindsight_api.engine.embeddings import Embeddings
    from hindsight_api.api import create_app
    from hindsight_api.extensions import TenantExtension, load_extension

    class LocalTerms(Embeddings):
        dimension = 1024
        provider_name = "afterpage-lexical-v1"

        async def initialize(self):
            pass

        async def encode(self, texts):
            return [vector(text) for text in texts]

    tenant = load_extension("TENANT", TenantExtension)
    if tenant is None:
        raise RuntimeError("Hindsight authorization unavailable")
    engine = MemoryEngine(embeddings=LocalTerms(), tenant_extension=tenant, run_migrations=True)
    return create_app(memory=engine, http_api_enabled=True, mcp_api_enabled=False,
                      initialize_memory=True)


def serve(port):
    import uvicorn

    if not 1024 <= port <= 65535 or Path(os.environ["PG0_HOME"]).resolve() != PG_HOME.resolve():
        raise ValueError("Invalid runtime parameters")
    key = (HOME.parent / "api.key").read_text(encoding="ascii").strip()
    if not re.fullmatch("[a-fA-F0-9]{64}", key):
        raise ValueError("Invalid API key")
    secret = HOME / "pg.key"
    if not secret.exists():
        if (PG_HOME / "instances" / INSTANCE / "data" / "PG_VERSION").exists():
            raise RuntimeError("Cannot find original database password")
        with secret.open("x", encoding="ascii") as f:
            f.write(secrets.token_hex(32))
    password = secret.read_text(encoding="ascii").strip()
    if not re.fullmatch("[a-f0-9]{64}", password):
        raise ValueError("Invalid DB key")
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((HOST, port))
        pid_file = HOME.parent / "hs.pid"
        pid_file.write_text(str(os.getpid()), encoding="ascii")
        metadata = PG_HOME / "instances" / INSTANCE / "instance.json"
        running = metadata.exists() and pg_info()["running"]
        try:
            if not running:
                pg("start", "--name", INSTANCE, "--database", "hindsight",
                   "-c", "listen_addresses=" + HOST, password=password)
            db = pg_info()
            if not db["running"] or not (1024 <= db["port"] <= 65535):
                raise RuntimeError("No private PostgreSQL")
            configure(f"postgresql://postgres:{password}@{HOST}:{db['port']}/hindsight", key, port)
            server = uvicorn.Server(uvicorn.Config(
                application(), host=HOST, port=port, access_log=False, log_level="warning",
                proxy_headers=False, loop="winloop:new_event_loop", timeout_graceful_shutdown=12,
            ))

            def monitor():
                # The EOF also covers a crash of the Node supervisor.
                try:
                    sys.stdin.buffer.read(1)
                finally:
                    server.should_exit = True

            threading.Thread(target=monitor, daemon=True).start()
            server.run(sockets=[sock])
        finally:
            if metadata.exists() and pg_info()["running"]:
                pg("stop", "--name", INSTANCE)


if __name__ == "__main__":
    if sys.argv[1] == "check":
        configure("postgresql://127.0.0.1:1/hindsight", secrets.token_hex(32), 8888)
        application()
    else:
        # No second worker may close another worker's running PostgreSQL.
        with (HOME / "worker.lock").open("ab") as lock:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            serve(int(sys.argv[1]))
