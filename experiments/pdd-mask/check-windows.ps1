# 核對 Windows 產品編譯選項並從實際組件呼叫判斷式。參照值先擴大到 Int64 避免溢位。
$ErrorActionPreference = 'Stop'
$source = Join-Path (Get-Location) 'skills/bdd-local-test/scripts/lib/mask-rectangles.cs'
$exe = Join-Path ([IO.Path]::GetTempPath()) ('mask-' + [guid]::NewGuid() + '.exe')
try {
    & "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /noconfig /target:exe /optimize+ /r:System.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll "/out:$exe" $source
    if ($LASTEXITCODE) { throw 'compile' }
    $assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exe))
    $type = $assembly.GetType('MaskRectangles', $true)
    $area = $type.GetMethod('HasArea')
    $values = [int[]]@([int]::MinValue,-1,0,1,2,[int]::MaxValue)
    $count = 0
    foreach ($x in $values) { foreach ($y in $values) {
        foreach ($right in $values) { foreach ($bottom in $values) {
            $expected = ([long]$right - $x -gt 0) -and ([long]$bottom - $y -gt 0)
            if ($area.Invoke($null, @($x,$y,$right,$bottom)) -ne $expected) { throw 'area' }
            $count++
        }}
    }}
    if ($count -ne 1296) { throw 'cases' }
    Write-Output "Windows Release cases=$count source=$((Get-FileHash $source).Hash) IL=$([Convert]::ToBase64String($area.GetMethodBody().GetILAsByteArray()))"
} finally {
    if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe }
}
