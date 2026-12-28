using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Collections.Generic;

// 專屬 Job 的唯一控制代碼留在此程序，宿主斷線時也會由核心回收。
internal static class ResidentJob
{
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] value, int length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] value, int length, IntPtr returned);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint threads);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr[] value, int length);
    [DllImport("kernel32.dll")] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr pid, uint timeout);
    [DllImport("kernel32.dll")] static extern bool PostQueuedCompletionStatus(IntPtr port, uint message, IntPtr key, IntPtr pid);
    [DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, [Out] IntPtr[] value, int length, IntPtr returned);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, System.Text.StringBuilder path, ref int size);

    // 只接受同一宿主啟動的兄弟程序，並持有程序控制代碼避免 PID 重用。
    static IntPtr Parent(IntPtr process)
    {
        var info = new IntPtr[6];
        if (NtQueryInformationProcess(process, 0, info, info.Length * IntPtr.Size, IntPtr.Zero) != 0)
            throw new InvalidOperationException();
        return info[5];
    }

    // 以 Job 通知辨識短命 CMD。只保留程序編號、時間和父程序類別。
    sealed class Trace
    {
        readonly List<string> _events = new List<string>();
        readonly List<string> _terminals = new List<string>();
        readonly List<string> _launchers = new List<string>();
        int _launcherDropped;
        string _chrome = "null";
        IntPtr _browser;
        int _browserPid, _serverPid;
        bool _forced;
        [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);

        // 僅在 CLI 已送出停止命令且超過寬限時，回收這個 Job 中已固定的瀏覽器主程序。
        internal void ReleaseBrowser(IntPtr job, int server)
        {
            if (_browser == IntPtr.Zero || server != _serverPid || server <= 0) return;
            var target = OpenProcess(0x1001, false, _browserPid);
            if (target == IntPtr.Zero) return;
            try
            {
                if (Created(target) == Created(_browser) && Name(target, job) == "chrome" &&
                    Parent(target).ToInt32() == server)
                    _forced = TerminateProcess(target, 1);
            }
            catch { /* 已退出或無法重新核對時，保留原本的 CLI 關閉流程。 */ }
            finally { CloseHandle(target); }
        }

        // 只查詢本次 Job 固定的 Chrome 主程序，不以 PID 重開控制代碼。
        internal long BrowserExit(int server, IntPtr job)
        {
            if (Interlocked.CompareExchange(ref _browser, IntPtr.Zero, IntPtr.Zero) == IntPtr.Zero ||
                server <= 0 || server != _serverPid) return 0;
            // 服務先離開而輔助程序仍在時，僅核對程序數會誤判；拒絕 PID 重用與跨 Job 查詢。
            var handle = OpenProcess(0x101000, false, server);
            if (handle == IntPtr.Zero) return 0;
            try
            {
                if (WaitForSingleObject(handle, 0) != 258 || Created(handle) > Created(_browser) ||
                    Name(handle, job) != "node") return 0;
                return ExitUtcMs();
            }
            catch { return 0; }
            finally { CloseHandle(handle); }
        }

        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr process, uint milliseconds);
        // 只接受同一 Job 中在工作端建立後啟動的系統主控台宿主。未知成員一律繼續等待。
        internal string QuietMembers(IntPtr job, Process worker, int server)
        {
            var list = new byte[8 + 3 * IntPtr.Size];
            if (!QueryInformationJobObject(job, 3, list, list.Length, IntPtr.Zero)) return null;
            int count = BitConverter.ToInt32(list, 4);
            if (count != BitConverter.ToInt32(list, 0) || count < 1 || count > 3) return null;
            bool hasWorker = false, hasServer = false;
            string console = "0";
            for (int i = 0; i < count; i++)
            {
                int id = BitConverter.ToInt32(list, 8 + i * IntPtr.Size);
                if (id == worker.Id) hasWorker = true;
                if (id == server) hasServer = true;
                if (id == worker.Id || id == server) continue;
                if (console != "0" || id <= 0) return null;
                var handle = OpenProcess(0x101000, false, id);
                if (handle == IntPtr.Zero) return null;
                try
                {
                    int size = 1024;
                    var path = new System.Text.StringBuilder(size);
                    if (!QueryFullProcessImageName(handle, 0, path, ref size) ||
                        !String.Equals(path.ToString(), System.IO.Path.Combine(Environment.SystemDirectory, "conhost.exe"),
                            StringComparison.OrdinalIgnoreCase)) return null;
                    long created = Created(handle);
                    bool member;
                    if (!IsProcessInJob(handle, job, out member) || !member ||
                        WaitForSingleObject(handle, 0) != 258 || created < Created(worker.Handle)) return null;
                    console = id + ":" + created;
                }
                catch { return null; }
                finally { CloseHandle(handle); }
            }
            return hasWorker && hasServer && !worker.HasExited && Active(job) == count ? console : null;
        }

        // 查詢核心記錄的退出時刻，避免用監測取樣時間估算。
        long ExitUtcMs()
        {
            long created, exited, kernel, user;
            if (_browser == IntPtr.Zero || !GetProcessTimes(_browser, out created, out exited, out kernel, out user) || exited <= 0)
                return 0;
            return (exited - 116444736000000000L) / 10000;
        }
        int _terminalDropped;
        readonly HashSet<Tuple<int,long>> _seen = new HashSet<Tuple<int,long>>();
        int _dropped;

        [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

        // 直接固定短命程序，避免先列舉整機程序。以建立時間區分重複使用的 PID。
        static long Created(IntPtr process)
        {
            long created, exited, kernel, user;
            if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) throw new InvalidOperationException();
            return created;
        }

        // 監聽與退出核對分屬不同執行緒，各自重用查詢緩衝區。
        [ThreadStatic] static System.Text.StringBuilder _image;

        // 先固定控制代碼，再確認仍屬於本 Job。
        static string Name(IntPtr process, IntPtr job)
        {
            bool member;
            if (!IsProcessInJob(process, job, out member) || !member) throw new InvalidOperationException();
            var path = _image ?? (_image = new System.Text.StringBuilder(1024));
            path.Clear();
            int size = path.Capacity;
            if (!QueryFullProcessImageName(process, 0, path, ref size)) throw new InvalidOperationException();
            // 只複製檔名，避免為每個 Chrome 子程序配置整條路徑。
            int start = size;
            while (start > 0 && path[start - 1] != '\\' && path[start - 1] != '/') start--;
            return System.IO.Path.GetFileNameWithoutExtension(path.ToString(start, size - start)).ToLowerInvariant();
        }

        // 父程序已退出或編號已重用時，不推測來源。
        static string Source(int pid, DateTime start, IntPtr job)
        {
            try
            {
                using (var parent = Process.GetProcessById(pid))
                {
                    var name = Name(parent.Handle, job);
                    if (parent.StartTime.ToUniversalTime() > start) return "unknown";
                    switch (name) {
                        case "node": case "chrome": case "cmd": case "conhost":
                        case "windowsterminal": case "wt": case "openconsole": case "svchost":
                        case "pwsh": case "powershell": return name;
                        default: return "other";
                    }
                }
            }
            catch { return "unknown"; }
        }

        // 收到停止訊號前持續接收 JOB_OBJECT_MSG_NEW_PROCESS。
        internal void Read(IntPtr job, IntPtr port, bool diagnostic)
        {
            uint message;
            IntPtr key, id;
            while (GetQueuedCompletionStatus(port, out message, out key, out id, uint.MaxValue))
            {
                if (key.ToInt64() == 2) return;
                // JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO 只喚醒等待者，仍以核心實際計數為準。
                if (message == 4)
                {
                    lock (this) Monitor.PulseAll(this);
                    continue;
                }
                if (message != 6) continue;
                int pid = id.ToInt32();
                var process = OpenProcess(0x1000, false, pid);
                if (process == IntPtr.Zero) continue;
                try
                {
                    var name = Name(process, job);
                    long created = Created(process);
                    var identity = Tuple.Create(pid, created);
                    bool browser = name == "chrome" && _chrome == "null";
                    bool trace = name == "cmd" || (diagnostic && (name == "windowsterminal" || name == "wt"));
                    // 其餘子程序只需登記一次；來源查詢失敗仍保留為未辨識。
                    if (!browser && !trace) { _seen.Add(identity); continue; }
                    if (_seen.Contains(identity)) continue;
                    if (browser)
                    {
                        _serverPid = Parent(process).ToInt32();
                        _browserPid = pid;
                        _chrome = String.Format("[{0},{1},{2}]", pid, _serverPid,
                            (created - 116444736000000000L) / 10000);
                        Interlocked.Exchange(ref _browser, process);
                        process = IntPtr.Zero;
                    }
                    if (trace)
                    {
                        var start = DateTime.FromFileTimeUtc(created);
                        int parent = Parent(process).ToInt32();
                        var list = name == "cmd" ? _events : name == "wt" ? _launchers : _terminals;
                        if (list.Count < 32)
                            list.Add(String.Format("[{0},{1},\"{2}\",\"{3:o}\"]", pid, parent, Source(parent, start, job), start));
                        else if (name == "cmd") _dropped++;
                        else if (name == "wt") _launcherDropped++;
                        else _terminalDropped++;
                    }
                    _seen.Add(identity);
                }
                catch { /* 短命程序可能已退出，結束時以 Job 總數核對。 */ }
                finally { if (process != IntPtr.Zero) CloseHandle(process); }
            }
        }

        // 回報未辨識數與超出上限的事件，避免把缺測當成零次。
        internal void Report(IntPtr job, bool diagnostic)
        {
            var info = new byte[48];
            if (!QueryInformationJobObject(job, 1, info, info.Length, IntPtr.Zero)) throw new InvalidOperationException();
            // 一般模式不查擴充效能資料，未追蹤的程序數不得視為零。
            long cpuTicks = 0, peakBytes = 0;
            if (diagnostic)
            {
                var ext = new byte[IntPtr.Size == 8 ? 144 : 112];
                if (!QueryInformationJobObject(job, 9, ext, ext.Length, IntPtr.Zero)) throw new InvalidOperationException();
                cpuTicks = BitConverter.ToInt64(info, 0) + BitConverter.ToInt64(info, 8);
                peakBytes = IntPtr.Size == 8 ? BitConverter.ToInt64(ext, 136) : BitConverter.ToUInt32(ext, 108);
            }
            Console.WriteLine("[{0},{1},[{2}],{3},{4},[{5}],{6},{7},{8},[{9}],{10},{11}]", Math.Max(0, BitConverter.ToInt32(info, 36) - _seen.Count),
                _dropped, String.Join(",", _events.ToArray()), _chrome, _terminalDropped, String.Join(",", _terminals.ToArray()),
                ExitUtcMs(), _forced ? "true" : "false", _launcherDropped, String.Join(",", _launchers.ToArray()), cpuTicks, peakBytes);
            if (_browser != IntPtr.Zero) CloseHandle(_browser);
        }
    }

    // 讀取 JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses。
    static int Active(IntPtr job)
    {
        var info = new byte[48];
        if (!QueryInformationJobObject(job, 1, info, info.Length, IntPtr.Zero))
            throw new InvalidOperationException();
        return BitConverter.ToInt32(info, 40);
    }

    // 給瀏覽器輔助程序自然退出的時間，不搜尋或終止其他工作階段。
    static int Drain(IntPtr job, Trace trace, int milliseconds)
    {
        var timer = Stopwatch.StartNew();
        lock (trace)
        {
            int count;
            while ((count = Active(job)) != 0)
            {
                int left = milliseconds - (int)timer.ElapsedMilliseconds;
                if (left <= 0) break;
                // 完成通訊埠可能漏報，保留原來的最長輪詢間隔和逾時界線。
                Monitor.Wait(trace, Math.Min(25, left));
            }
            return count;
        }
    }

    // 宿主驗證 IPC 仍連到原工作端後才授權綁定，成功後才可啟動 CLI。
    static int Main(string[] args)
    {
        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                int pid;
                if (!int.TryParse(line, out pid) || pid <= 0 || Run(pid) != 0) return 1;
                // 只有 Job、完成通訊埠及程序控制代碼全部釋放後才能再次借用。
                Console.WriteLine("idle");
            }
            return 0;
        }
        catch { return 1; }
    }

    // 每次借用建立全新的 Job 與通知佇列，失敗即結束監控程序。
    static int Run(int pid)
    {
        using (var worker = Process.GetProcessById(pid))
        using (var self = Process.GetCurrentProcess())
        {
            if (Parent(worker.Handle) != Parent(self.Handle)) return 1;
            Console.WriteLine("pinned");
            // 宿主核對 IPC 時先準備空 Job 及通知埠，確認綁定前不加入任何程序。
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return 1;
            var port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
            try
            {
                if (port == IntPtr.Zero || !SetInformationJobObject(job, 7, new[] { new IntPtr(1), port }, 2 * IntPtr.Size)) return 1;
                string bind = Console.ReadLine();
                bool diagnostic = bind == "diagnostic";
                if ((!diagnostic && bind != "bind") || worker.HasExited) return 1;
                var trace = new Trace();
                var listener = new Thread(() => trace.Read(job, port, diagnostic)) { IsBackground = true };
                listener.Start();
                // JobObjectExtendedLimitInformation，LimitFlags = KILL_ON_JOB_CLOSE。
                var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
                BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
                if (!SetInformationJobObject(job, 9, limits, limits.Length) ||
                    !AssignProcessToJobObject(job, worker.Handle)) return 1;
                Console.WriteLine("ready");
                string command = Console.ReadLine();
                bool released = false;
                while (command != null && command != "drain")
                {
                    int server;
                    if (command.StartsWith("status ", StringComparison.Ordinal) &&
                        int.TryParse(command.Substring(7), out server))
                    {
                        // 主程序退出後，額外的 Chrome 輔助程序仍可能在清理。此時不授權逾時回收。
                        long exited = worker.HasExited ? 0L : trace.BrowserExit(server, job);
                        string members = exited > 0 ? trace.QuietMembers(job, worker, server) : null;
                        Console.WriteLine(members == null ? "exit 0 0" : "exit " + exited + " " + members);
                    }
                    else if (!released && command.StartsWith("release ", StringComparison.Ordinal) &&
                        int.TryParse(command.Substring(8), out server))
                    {
                        released = true;
                        trace.ReleaseBrowser(job, server);
                    }
                    else return 1;
                    command = Console.ReadLine();
                }
                if (command != "drain") return 1;
                int remaining = Drain(job, trace, 1500);
                if (remaining > 0 && (!TerminateJobObject(job, 1) || Drain(job, trace, 5000) != 0)) return 1;
                Console.WriteLine(remaining);
                if (!PostQueuedCompletionStatus(port, 0, new IntPtr(2), IntPtr.Zero) || !listener.Join(1000)) return 1;
                trace.Report(job, diagnostic);
                return 0;
            }
            finally { CloseHandle(job); if (port != IntPtr.Zero) CloseHandle(port); }
        }
    }
}
