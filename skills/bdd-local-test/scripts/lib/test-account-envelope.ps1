Add-Type -AssemblyName System.Security

# 透過匿名管道交給背景 Node 程序處理測試帳號的加解密。
function Convert-AccountEnvelope {
    param([string]$NodePath, [string]$Target, [string]$Value, [switch]$Seal)

    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $entropy = [Text.Encoding]::UTF8.GetBytes($Target)
    $key = $null
    $plain = $null
    try {
        if ($Seal) {
            $operation = 'seal'
            $key = New-Object byte[] 32
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($key) } finally { $rng.Dispose() }
            $wrapped = [Security.Cryptography.ProtectedData]::Protect($key, $entropy, $scope)
            $plain = [Text.Encoding]::UTF8.GetBytes($Value)
            $payload = [Convert]::ToBase64String($plain)
        } else {
            $operation = 'open'
            if ($Value -cnotmatch '^gcm1:([A-Za-z0-9+/]+=*):([A-Za-z0-9+/]+=*)$') {
                throw 'Unsupported credential format. Save the account again.'
            }
            $wrapped = [Convert]::FromBase64String($Matches[1])
            $payload = $Matches[2]
            $key = [Security.Cryptography.ProtectedData]::Unprotect($wrapped, $entropy, $scope)
        }

        # ASCII over stdin keeps credentials and keys out of arguments and environment.
        $request = $operation, $Target, [Convert]::ToBase64String($key), $payload -join ':'
        $start = New-Object System.Diagnostics.ProcessStartInfo
        $start.FileName = $NodePath
        $start.Arguments = '"' + $PSScriptRoot + '/test-account-cipher.mjs"'
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $child = [System.Diagnostics.Process]::Start($start)
        try {
            try { $child.StandardInput.WriteLine($request) }
            finally { $child.StandardInput.Close() }
            $result = $child.StandardOutput.ReadToEnd()
            $child.WaitForExit()
            if ($child.ExitCode -ne 0 -or $result -cnotmatch '^[A-Za-z0-9+/]+=*\z') {
                throw 'Credential encryption or authentication failed.'
            }
        } finally {
            $child.Dispose()
        }
        if ($Seal) { return 'gcm1:' + [Convert]::ToBase64String($wrapped) + ':' + $result }
        $plain = [Convert]::FromBase64String($result)
        return [Text.Encoding]::UTF8.GetString($plain)
    } finally {
        if ($key) { [Array]::Clear($key, 0, $key.Length) }
        if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
    }
}
