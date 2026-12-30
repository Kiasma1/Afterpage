// Guest-only extension to qa-window.cs. Build with qa-tray-package.py.
// All tray actions come from the real Memory Desk window via Midscene.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

static partial class QaWindow {
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "ai-memory-windows";
    static string local, dataDir, programs, trayPath, cliPath, backupDir, drive;
    static long nextSample;
    static bool clean;
    static long auxSeq;
    static readonly HashSet<IntPtr> initialWindows = new HashSet<IntPtr>();
    static bool capturedWindows;
    delegate bool WindowVisitor(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr context);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr window, StringBuilder name, int length);

    static string HashFile(string path) {
        using (var stream = File.OpenRead(path))
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    static void Install(string name, string hash) {
        string src = Path.Combine(Package, name.EndsWith(".exe") ? run : "", name);
        string dst = Path.Combine(programs, name);
        Plain(src);
        File.Copy(src, dst, false);
        Plain(dst);
        Require(HashFile(dst) == hash);
    }
    // Node and the fixture continue using their original AppData. The real
    // service must never try to migrate or open the synthetic test schema.
    static partial void TrayEnvironment(string exe, ProcessStartInfo info) {
        if (exe != "MemoryDesk.exe" && exe != cliPath) return;
        var env = info.EnvironmentVariables;
        env["LOCALAPPDATA"] = local;
        // The desk and the native console supply different isolated user-data
        // folders. A shared override forces two WebView2 hosts into one profile.
        env.Remove("WEBVIEW2_USER_DATA_FOLDER");
        env["AI_MEMORY_BIND"] = "127.0.0.1:49374";
        env["AI_MEMORY_SERVER_URL"] = "http://127.0.0.1:49374";
        env["AI_MEMORY_EMBEDDING_PROVIDER"] = "none";
        env["AI_MEMORY_BACKFILL_ON_START"] = "false";
        env["AI_MEMORY_AUTO_IMPROVE__SCHEDULER__ENABLED"] = "false";
        if (exe == cliPath) {
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = info.RedirectStandardError = true;
        }
    }
    static int Startup() {
        using (var key = Registry.CurrentUser.OpenSubKey(RunKey)) {
            if (key == null) return 0;
            var names = key.GetValueNames();
            if (names.Contains("ai-memory-tray", StringComparer.OrdinalIgnoreCase)) return -1;
            if (!names.Contains(RunName, StringComparer.OrdinalIgnoreCase)) return 0;
            return key.GetValueKind(RunName) == RegistryValueKind.String &&
                String.Equals(key.GetValue(RunName) as string, "\"" + trayPath + "\" --minimized",
                              StringComparison.OrdinalIgnoreCase) ? 1 : -1;
        }
    }
    static partial void PrepareTray() {
        step = "tray-check";
        Publish("starting");
        Require(Offline() && Startup() == 0 && !File.Exists(prefix + "-tray.json"));
        Plain(Path.Combine(Package, run));
        Require(!Process.GetProcessesByName("ai-memory").Any() &&
                !Process.GetProcessesByName("ai-memory-windows").Any() &&
                !IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(p => p.Port == 49374));
        local = Path.Combine(profile, "TrayLocal");
        programs = Path.Combine(local, @"Programs\ai-memory");
        dataDir = Path.Combine(local, "ai-memory");
        trayPath = Path.Combine(programs, "ai-memory-windows.exe");
        cliPath = Path.Combine(programs, "ai-memory.exe");
        Require(!Directory.Exists(local));
        Directory.CreateDirectory(programs);
        for (var d = new DirectoryInfo(programs); d != null; d = d.Parent) Plain(d.FullName);
        // The native companion always prefers D: if present. Reject redirects,
        // mapped disks and existing archives before launching it.
        var target = DriveInfo.GetDrives().FirstOrDefault(i => i.Name.Equals(@"D:\", StringComparison.OrdinalIgnoreCase));
        Require(target == null || target.DriveType == DriveType.Fixed || target.DriveType == DriveType.CDRom);
        drive = "profile";
        backupDir = Path.Combine(dataDir, "backups");
        if (Directory.Exists(@"D:\")) {
            Require(target != null);
            Plain(@"D:\");
            drive = target.DriveType == DriveType.Fixed ? "fixed" : "optical";
            backupDir = @"D:\ai-memory-backups";
            Require(!Directory.Exists(backupDir) && !File.Exists(backupDir));
        }
        using (new FileStream(prefix + "-tray.json", FileMode.CreateNew)) {}
        step = "tray-copy";
        Publish("starting");
        Install("ai-memory.exe", "2b04700b8b3b09e8a870b83069359e5410477b2a947485c82ff80c391433fdbc");
        Install("ai-memory-windows.exe", "6865e777ff034a28f96049695392d3037d4ade049ecbe4e37584245219a3e993");
        Install("vcruntime140.dll", "052ad6a20d375957e82aa6a3c441ea548d89be0981516ca7eb306e063d5027f4");
        Install("vcruntime140_1.dll", "6a99bc0128e0c7d6cbbf615fcc26909565e17d4ca3451b97f8987f9c6acbc6c8");
        step = "tray-init";
        Publish("starting");
        using (var proc = Start(cliPath, "--data-dir \"" + dataDir + "\" --config \"" +
                                      Path.Combine(dataDir, "config.toml") + "\" init")) {
            // Discard both streams. Init provisions credentials for this guest only.
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            if (!proc.WaitForExit(60000)) { proc.Kill(); Require(false); }
            Require(proc.ExitCode == 0);
        }
        Plain(dataDir);
        Plain(Path.Combine(dataDir, "config.toml"));
        capturedWindows = EnumWindows((window, context) => {
            initialWindows.Add(window);
            return true;
        }, IntPtr.Zero);
        ObserveTray(true);
    }

    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr rows, ref int length, bool sort, int family, int table, int reserved);
    static int Listener() {
        int length = 262144, owner = 0;
        IntPtr rows = Marshal.AllocHGlobal(length);
        try {
            if (GetExtendedTcpTable(rows, ref length, false, 2, 3, 0) != 0) return -1; // IPv4 owner PID listeners
            int count = Marshal.ReadInt32(rows);
            if (count < 0 || count > (length - 4) / 24) return -1;
            for (int i = 0; i < count; i++) {
                int row = 4 + i * 24;
                if (Marshal.ReadByte(rows, row + 8) * 256 + Marshal.ReadByte(rows, row + 9) != 49374) continue;
                if (owner != 0 || Marshal.ReadInt32(rows, row + 4) != 0x0100007f) return -1;
                owner = Marshal.ReadInt32(rows, row + 20);
            }
            return owner;
        } finally { Marshal.FreeHGlobal(rows); }
    }
    static int Image(int pid, string path) {
        if (pid <= 0) return 0;
        try {
            using (var proc = Process.GetProcessById(pid))
                return proc.SessionId == Self.SessionId &&
                    path.Equals(proc.MainModule.FileName, StringComparison.OrdinalIgnoreCase) ? pid : -1;
        } catch (ArgumentException) { return 0; }
        catch (InvalidOperationException) { return 0; }
        catch (System.ComponentModel.Win32Exception) { return -1; }
    }
    static int ReadPid(string state, string name) {
        var m = Regex.Match(state, "\"" + name + "\"\\s*:\\s*(\\d+)");
        int id;
        return Int32.TryParse(m.Groups[1].Value, out id) ? Image(id, cliPath) : 0;
    }

    static bool Foreground(IntPtr hwnd, int pid, string expected) {
        int owner;
        var name = new StringBuilder(128);
        return hwnd != IntPtr.Zero && pid > 0 && hwnd == GetForegroundWindow() &&
            IsWindowVisible(hwnd) && !IsIconic(hwnd) &&
            GetWindowThreadProcessId(hwnd, out owner) != 0 && owner == pid &&
            GetClassName(hwnd, name, name.Capacity) > 0 && name.ToString() == expected;
    }
    // A shell extension can stall a COM call. Keep it off the heartbeat thread,
    // with at most one outstanding worker and no cached authority across windows.
    sealed class FolderProbe {
        public IntPtr Window;
        public int Pid;
        public long Sampled;
        public void Poll() {
            try {
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true));
                while (Foreground(Window, Pid, "CabinetWClass")) {
                    long started = Clock.ElapsedMilliseconds;
                    dynamic windows = shell.Windows();
                    int matches = 0;
                    string expected = Path.Combine(dataDir, "logs");
                    Plain(expected);
                    int count = windows.Count;
                    for (int i = 0; i < count; i++) {
                        dynamic item = windows.Item(i);
                        if ((long)item.HWND != Window.ToInt64()) continue;
                        // Multiple tabs for the same HWND leave the active folder ambiguous.
                        if (++matches != 1 || !String.Equals((string)item.Document.Folder.Self.Path,
                                expected, StringComparison.OrdinalIgnoreCase)) return;
                    }
                    if (matches != 1 || !Foreground(Window, Pid, "CabinetWClass")) return;
                    Interlocked.Exchange(ref Sampled, started);
                    Thread.Sleep(200);
                }
            } catch (Exception) {
                // Missing or inaccessible shell metadata grants no auxiliary scope.
            } finally { Interlocked.Exchange(ref Sampled, 0); }
        }
    }
    static Thread shellThread;
    static FolderProbe probe;
    static bool LogsWindow(IntPtr hwnd, int pid) {
        string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
        if (!Foreground(hwnd, pid, "CabinetWClass") || Image(pid, explorer) != pid) return false;
        if (shellThread == null || !shellThread.IsAlive) {
            probe = new FolderProbe {Window = hwnd, Pid = pid};
            shellThread = new Thread(probe.Poll) {IsBackground = true};
            shellThread.SetApartmentState(ApartmentState.STA);
            shellThread.Start();
            return false;
        }
        long sampled = Interlocked.Read(ref probe.Sampled);
        return probe.Window == hwnd && probe.Pid == pid && sampled > 0 &&
            Clock.ElapsedMilliseconds - sampled < 500 && Foreground(hwnd, pid, "CabinetWClass");
    }
    static string Auxiliary(int tray, out int pid, out long window) {
        pid = 0;
        window = 0;
        if (!capturedWindows || tray <= 0 || step != "window" || bound == IntPtr.Zero) return "none";
        IntPtr hwnd = GetForegroundWindow();
        int owner;
        if (hwnd == IntPtr.Zero || hwnd == bound || initialWindows.Contains(hwnd) ||
            GetWindowThreadProcessId(hwnd, out owner) == 0 || owner <= 0) return "none";
        string kind;
        if (owner == tray && Foreground(hwnd, tray, "AiMemoryWindowsMain")) kind = "console";
        else if (LogsWindow(hwnd, owner)) kind = "logs";
        else return "none";
        if (Image(tray, trayPath) != tray || hwnd != GetForegroundWindow()) return "none";
        pid = owner;
        window = hwnd.ToInt64();
        return kind;
    }
    static string lastHash = "";
    static long lastBytes;
    static bool ValidArchive(string path) {
        var info = new FileInfo(path);
        if (info.Length == 0 || info.Length > 128 * 1024 * 1024) return false;
        try {
            using (var file = File.OpenRead(path))
            using (var stream = new GZipStream(file, CompressionMode.Decompress)) {
                byte[] header = new byte[512];
                int size = 0;
                while (size < 512) {
                    int n = stream.Read(header, size, 512 - size);
                    if (n == 0) return false;
                    size += n;
                }
                if (Encoding.ASCII.GetString(header, 257, 5) != "ustar") return false;
                int total = size;
                byte[] buf = new byte[32768];
                while ((size = stream.Read(buf, 0, buf.Length)) > 0)
                    if ((total += size) > 512 * 1024 * 1024) return false;
                if (total < 1536 || total % 512 != 0) return false;
                lastHash = HashFile(path);
                lastBytes = info.Length;
                return true;
            }
        } catch (IOException) { return false; }
        catch (InvalidDataException) { return false; }
    }
    static partial void ObserveTray(bool force) {
        if (!force && Clock.ElapsedMilliseconds < nextSample) return;
        nextSample = Clock.ElapsedMilliseconds + 850;
        int startup = Startup(), listener = Listener(), tray = 0;
        var processes = Process.GetProcessesByName("ai-memory-windows");
        foreach (var p in processes) using (p) tray = Image(p.Id, trayPath);
        if (processes.Length > 1) tray = -1;
        var cli = Process.GetProcessesByName("ai-memory");
        foreach (var p in cli) p.Dispose();
        string path = Path.Combine(dataDir, "service-host.json"), state = "";
        if (File.Exists(path)) try {
            Plain(path);
            if (new FileInfo(path).Length <= 4096) state = File.ReadAllText(path);
        } catch (IOException) {}
        int supervisor = ReadPid(state, "supervisor_pid"), server = ReadPid(state, "server_pid");
        bool owned = server > 0 && supervisor > 0 && server != supervisor && server == listener;
        int backups = 0;
        if (Directory.Exists(backupDir)) {
            Plain(backupDir);
            foreach (var file in Directory.GetFiles(backupDir, "ai-memory-*.tar.gz").OrderBy(f => f)) {
                Plain(file);
                if (ValidArchive(file)) backups++;
            }
        }
        clean = startup == 0 && processes.Length == 0 && cli.Length == 0 && listener == 0 && !File.Exists(path);
        int auxPid;
        long auxWindow;
        string aux = Auxiliary(tray, out auxPid, out auxWindow);
        string record = String.Format(CultureInfo.InvariantCulture,
            "{{\"case\":\"{0}\",\"session\":{1},\"launcher\":{2},\"elapsed\":{3},\"tray\":{4}," +
            "\"supervisor\":{5},\"server\":{6},\"listener\":{7},\"owned\":{8},\"cli\":{9}," +
            "\"autostart\":{10},\"drive\":\"{11}\",\"archives\":{12},\"bytes\":{13},\"sha256\":\"{14}\",\"clean\":{15}," +
            "\"aux\":\"{16}\",\"auxPid\":{17},\"auxWindow\":{18},\"auxSeq\":{19}}}",
            run, Self.SessionId, Self.Id, Clock.ElapsedMilliseconds, tray, supervisor, server, listener,
            owned ? "true" : "false", cli.Length, startup, drive, backups, lastBytes, lastHash,
            clean ? "true" : "false", aux, auxPid, auxWindow, ++auxSeq);
        string tmp = Path.Combine(profile, "tray.tmp");
        using (var file = new FileStream(tmp, FileMode.CreateNew))
        using (var writer = new StreamWriter(file, Encoding.ASCII)) writer.Write(record.PadRight(512));
        for (int i = 0; ; i++) {
            try { File.Replace(tmp, prefix + "-tray.json", null); return; }
            catch (IOException) { if (i >= 20) throw; Thread.Sleep(50); }
        }
    }
    static partial void FinishTray() {
        step = "tray-final";
        for (int n = 0; n < 20; n++) {
            ObserveTray(true);
            if (clean) return;
            Thread.Sleep(500);
        }
        Require(clean);
    }
}
