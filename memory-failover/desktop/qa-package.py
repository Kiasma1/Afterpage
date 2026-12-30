"""Package only the audited guest inputs. Run on the coordinator with Windows Python 3.12."""
import argparse
from hashlib import sha256
from pathlib import Path
import json
import os
import re
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
INPUT = Path(r"D:\WorkSpace\AI-Workspace\输入")
HOME = Path.home()
BRIDGE = HOME / ".memory-failover"
PY = Path(sys.base_prefix)
DLLS = ("_hashlib.pyd libcrypto-3.dll _socket.pyd _bz2.pyd _lzma.pyd _sqlite3.pyd sqlite3.dll "
        "_ctypes.pyd libffi-8.dll select.pyd unicodedata.pyd _queue.pyd _overlapped.pyd _uuid.pyd _decimal.pyd")
PYS = "python.exe python312.dll python3.dll vcruntime140.dll vcruntime140_1.dll"
FLAGS = getattr(sp, "CREATE_NO_WINDOW", 0)


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def regular(file):
    require(file.is_file() and file.resolve(strict=True) == file and not file.is_symlink(), file.name)
    return file


def interpreter(folder, files):
    # Only standard-library modules. Skip user site packages and .pth startup hooks.
    package = BRIDGE / "env/Lib/site-packages"
    lib = folder / "python312.zip"
    with ZipFile(lib, "x", ZIP_DEFLATED, compresslevel=2) as std:
        for root, dirs, names in os.walk(PY / "Lib"):
            dirs[:] = [n for n in dirs if n not in {
                "site-packages", "__pycache__", "ensurepip", "test", "tests", "tkinter",
                "idlelib", "turtledemo", "venv", "lib2to3",
            } and not (Path(root) / n).is_junction() and not (Path(root) / n).is_symlink()]
            for name in names:
                if name.endswith(".py"):
                    f = regular(Path(root) / name)
                    std.write(f, f.relative_to(PY / "Lib"))
    pth = folder / "python312._pth"
    pth.write_text(".\npython312.zip\n", encoding="ascii")
    runtime = [lib, pth, package / "pywin32_system32/pywintypes312.dll"]
    runtime.extend(PY / n for n in PYS.split())
    runtime.extend(PY / "DLLs" / n for n in DLLS.split())
    runtime.extend(package / "win32" / (n + ".pyd") for n in
                   "win32api win32crypt win32file win32job win32process win32event win32security".split())
    for f in runtime:
        files["env/Scripts/" + f.name] = f


