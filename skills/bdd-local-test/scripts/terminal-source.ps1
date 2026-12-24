# 唯讀比對 Windows Terminal 套件事件與視窗擁有者，不查命令列或變更系統稽核。
[CmdletBinding()]
param(
    [Parameter(Mandatory)][DateTimeOffset]$FromUtc,
    [Parameter(Mandatory)][DateTimeOffset]$ToUtc,
    [int]$WindowProcessId,
    [DateTimeOffset]$WindowStartUtc
)
$ErrorActionPreference = 'Stop'
if ($ToUtc -le $FromUtc -or $WindowProcessId -lt 0 -or
    (($WindowProcessId -gt 0) -ne $PSBoundParameters.ContainsKey('WindowStartUtc'))) {
    throw '請指定有效時段。視窗 PID 和程序建立時間必須成對提供。'
}

# 只標示與事件同一程序生命週期的服務宿主。多服務共用 PID 時不可指認特定服務。
function Get-TerminalEventHost([int]$ProcessId, [DateTime]$EventUtc) {
    try {
        $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId" -Property Name,CreationDate
        if (!$process.CreationDate -or $process.CreationDate.ToUniversalTime() -gt $EventUtc) { return 'unknown' }
        switch ($process.Name) {
            'svchost.exe' { return 'service-host' }
            'node.exe' { return 'node' }
            'cmd.exe' { return 'cmd' }
            'wt.exe' { return 'wt' }
            'explorer.exe' { return 'explorer' }
            'WindowsTerminal.exe' { return 'terminal' }
            default { return 'other' }
        }
    } catch { return 'unknown' }
}

# 只採用同一活動中明示的要求端 PID。事件發出者及相鄰事件都不是要求者證據。
function Get-TerminalRequester([Guid]$Activity, [DateTime]$Time, [int]$Target) {
    $sources = @()
    $missing = @()
    if ($Activity -ne [Guid]::Empty) {
        $begin = $Time.AddSeconds(-5).ToString('o')
        $end = $Time.AddSeconds(2).ToString('o')
        $xpath = "*[System[Correlation[@ActivityID='{$Activity}'] and TimeCreated[@SystemTime >= '$begin' and @SystemTime <= '$end']]]"
        foreach ($log in 'Microsoft-Windows-TWinUI/Operational','Microsoft-Windows-Shell-Core/Operational','Microsoft-Windows-AppModel-Runtime/Admin') {
            $stream = $null
            try {
                $query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new($log,
                    [System.Diagnostics.Eventing.Reader.PathType]::LogName, $xpath)
                $stream = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($query)
                while ($event = $stream.ReadEvent()) {
                    try {
                        $data = ([xml]$event.ToXml()).Event.EventData.Data
                        $targets = @($data | Where-Object Name -in 'TargetProcessId','TargetPid')
                        if ($targets | Where-Object { $_.'#text' -ne "$Target" }) { continue }
                        foreach ($item in $data | Where-Object Name -in 'CallerProcessId','CallerPid','ClientProcessId','CallingProcessId') {
                            $caller = 0
                            if (![int]::TryParse($item.'#text',[ref]$caller) -or $caller -le 0 -or $caller -eq $Target) { continue }
                            # 欄位及事件編號供重查，不輸出原始訊息、參數或路徑。
                            $sources += [pscustomobject]@{
                                channel = $log
                                recordId = $event.RecordId
                                field = $item.Name
                                pid = $caller
                                targetConfirmed = $targets.Count -gt 0
                                hostType = Get-TerminalEventHost $caller $event.TimeCreated.ToUniversalTime()
                            }
                        }
                    } finally { $event.Dispose() }
                }
            } catch { $missing += $log }
            finally { if ($stream) { $stream.Dispose() } }
        }
    }
    return Resolve-TerminalRequester $Activity $sources $missing
}

# 缺少目標、來源衝突或通道缺測時不指認要求端。
function Resolve-TerminalRequester([Guid]$Activity, $sources, $missing) {
    $ids = @($sources | Select-Object -ExpandProperty pid -Unique)
    [pscustomobject]@{
        # 僅有一致且明確對應目標的要求端才填入；中介程序仍可能代為要求。
        activityId = $Activity
        requesterPid = if ($ids.Count -eq 1 -and ($sources | Where-Object targetConfirmed) -and !$missing.Count) { $ids[0] }
        candidates = $sources
        unavailableChannels = $missing
    }
}

$channel = 'Microsoft-Windows-AppModel-Runtime/Admin'
$first = $FromUtc.UtcDateTime.ToString('o')
$last = $ToUtc.UtcDateTime.ToString('o')
$filter = "*[System[(EventID=211) and TimeCreated[@SystemTime >= '$first' and @SystemTime <= '$last']]]"
$query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new($channel,
    [System.Diagnostics.Eventing.Reader.PathType]::LogName, $filter)
$reader = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($query)
try {
    $events = while ($record = $reader.ReadEvent()) {
        try {
            $fields = ([xml]$record.ToXml()).Event.EventData.Data
            $package = ($fields | Where-Object Name -eq 'PackageName').'#text'
            if ($package -notmatch '^Microsoft\.WindowsTerminal(Preview)?_.*_8wekyb3d8bbwe$') { continue }
            $target = [int](($fields | Where-Object Name -eq 'ProcessID').'#text')
            if ($target -le 0) { continue }
            $time = $record.TimeCreated.ToUniversalTime()
            $match = $WindowProcessId -eq $target -and
                [Math]::Abs(($time - $WindowStartUtc.UtcDateTime).TotalSeconds) -le 2
            [pscustomobject]@{
                # 記錄識別、套件程序與系統事件發出者。發出者未必是開啟視窗的應用程式。
                recordId = $record.RecordId
                eventUtc = $time.ToString('o')
                targetPid = $target
                eventPid = $record.ProcessId
                eventHost = Get-TerminalEventHost $record.ProcessId $time
                windowStartMatched = $match
                request = Get-TerminalRequester ([Guid]$(if ($record.ActivityId) { $record.ActivityId } else { [Guid]::Empty })) $time $target
            }
        } finally { $record.Dispose() }
    }
    [pscustomobject]@{
        # 空集合只表示在此通道及時段查無相符紀錄。
        channel = $channel
        eventId = 211
        fromUtc = $first
        toUtc = $last
        events = @($events)
    } | ConvertTo-Json -Depth 7
} finally { $reader.Dispose() }
