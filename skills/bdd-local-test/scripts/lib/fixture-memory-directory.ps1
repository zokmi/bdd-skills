# 只建立或驗證目前使用者的固定私有目錄，不變更既有目錄權限。
$ErrorActionPreference = 'Stop'
try {
    $dir = [IO.Path]::Combine($env:LOCALAPPDATA, 'bdd-skills-fixtures-v1')
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rights = [Security.AccessControl.FileSystemRights]::FullControl
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    if (-not [IO.Directory]::Exists($dir)) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.SetOwner($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, $inherit, 'None', 'Allow'))
        [void][IO.Directory]::CreateDirectory($dir, $acl)
    }
    if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
    $current = [IO.Directory]::GetAccessControl($dir)
    $rules = $current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (-not $current.AreAccessRulesProtected -or $current.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne $rights -or $rules[0].InheritanceFlags -ne $inherit -or
        $rules[0].PropagationFlags -ne 'None') { exit 1 }
} catch {
    exit 1
}
