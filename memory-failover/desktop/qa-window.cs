// Offline AI-Desk only. Build with .NET Framework csc /out:qa-window.exe qa-window.cs
// Usage: qa-window.exe <run> <guest-session-id> <MemoryDesk.exe-sha256>
// The coordinator owns the guest lease. This launcher never sends desktop input.
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static partial class QaWindow {
    // Compiled out of the standard fixture. Only the isolated tray build
    // includes the implementations from qa-tray.cs.
    static partial void TrayEnvironment(string exe, ProcessStartInfo info);
    static partial void PrepareTray();
    static partial void ObserveTray(bool force);
    static partial void FinishTray();
    const string PublicDocs = @"C:\Users\Public\Documents";
    static readonly string Package = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    static readonly Process Self = Process.GetCurrentProcess();
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static string run, profile, prefix, step = "identity";
    static Process fixture, app;
    static long seq;
    static IntPtr bound;

    struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int key);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, out Rect r, int size);

    static void Require(bool ok) {
        if (!ok) throw new InvalidOperationException();
    }
    static bool Offline() {
        return !NetworkInterface.GetAllNetworkInterfaces().Any(i =>
            i.NetworkInterfaceType != NetworkInterfaceType.Loopback && i.OperationalStatus == OperationalStatus.Up);
    }
    static void Plain(string path) {
        Require((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0);
    }
    static void CopyTree(string from, string to) {
        Plain(from);
        Directory.CreateDirectory(to);
        Plain(to);
        foreach (var path in Directory.EnumerateFileSystemEntries(from)) {
            Plain(path);
            string dest = Path.Combine(to, Path.GetFileName(path));
            if (Directory.Exists(path)) CopyTree(path, dest);
            else File.Copy(path, dest, false);
        }
    }
    static Process Start(string exe, string args) {
        string path = Path.Combine(Package, exe);
        Plain(path);
        bool node = exe == "node.exe";
        var start = new ProcessStartInfo(path, args) {
            UseShellExecute = false, WorkingDirectory = Package, CreateNoWindow = node,
            RedirectStandardOutput = node, RedirectStandardError = node
        };
        var env = start.EnvironmentVariables;
        env.Clear();
        foreach (string key in new[]{"SystemRoot","SystemDrive","WINDIR","ComSpec","PATHEXT","COMPUTERNAME",
            "USERNAME","ProgramData","ProgramFiles","ProgramFiles(x86)","ProgramW6432","PROCESSOR_ARCHITECTURE",
            "NUMBER_OF_PROCESSORS","CommonProgramFiles","CommonProgramFiles(x86)","CommonProgramW6432"}) {
            string value = Environment.GetEnvironmentVariable(key);
            if (value != null) env[key] = value;
        }
        string sys = Environment.SystemDirectory;
        env["PATH"] = sys + ";" + env["SystemRoot"] + ";" + sys + @"\WindowsPowerShell\v1.0";
        env["HOME"] = env["USERPROFILE"] = profile;
        env["HOMEDRIVE"] = profile.Substring(0, 2);
        env["HOMEPATH"] = profile.Substring(2);
        env["LOCALAPPDATA"] = Path.Combine(profile, @"AppData\Local");
        env["APPDATA"] = Path.Combine(profile, @"AppData\Roaming");
        env["TEMP"] = env["TMP"] = Path.Combine(profile, "Temp");
        env["WEBVIEW2_USER_DATA_FOLDER"] = Path.Combine(profile, "WebView2");
        string webview = Path.Combine(Package, "WebRuntime");
        if (!node && Directory.Exists(webview)) {
            Plain(webview);
            Plain(Path.Combine(webview, "msedgewebview2.exe"));
            env["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"] = webview;
        }
        TrayEnvironment(exe, start);
        var child = Process.Start(start);
        if (node) child.BeginErrorReadLine();
        return child;
    }
    static string ReadLine(Process child) {
        var line = child.StandardOutput.ReadLineAsync();
        Require(line.Wait(30000) && line.Result != null);
        return line.Result;
    }
    static void Inspect(string when) {
        using (var check = Start("node.exe", "qa-fixture.cjs inspect")) {
            try {
                string line = ReadLine(check);
                Require(check.WaitForExit(10000) && check.ExitCode == 0 &&
                    Regex.IsMatch(line, @"\A\{[ -~]{1,2046}\}\z"));
                using (var file = new FileStream(prefix + "-" + when + ".json", FileMode.CreateNew))
                using (var writer = new StreamWriter(file, Encoding.ASCII)) writer.Write(line);
            } finally {
                if (!check.HasExited) check.Kill();
            }
        }
    }
    static void StopFixture() {
        if (fixture == null || fixture.HasExited) return;
        try {
            string stop = Path.Combine(profile, @".memory-failover\qa.stop");
            using (new FileStream(stop, FileMode.CreateNew)) {}
        } catch (IOException) { /* An early startup failure may leave no bridge. */ }
        if (!fixture.WaitForExit(5000)) {
            fixture.Kill();
            fixture.WaitForExit();
        }
    }

    // Bind to the first verified foreground main window. A second HWND cannot replace it.
    static bool Focused(out Rect bounds) {
        bounds = new Rect();
        IntPtr hwnd = GetForegroundWindow();
        int pid;
        if (hwnd == IntPtr.Zero || (bound != IntPtr.Zero && hwnd != bound) ||
            GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != app.Id ||
            !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
        app.Refresh();
        Rect rc;
        if (app.MainWindowHandle != hwnd || !app.Responding ||
            DwmGetWindowAttribute(hwnd, 9, out rc, Marshal.SizeOf(typeof(Rect))) != 0) return false;
        rc.left = Math.Max(0, rc.left);
        rc.top = Math.Max(0, rc.top);
        rc.right = Math.Min(GetSystemMetrics(0), rc.right);
        rc.bottom = Math.Min(GetSystemMetrics(1), rc.bottom);
        if (rc.right - rc.left < 450 || rc.bottom - rc.top < 280 || GetForegroundWindow() != hwnd) return false;
        bound = hwnd;
        bounds = rc;
        return true;
    }
    static void Publish(string phase) {
        Rect rc = new Rect();
        bool active = phase == "running" && !app.HasExited && !fixture.HasExited &&
            Focused(out rc) && !app.HasExited && !fixture.HasExited;
        if (!active) rc = new Rect();
        string exit = app != null && app.HasExited ? app.ExitCode.ToString(CultureInfo.InvariantCulture) : "null";
        long utc = (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond;
        string row = String.Format(CultureInfo.InvariantCulture,
            "{{\"guest\":\"AI-Desk\",\"case\":\"{0}\",\"session\":{1},\"launcher\":{2},\"fixture\":{3}," +
            "\"pid\":{4},\"window\":{5},\"seq\":{6},\"focus\":{7},\"exit\":{8},\"elapsed\":{9}," +
            "\"left\":{10},\"top\":{11},\"width\":{12},\"height\":{13},\"phase\":\"{14}\",\"step\":\"{15}\",\"utc\":{16}}}",
            run, Self.SessionId, Self.Id, fixture == null ? 0 : fixture.Id, app == null ? 0 : app.Id,
            bound.ToInt64(), ++seq, active ? "true" : "false", exit, Clock.ElapsedMilliseconds,
            rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top, phase, step, utc);
        Require(row.Length <= 512);
        // Atomic replacement avoids leaking torn records to a simultaneous guest transfer.
        string tmp = Path.Combine(profile, "heartbeat.tmp");
        using (var file = new FileStream(tmp, FileMode.CreateNew))
        using (var writer = new StreamWriter(file, Encoding.ASCII)) writer.Write(row.PadRight(512));
        for (int i = 0; ; i++) {
            try { File.Replace(tmp, prefix + ".json", null); return; }
            catch (IOException) { if (i >= 20) throw; Thread.Sleep(50); }
        }
    }

    static int Main(string[] args) {
        bool claimed = false;
        try {
            Require(args.Length == 3 && Regex.IsMatch(args[0], @"\A[a-z0-9-]{1,24}\z") &&
                Regex.IsMatch(args[2], @"\A[a-fA-F0-9]{64}\z"));
            Require(Environment.MachineName.Equals("AI-Desk", StringComparison.OrdinalIgnoreCase) &&
                Environment.UserInteractive && Self.SessionId > 0 && args[1] == Self.SessionId.ToString() &&
                PublicDocs.Equals(Path.GetDirectoryName(Package), StringComparison.OrdinalIgnoreCase) && Offline());
            Plain(PublicDocs);
            Plain(Package);
            SetProcessDPIAware();
            run = args[0];
            profile = Path.Combine(Package, "profile-" + run);
            prefix = Path.Combine(PublicDocs, "win-md-" + run);
            step = "claim";
            Require(!Directory.Exists(profile) && !File.Exists(prefix+"-before.json") && !File.Exists(prefix+"-after.json"));
            using (new FileStream(prefix + ".json", FileMode.CreateNew)) {}
            claimed = true;
            Directory.CreateDirectory(profile);
            Plain(profile);
            foreach (string sub in new[]{@"AppData\Local", @"AppData\Roaming", "Temp", "WebView2"})
                Directory.CreateDirectory(Path.Combine(profile, sub));
            step = "digest";
            Publish("starting");
            string exe = Path.Combine(Package, "MemoryDesk.exe");
            Plain(exe);
            Plain(Path.Combine(Package, "qa-fixture.cjs"));
            using (var file = File.OpenRead(exe)) {
                using (var hash = SHA256.Create())
                    Require(BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "")
                        .Equals(args[2], StringComparison.OrdinalIgnoreCase));
                step = "serve";
                Publish("starting");
                fixture = Start("node.exe", "qa-fixture.cjs serve");
                Require(ReadLine(fixture) == "{\"ready\":true}" && !fixture.HasExited);
                step = "copy";
                Publish("starting");
                string bridge = Path.Combine(profile, ".memory-failover");
                Plain(bridge);
                foreach (var name in new[]{"env", "snapshots"}) {
                    string from = Path.Combine(Package, name);
                    if (Directory.Exists(from)) CopyTree(from, Path.Combine(bridge, name == "env" ? name : "backups"));
                }
                step = "before";
                Inspect("before");
                PrepareTray();
                step = "launch";
                Require(!fixture.HasExited && Offline());
                app = Start("MemoryDesk.exe", "");
                Require(app.SessionId == Self.SessionId);
            }
            step = "window";
            while (!app.HasExited) {
                Require(!fixture.HasExited && Offline());
                // The fixture expires after 90 min. Revoke input before its deadline.
                if (Clock.Elapsed.TotalMinutes >= 85) {
                    Publish("expired");
                    app.WaitForExit();
                    break;
                }
                ObserveTray(false);
                Publish("running");
                Thread.Sleep(165);
            }
            FinishTray();
            step = "after";
            Publish("checking");
            Inspect("after");
            step = "stop";
            StopFixture();
            step = "done";
            Publish("closed");
            return app.ExitCode;
        } catch (Exception e) {
            if (claimed) try { Publish("error"); } catch (IOException) {}
            Console.Error.WriteLine("QA stopped at {0} ({1})", step, e.GetType().Name);
            return 20;
        } finally {
            if (app != null) { app.WaitForExit(); app.Dispose(); }
            if (fixture != null) {
                StopFixture();
                fixture.Dispose();
            }
        }
    }
}
