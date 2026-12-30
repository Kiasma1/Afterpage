"""Re-use the verified mdqa1230c offline runtime for the 0.1.4 AI-Desk retest."""
import argparse
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
INPUT = Path(r"D:\WorkSpace\AI-Workspace\输入")
CANDIDATE = Path(r"E:\codex-targets\memorydesk-win\candidate\release\MemoryDesk.exe")
BASE = "c4d91ecbc0697d3542eab215f90ff92e778977e98c5f0bdef2544b2fec0780bf"
NEW = {"MemoryDesk.exe", "qa-window.exe"}
ROOT = {"desktop.py", "node.exe", "qa-fixture.cjs", "vcruntime140.dll", "vcruntime140_1.dll"}

# Restrict the helper to a fresh package in the offline VM. Hash each source
# and destination on its own open handle. Keep the verified directories open
# without FILE_SHARE_DELETE so they cannot be swapped during materialization.
PREPARE = r'''
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

static class Prepare {
    const string Root = @"C:\Users\Public\Documents";
    const string Source = Root + @"\mdqa1230c";
    const string Dest = Root + @"\@RUN@";
    const string Files = @"@MANIFEST@";
    static readonly Dictionary<string,SafeFileHandle> Dirs = new Dictionary<string,SafeFileHandle>();

    [StructLayout(LayoutKind.Explicit,Size=52)]
    struct Info {
        [FieldOffset(0)] public FileAttributes Attributes;
        [FieldOffset(40)] public uint Links;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, FileShare share,
        IntPtr security, FileMode mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern bool CreateDirectory(string path, IntPtr security);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);

    static void Require(bool cond) {
        if (!cond) throw new InvalidOperationException();
    }
    static void Check(SafeFileHandle file, bool folder) {
        Info info;
        Require(!file.IsInvalid);
        Require(GetFileInformationByHandle(file, out info));
        Require((info.Attributes & FileAttributes.ReparsePoint) == 0 &&
                ((info.Attributes & FileAttributes.Directory) != 0) == folder &&
                (folder || info.Links == 1));
    }
    static void Pin(string path, bool fresh) {
        if (Dirs.ContainsKey(path)) return;
        string parent = Path.GetDirectoryName(path);
        if (parent != null) Pin(parent, fresh);
        if (fresh) Require(CreateDirectory(path, IntPtr.Zero));
        // BACKUP_SEMANTICS for directory handles, OPEN_REPARSE_POINT to reject links.
        SafeFileHandle dir = CreateFile(path, 0, FileShare.ReadWrite, IntPtr.Zero,
                                         FileMode.Open, 0x02200000, IntPtr.Zero);
        Dirs.Add(path,dir);
        Check(dir,true);
    }
    static void Verify(Stream f, string expected) {
        f.Position = 0;
        using (var sha = SHA256.Create()) {
            string actual = BitConverter.ToString(sha.ComputeHash(f)).Replace("-", "");
            Require(String.Equals(actual,expected,StringComparison.OrdinalIgnoreCase));
        }
    }
    static FileStream Open(string path) {
        var h = CreateFile(path, 0x80000000, FileShare.Read, IntPtr.Zero, FileMode.Open,
                           0x08200000, IntPtr.Zero); // SEQUENTIAL_SCAN | OPEN_REPARSE_POINT
        try {
            Check(h,false);
            return new FileStream(h, FileAccess.Read, 131072, false);
        } catch { h.Dispose(); throw; }
    }
    static void Copy(string name, string digest) {
        string source = Path.Combine(Source, name), target = Path.Combine(Dest, name);
        Pin(Path.GetDirectoryName(source),false);
        Pin(Path.GetDirectoryName(target),true);
        using (var input = Open(source)) {
            Verify(input,digest);
            input.Position = 0;
            using (var output = new FileStream(target,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None,131072)) {
                Check(output.SafeFileHandle,false);
                input.CopyTo(output,131072);
                output.Flush();
                Verify(output,digest);
            }
        }
    }
    static bool Offline() {
        return !NetworkInterface.GetAllNetworkInterfaces().Any(i =>
            i.NetworkInterfaceType != NetworkInterfaceType.Loopback && i.OperationalStatus == OperationalStatus.Up);
    }
    static int Main(string[] args) {
        string step = "identity";
        try {
            Require(args.Length == 0 && Environment.UserInteractive && Process.GetCurrentProcess().SessionId > 0 &&
                Environment.MachineName.Equals("AI-Desk",StringComparison.OrdinalIgnoreCase) &&
                Environment.CurrentDirectory.Equals(Dest,StringComparison.OrdinalIgnoreCase) &&
                AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\').Equals(Dest,StringComparison.OrdinalIgnoreCase) && Offline());
            step = "directories";
            Pin(Source,false);
            Pin(Dest,false);
            Require(Directory.GetFileSystemEntries(Dest).Length == 3);
            step = "package";
            using (var f = Open(Dest + @"\prepare.exe")) Require(f.Length > 0);
            using (var f = Open(Dest + @"\MemoryDesk.exe")) Verify(f,"@RELEASE@");
            using (var f = Open(Dest + @"\qa-window.exe")) Verify(f,"@GUARD@");
            using (var f = Open(Source + ".zip")) Verify(f,"@BASE@");
            int count = 0;
            foreach (string row in Files.Split('\n')) {
                string[] entry = row.TrimEnd('\r').Split('|');
                step = entry[0];
                Copy(entry[0],entry[1]);
                count++;
            }
            Require(count == 251 && Offline());
            Console.WriteLine("READY");
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine("STOP {0} ({1})",step,e.GetType().Name);
            return 1;
        } finally {
            foreach (var dir in Dirs.Values) dir.Dispose();
        }
    }
}
'''


