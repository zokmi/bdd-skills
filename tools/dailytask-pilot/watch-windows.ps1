#requires -Version 5.1
# 僅在原互動桌面以 powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden 執行。
# 外層也須用 windowsHide 或 CreateNoWindow。確認 ready.json 的 ready 為 true 才啟動
# 工作並將十進位 PID 寫入 root.pid，結束時建立 stop。每次使用獨立、空的本機絕對目錄。
param(
    [Parameter(Mandatory)][string]$Directory,
    [ValidateRange(1, 86400)][int]$TimeoutSeconds = 900
)
$ErrorActionPreference = 'Stop'
if ($Directory -notmatch '^[a-zA-Z]:[\\/]' -or
    -not [IO.Directory]::Exists($Directory) -or
    [IO.Directory]::GetFileSystemEntries($Directory).Length -ne 0) {
    throw '請指定既有且空白的本機絕對目錄'
}

# 以同目錄原子更名發布無 BOM 的 JSON，避免輪詢端讀到半份資料。
function Publish-WatchRecord($Name, $Record) {
    $path = [IO.Path]::Combine($Directory, $Name)
    $json = ConvertTo-Json -InputObject $Record -Depth 6 -Compress
    [IO.File]::WriteAllText("$path.tmp", $json, [Text.UTF8Encoding]::new($false))
    [IO.File]::Move("$path.tmp", $path)
}

