# 只載入判定函式，不需系統事件權限或可見 Terminal。
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '../scripts/terminal-source.ps1'
$tree = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $source).Path,[ref]$null,[ref]$null)
$definition = $tree.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Resolve-TerminalRequester'},$true)
$resolve = [scriptblock]::Create('param($Activity,$sources,$missing) '+$definition.Body.Extent.Text.Trim().Substring(1).TrimEnd('}'))
$a = [pscustomobject]@{pid=100;targetConfirmed=$true}
$b = [pscustomobject]@{pid=101;targetConfirmed=$false}
$id = [Guid]::NewGuid()
if ((& $resolve $id @($a,$a) @()).requesterPid -ne 100) { throw '一致來源未辨識' }
if ((& $resolve $id @($a,$b) @()).requesterPid) { throw '衝突誤判' }
if ((& $resolve $id @($b) @()).requesterPid) { throw '未核對目標' }
if ((& $resolve $id @($a) @('missing')).requesterPid) { throw '通道缺失誤判' }
if ((& $resolve $id @() @()).requesterPid) { throw '空事件誤判' }