def require(ok, message):
    if not ok:
        raise ValueError(message)


def regular(file):
    require(file.is_file() and not file.is_symlink() and file.resolve(strict=True) == file, file.name)
    # Cargo links its release artifact to the matching build output. It is
    # read only, pinned by digest and stored as bytes, never as a link.
    links = file.stat().st_nlink
    if file == CANDIDATE and links == 2:
        require(any(p.resolve(strict=True) == p and file.samefile(p)
                    for p in file.parent.glob("build/memory-desk/*/out/MemoryDesk.exe")),
                "Unexpected Cargo artifact link")
    else:
        require(links == 1, file.name)
    return file


def digest(file):
    with regular(file).open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def manifest():
    lines = []
    with regular(INPUT / "mdqa1230c.zip").open("rb") as base:
        require(file_digest(base, "sha256").hexdigest() == BASE, "Review the base package")
        base.seek(0)
        with ZipFile(base) as archive:
            names = archive.namelist()
            require(len(names) == len({n.casefold() for n in names}) == 253
                    and set(names) >= NEW | ROOT, "Unexpected base manifest")
            for name in names:
                if name in NEW:
                    continue
                require(name in ROOT or re.fullmatch(
                    r"(?:env/Scripts/|WebRuntime/(?:Locales/|EBWebView/x64/)?)[A-Za-z0-9_-][A-Za-z0-9_.-]*",
                    name), "Unexpected runtime path")
                with archive.open(name) as stream:
                    sha = file_digest(stream, "sha256").hexdigest()
                lines.append(name.replace("/", "\\") + "|" + sha)
    return "\n".join(lines)


def build(run, release, check_only):
    require(re.fullmatch(r"mdqa[a-z0-9-]{4,18}", run) and run != "mdqa1230c", "Fresh run required")
    require(re.fullmatch("[0-9a-f]{64}", release), "Expected reviewed release digest")
    require(INPUT.resolve(strict=True) == INPUT, "Exchange directory changed")
    require(digest(CANDIDATE) == release, "Candidate changed")
    csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    with TemporaryDirectory(prefix="mdqa-delta-") as temp:
        work = Path(temp).resolve()

        def compile_cs(source):
            target = work / (source.stem + ".exe")
            subprocess.run([csc, "/nologo", "/warnaserror+", "/target:exe", "/out:" + str(target),
                            regular(source)], check=True, creationflags=subprocess.CREATE_NO_WINDOW)
            return target

        guard = compile_cs(HERE / "qa-window.cs")
        source = work / "prepare.cs"
        source.write_text(PREPARE.replace("@RUN@", run).replace("@BASE@", BASE).replace("@RELEASE@", release)
                          .replace("@GUARD@", digest(guard)).replace("@MANIFEST@", manifest()),
                          encoding="utf-8-sig")
        files = [CANDIDATE, guard, compile_cs(source)]
        hashes = {file.name: digest(file) for file in files}
        require(hashes["MemoryDesk.exe"] == release, "Candidate changed during build")
        dest = (work if check_only else INPUT) / (run + ".zip")
        with ZipFile(dest, "x", ZIP_DEFLATED, compresslevel=1) as package:
            for file in files:
                package.write(file, file.name)
        with ZipFile(dest) as package:
            require(package.namelist() == list(hashes), "Unexpected output manifest")
            for name, sha in hashes.items():
                with package.open(name) as stream:
                    require(file_digest(stream, "sha256").hexdigest() == sha, name)
        return dict(check_only=check_only, sha256=digest(dest), bytes=dest.stat().st_size, files=hashes)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run")
    parser.add_argument("digest")
    parser.add_argument("--check-only", action="store_true", help="Verify and compile without delivery")
    args = parser.parse_args()
    print(json.dumps(build(args.run, args.digest, args.check_only)))