$stage = 'compile'
$watch = $null
$ready = $false
try {
    Add-Type -ReferencedAssemblies System.Core,System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

/// <summary>只讀取原互動桌面的頂層視窗事件及程序快照。</summary>
public sealed class DesktopWatch : IDisposable
{
    private const uint Foreground = 3, Show = 0x8002;
    private const int SampleMs = 100;
    private readonly List<object> _events = new List<object>();
    private readonly List<object> _tree = new List<object>();
    private readonly HashSet<string> _errors = new HashSet<string>();
    private readonly Dictionary<uint, StartInfo> _pending = new Dictionary<uint, StartInfo>();
    private readonly HashSet<uint> _tracked = new HashSet<uint>();
    private Dictionary<uint, string> _images = new Dictionary<uint, string>();
    private Dictionary<IntPtr, uint> _visible = new Dictionary<IntPtr, uint>();
    private WindowEvent _callback;
    private IntPtr _show, _focus;
    private int _samples, _baselineVisible, _unresolved;
    private uint _root;
    private string _started;
    private readonly Stopwatch _timer = Stopwatch.StartNew();
    private long _lastSample, _maxInterval;

    // 只宣告所需的唯讀 Win32 API，不讀視窗標題、鍵盤內容或程序命令列。
    private delegate void WindowEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    private delegate bool EnumWindow(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WindowEvent callback, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr handle);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int bytes, out int needed);

    // Toolhelp 的 PROCESSENTRY32W。只在記憶體中比對 PID、父 PID 及檔名。
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct Entry
    {
        internal uint Size, Usage, Pid;
        internal UIntPtr Heap;
        internal uint Module, Threads, Parent;
        internal int Priority;
        internal uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] internal string Image;
    }
    [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Process32First(IntPtr handle, ref Entry entry);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Process32Next(IntPtr handle, ref Entry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    // 取回桌面名稱僅供記憶體比對，絕不寫入報告。
    private static string DesktopName(IntPtr desktop)
    {
        int needed;
        var name = new StringBuilder(256);
        if (desktop == IntPtr.Zero || !GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed))
            throw new InvalidOperationException("desktopName");
        return name.ToString();
    }

    // 每輪確認目前執行緒接收的事件來自輸入桌面，切換或鎖定時停止。
    private static void CheckDesktop()
    {
        IntPtr input = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        if (input == IntPtr.Zero) throw new InvalidOperationException("inputDesktop");
        try {
            if (!Environment.UserInteractive || DesktopName(input) != DesktopName(GetThreadDesktop(GetCurrentThreadId())))
                throw new InvalidOperationException("desktopMismatch");
        } finally { CloseDesktop(input); }
    }

    // 只有候選程序或視窗類別保留細節，其他只存事件種類、時間及 PID。
    private void Record(IntPtr hwnd, uint pid, string kind, string at)
    {
        var buffer = new StringBuilder(256);
        if (GetClassName(hwnd, buffer, buffer.Capacity) == 0) _unresolved++;
        string cls = buffer.ToString();
        string image;
        if (!_images.TryGetValue(pid, out image)) {
            // 事件可能早於下一次程序快照，僅在此時才直接查詢檔名。
            try {
                using (var process = Process.GetProcessById((int)pid)) image = process.ProcessName + ".exe";
            } catch (ArgumentException) { _unresolved++; }
              catch (InvalidOperationException) { _unresolved++; }
              catch (System.ComponentModel.Win32Exception) { _unresolved++; }
        }

        if (Regex.IsMatch(cls, @"^(ConsoleWindowClass|PseudoConsoleWindow|CASCADIA_HOSTING_WINDOW_CLASS|Chrome_WidgetWin_\d+)$") ||
            Regex.IsMatch(image ?? "", @"^(bdd|node|cmd|conhost|openconsole|windowsterminal|powershell|pwsh|postgres|psql|pg_ctl|initdb|chrome|chrome-headless-shell|chromium|msedge|playwright|git|bash|sh|wsl|docker)\.exe$", RegexOptions.IgnoreCase))
            _events.Add(new { kind, at, pid, image, @class = cls });
        else if (kind != "baseline")
            _events.Add(new { kind, at, pid });
    }

    // 事件時間由系統開機毫秒換算，保留在兩次快照間一閃即逝的 SHOW。
    private void OnEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time)
    {
        if (obj != 0 || child != 0) return; // OBJID_WINDOW 及 CHILDID_SELF
        try {
            IntPtr root = GetAncestor(hwnd, 2);
            uint pid;
            if (root == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0) { _unresolved++; return; }
            if (root != hwnd) return;
            uint age = unchecked((uint)Environment.TickCount - time);
            Record(hwnd, pid, kind == Show ? "show" : "foreground", DateTime.UtcNow.AddMilliseconds(-(long)age).ToString("o"));
        } catch (Exception) { _errors.Add("windowEvent"); }
    }

    // EnumWindows 捕捉漏發事件或新出現的 HWND，不把既有視窗當作測試結果。
    private void ScanWindows()
    {
        var current = new Dictionary<IntPtr, uint>();
        string at = DateTime.UtcNow.ToString("o");
        bool ok = EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            if (!IsWindowVisible(hwnd)) return true;
            uint pid, previous;
            if (GetWindowThreadProcessId(hwnd, out pid) == 0) { _unresolved++; return true; }
            current[hwnd] = pid;
            if (!_visible.TryGetValue(hwnd, out previous) || pid != previous)
                Record(hwnd, pid, _samples == 0 ? "baseline" : "new", at);
            return true;
        }, IntPtr.Zero);
        if (!ok || current.Count == 0) throw new InvalidOperationException("enumWindows");
        if (_samples == 0) {
            _baselineVisible = current.Count;
            IntPtr foreground = GetForegroundWindow();
            uint pid;
            if (GetWindowThreadProcessId(foreground, out pid) == 0) throw new InvalidOperationException("foreground");
            Record(foreground, pid, "initialForeground", at);
        }
        _visible = current;
    }

    // 在收到根 PID 之前暫存本輪剛出現的程序，交叉核對後只保留同一棵樹。
    private sealed class StartInfo
    {
        internal uint Pid, Parent;
        internal string Image, At;
    }

    // 依本輪新增的 PID 連接父子關係，不收錄一開始就已存在的程序。
    private void ScanProcesses()
    {
        var current = new Dictionary<uint, string>();
        string at = DateTime.UtcNow.ToString("o");
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snapshot == new IntPtr(-1)) throw new InvalidOperationException("snapshot");
        try {
            var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!Process32First(snapshot, ref entry)) throw new InvalidOperationException("processFirst");
            do {
                current[entry.Pid] = entry.Image;
                if (_samples > 0 && !_images.ContainsKey(entry.Pid)) {
                    if (_pending.ContainsKey(entry.Pid) || (entry.Pid == _root && _tree.Count > 0))
                        _errors.Add("pidReuse");
                    _pending[entry.Pid] = new StartInfo { Pid = entry.Pid, Parent = entry.Parent,
                        Image = Path.GetFileName(entry.Image), At = at };
                }
            } while (Process32Next(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != 18) throw new InvalidOperationException("processNext");
        } finally { CloseHandle(snapshot); }
        _images = current;
        if (_root == 0) return;

        int count;
        do {
            count = _tracked.Count;
            foreach (var p in _pending.Values) {
                if ((p.Pid == _root || _tracked.Contains(p.Parent)) && _tracked.Add(p.Pid))
                    _tree.Add(new { pid = p.Pid, parent = p.Parent, image = p.Image, at = p.At });
            }
        } while (_tracked.Count != count);
        _pending.Clear();
        _tracked.IntersectWith(current.Keys);
    }

    /// <summary>登錄非注入式事件掛鉤，先取得有效桌面與程序基準。</summary>
    public void Start()
    {
        CheckDesktop();
        _callback = OnEvent;
        _show = SetWinEventHook(Show, Show, IntPtr.Zero, _callback, 0, 0, 2);
        _focus = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, _callback, 0, 0, 2);
        if (_show == IntPtr.Zero || _focus == IntPtr.Zero) throw new InvalidOperationException("eventHook");
        _started = DateTime.UtcNow.ToString("o");
        ScanProcesses();
        ScanWindows();
        if (_unresolved > 0) throw new InvalidOperationException("baselineMetadata");
        _samples++;
        _lastSample = _timer.ElapsedMilliseconds;
    }

    /// <summary>在同一個執行緒分派事件，間隔約 100 毫秒再做完整取樣。</summary>
    public void Next(uint root)
    {
        _root = root;
        while (_timer.ElapsedMilliseconds - _lastSample < SampleMs) {
            Application.DoEvents();
            Thread.Sleep(10);
        }
        CheckDesktop();
        Application.DoEvents();
        long now = _timer.ElapsedMilliseconds;
        _maxInterval = Math.Max(_maxInterval, now - _lastSample);
        _lastSample = now;
        ScanProcesses();
        ScanWindows();
        Application.DoEvents();
        _samples++;
    }

    /// <summary>關閉本監視器所建立的兩個掛鉤。</summary>
    public void Dispose()
    {
        if (_show != IntPtr.Zero && !UnhookWinEvent(_show)) _errors.Add("unhookShow");
        if (_focus != IntPtr.Zero && !UnhookWinEvent(_focus)) _errors.Add("unhookForeground");
        _show = _focus = IntPtr.Zero;
    }

    /// <summary>輸出經篩選的證據，缺少根程序或未解析事件時不宣告完整。</summary>
    public object Report(string reason, string failure)
    {
        if (reason == "error") _errors.Add(failure);
        if (_unresolved > 0) _errors.Add("unresolvedWindow");
        if (_root == 0) _errors.Add("missingRoot");
        else if (_tree.Count == 0) _errors.Add("rootNotObserved");
        return new {
            reason, complete = reason == "stop" && _errors.Count == 0, errors = _errors,
            started = _started, ended = DateTime.UtcNow.ToString("o"),
            snapshots = _samples, baselineVisible = _baselineVisible, unresolved = _unresolved,
            sampleMs = SampleMs, maxIntervalMs = _maxInterval, root = _root,
            events = _events, processes = _tree
        };
    }
}
'@
    $stage = 'setup'
    $watch = [DesktopWatch]::new()
    $watch.Start()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $rootPath = [IO.Path]::Combine($Directory, 'root.pid')
    $stopPath = [IO.Path]::Combine($Directory, 'stop')
    $root = [uint32]0
    Publish-WatchRecord 'ready.json' @{ ready = $true; pid = $PID; started = [DateTime]::UtcNow.ToString('o') }
    $ready = $true
    $stage = 'observe'
    $reason = 'timeout'
    while ($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $stopping = [IO.File]::Exists($stopPath)
        if (!$root -and [IO.File]::Exists($rootPath)) {
            $value = [IO.File]::ReadAllText($rootPath).Trim()
            if ($value -match '^[1-9][0-9]{0,9}$') { $root = [uint32]$value }
        }
        $watch.Next($root)
        if ($stopping) { $reason = 'stop'; break }
    }
} catch {
    # 不把例外原文、路徑或命令列寫進證據。
    $reason = 'error'
    $cause = $_.Exception.GetBaseException()
    $stage += '.' + $cause.GetType().Name
    if ($cause.Message -cmatch '^[A-Za-z]{3,25}$') { $stage += '.' + $cause.Message }
} finally {
    if ($null -ne $watch) { $watch.Dispose() }
}
if (!$ready) { Publish-WatchRecord 'ready.json' @{ ready = $false; error = $stage } }
$report = if ($null -ne $watch) { $watch.Report($reason, $stage) }
          else { @{ complete = $false; reason = 'error'; errors = @($stage) } }
Publish-WatchRecord 'windows.json' $report
if (!$report.complete) { exit 1 }