def web_runtime(files):
    # Local offline AI-Desk only. Copy no profile, updater or installer.
    root = Path(r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\159.0.4402.78")
    require(root.resolve(strict=True) == root, "Unexpected WebView2 runtime location")
    verified = {
        "msedgewebview2.exe": "480db2225ed98d5969e3a26f90dfb06c5954bfbda980fe789bbdb4b99b428ee5",
        "msedge.dll": "4bbeef11b85ead94af17a81a9e2eacaf2d9d282a7eb1d0d18cb560a6af061608",
        "msedge_renderer.dll": "27973b6bdc1df85137dda403e5242f0e1b921ce8477301f465da7e8245a9d79f",
        "EBWebView/x64/EmbeddedBrowserWebView.dll": "b98eaf4cfcc86cd2d4ae4d93735c9257baf010a403df77bddf523dfc682f4580",
    }
    from hashlib import file_digest
    for name, digest in verified.items():
        with regular(root / name).open("rb") as stream:
            require(file_digest(stream, "sha256").hexdigest() == digest, "Recheck WebView2 signatures")
    for entry in [*root.iterdir(), *(root / "Locales").glob("*.pak"), root / "EBWebView/x64/EmbeddedBrowserWebView.dll"]:
        if entry.is_file() and (entry.suffix.lower() in {".dll", ".sig", ".bin", ".dat", ".manifest", ".pak"}
                                or entry.name in {"msedgewebview2.exe", "vk_swiftshader_icd.json"}):
            files["WebRuntime/" + entry.relative_to(root).as_posix()] = regular(entry)


def build(run, digest, webview=False):
    require(sys.version_info[:2] == (3, 12) and os.name == "nt", "Requires Windows Python 3.12")
    require(re.fullmatch(r"mdqa[a-z0-9-]{4,18}", run), "Use a unique mdqa run name")
    require(INPUT.is_dir() and INPUT.resolve() == INPUT, "Missing exchange")
    dest = INPUT / (run + ".zip")
    require(not dest.exists() and not dest.is_symlink(), "Existing QA delivery")
    binary = regular(BRIDGE / "MemoryDesk.exe")
    require(sha256(binary.read_bytes()).hexdigest() == digest, "Installed build changed")
    with TemporaryDirectory(prefix="mdqa-package-") as temp:
        base = Path(temp).resolve()
        launcher = base / "qa-window.exe"
        csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
        sp.run([regular(csc), "/nologo", "/warnaserror+", "/target:exe", "/out:" + str(launcher),
                regular(HERE / "qa-window.cs")], check=True, creationflags=FLAGS)
        # The user launcher is a symlink. Ship only the verified Node 24 image.
        node = regular((HOME / ".local/bin/node.exe").resolve(strict=True))
        from hashlib import file_digest
        with node.open("rb") as n:
            require(file_digest(n, "sha256").hexdigest() ==
                    "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
                    "Recheck the installed Node signature and digest before packaging")
        require(sp.check_output([node, "-v"], creationflags=FLAGS).startswith(b"v24."), "Requires Node 24")
        files = {"MemoryDesk.exe": binary, "qa-window.exe": launcher, "node.exe": node,
                 "qa-fixture.cjs": HERE / "qa-fixture.cjs",
                 "desktop.py": HOME / ".agents/skills/ui-qa/scripts/desktop.py"}
        interpreter(base, files)
        # On a clean Windows guest the Rust executable also needs the VC runtime.
        # Python's private directory is intentionally not on the app's search path.
        for dll, expected in {
            "vcruntime140.dll": "052ad6a20d375957e82aa6a3c441ea548d89be0981516ca7eb306e063d5027f4",
            "vcruntime140_1.dll": "6a99bc0128e0c7d6cbbf615fcc26909565e17d4ca3451b97f8987f9c6acbc6c8",
        }.items():
            runtime = regular(files["env/Scripts/" + dll])
            require(sha256(runtime.read_bytes()).hexdigest() == expected,
                    "Recheck the Microsoft runtime signature and digest for " + dll)
            files[dll] = runtime
        if webview:
            web_runtime(files)
        archive = base / "guest.zip"
        with ZipFile(archive, "x", ZIP_DEFLATED, compresslevel=1) as z:
            for name, f in files.items():
                z.write(regular(f), name)
        # Verify the archive and its actual portable runtime without starting a UI.
        with ZipFile(archive) as z:
            require(z.namelist() == list(files) and z.testzip() is None, "Package integrity")
            require(sha256(z.read("MemoryDesk.exe")).hexdigest() == digest, "Release mismatch")
            for name in files:
                if name.startswith("env/"):
                    z.extract(name, base)
        profile = base / "test"
        (profile / ".memory-failover/backups").mkdir(parents=True)
        env = dict(os.environ, USERPROFILE=str(profile), LOCALAPPDATA=str(profile / "AppData/Local"))
        proc = sp.run([base / "env/Scripts/python.exe", "-I", "-B", "-X", "utf8", "-", "list", ""],
                      input=(HERE / "vault.py").read_bytes(), capture_output=True, cwd=base, env=env,
                      timeout=15, creationflags=FLAGS, check=True)
        require(json.loads(proc.stdout)["items"] == [], "Isolated runtime preflight")
        from shutil import copyfileobj
        with archive.open("rb") as src, dest.open("xb") as dst:
            copyfileobj(src, dst)
        with archive.open("rb") as a, dest.open("rb") as b:
            checksum = file_digest(a, "sha256").hexdigest()
            require(checksum == file_digest(b, "sha256").hexdigest(), "Transfer digest")
        return dict(run=run, build=digest, package=checksum, bytes=dest.stat().st_size, files=len(files))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("run")
    ap.add_argument("digest", help="Reviewed installed release SHA-256 in lowercase")
    ap.add_argument("--webview", action="store_true", help="Include the verified local WebView2 runtime for offline AI-Desk")
    args = ap.parse_args()
    print(json.dumps(build(args.run, args.digest, args.webview)))
