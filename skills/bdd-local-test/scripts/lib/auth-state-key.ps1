param(
    [Parameter(Mandatory = $true)][ValidateSet('wrap','unwrap')][string]$Action,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{64}$')][string]$Id,
    [ValidateSet('bdd-state-v1','bdd-fixture-v1')][string]$Purpose = 'bdd-state-v1'
)

$ErrorActionPreference = 'Stop'
try {
    Add-Type -AssemblyName System.Security
    if (![Console]::IsInputRedirected -or ![Console]::IsOutputRedirected) { throw 'Pipes required' }
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $entropy = [Text.Encoding]::ASCII.GetBytes("$Purpose/$Id")
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($Action -eq 'wrap') {
        $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
    } else {
        $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope)
    }
    [Console]::Write([Convert]::ToBase64String($result))
} catch {
    exit 1
} finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($result) { [Array]::Clear($result, 0, $result.Length) }
}
