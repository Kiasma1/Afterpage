"""Build the optional offline AI-Desk tray add-on beside the existing QA archive."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
INPUT = Path(r"D:\WorkSpace\AI-Workspace\输入")


def regular(path):
    if not path.is_file() or path.resolve(strict=True) != path or path.is_symlink():
        raise ValueError(path.name)
    return path


def compile_guard(folder):
    exe = folder / "qa-tray.exe"
    csc = regular(Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
    subprocess.run([csc, "/nologo", "/warnaserror+", "/target:exe", "/out:" + str(exe),
                    regular(HERE / "qa-window.cs"), regular(HERE / "qa-tray.cs")],
                   check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    return regular(exe)


def pack(run, compile_only):
    if not re.fullmatch(r"mdqa[a-z0-9-]{4,18}", run):
        raise ValueError("Use a fresh mdqa run ID")
    with TemporaryDirectory(prefix="mdqa-tray-") as folder:
        helper = compile_guard(Path(folder).resolve())
        if compile_only:
            return {"compiled": True}
        if INPUT.resolve(strict=True) != INPUT:
            raise ValueError("Unexpected exchange")
        dest = INPUT / (run + ".zip")
        root = Path(os.environ["LOCALAPPDATA"]) / "Programs/ai-memory"
        images = {helper.name: helper.read_bytes()}
        code = (HERE / "qa-tray.cs").read_text(encoding="utf-8")
        for name in ("ai-memory.exe", "ai-memory-windows.exe"):
            data = regular(root / name).read_bytes()
            if code.count('Install("' + name + '", "' + sha256(data).hexdigest() + '")') != 1:
                raise ValueError("Recheck " + name)
            images[name] = data
        with ZipFile(dest, "x", ZIP_DEFLATED, compresslevel=1) as archive:
            for name, data in images.items():
                archive.writestr(name, data)
        with ZipFile(dest) as archive:
            if archive.namelist() != list(images) or any(archive.read(n) != images[n] for n in images):
                raise ValueError("Transfer integrity")
        return {"run": run, "bytes": dest.stat().st_size, "sha256": sha256(dest.read_bytes()).hexdigest(),
                "launcher": sha256(images[helper.name]).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run")
    parser.add_argument("--compile-only", action="store_true")
    args = parser.parse_args()
    print(json.dumps(pack(args.run, args.compile_only)))
