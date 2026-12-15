param(
    [Parameter(Mandatory = $true)][ValidateSet('save', 'read', 'forget')][string]$Operation,
    [Parameter(Mandatory = $true)][ValidatePattern('^bdd-skills/test-account/v1/[a-f0-9]{64}$')][string]$Target,
    [Parameter(Mandatory = $true)][string]$NodePath
)

$ErrorActionPreference = 'Stop'

try {
    . "$PSScriptRoot/test-account-envelope.ps1"
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BddCredentialManager
{
    private const int Generic = 1;
    private const int LocalMachine = 2;
    private const int NotFound = 1168;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential
    {
        public int Flags, Type;
        public string TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public int CredentialBlobSize;
        public IntPtr CredentialBlob;
        public int Persist, AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias, UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWriteW(ref Credential credential, int flags);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDeleteW(string target, int type, int flags);
    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr credential);

    public static void Save(string target, string json)
    {
        int size = checked(json.Length * 2);
        if (size > 2560) throw new ArgumentException("Credential exceeds the Windows blob limit.");
        IntPtr buffer = Marshal.StringToCoTaskMemUni(json);
        try
        {
            var entry = new Credential {
                Type = Generic, TargetName = target, Persist = LocalMachine,
                CredentialBlob = buffer, CredentialBlobSize = size
            };
            if (!CredWriteW(ref entry, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally { Marshal.ZeroFreeCoTaskMemUnicode(buffer); }
    }

    public static string Read(string target)
    {
        IntPtr pointer;
        if (!CredReadW(target, Generic, 0, out pointer))
        {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return null;
            throw new Win32Exception(error);
        }
        try
        {
            var entry = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            return Marshal.PtrToStringUni(entry.CredentialBlob, entry.CredentialBlobSize / 2);
        }
        finally { CredFree(pointer); }
    }

    public static void Forget(string target)
    {
        if (CredDeleteW(target, Generic, 0)) return;
        int error = Marshal.GetLastWin32Error();
        if (error != NotFound) throw new Win32Exception(error);
    }
}
'@

    function Read-Secret([string]$Prompt) {
        $secret = Read-Host -Prompt $Prompt -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
            $secret.Dispose()
        }
    }

    switch ($Operation) {
        'save' {
            $username = Read-Secret 'Test account username'
            $password = Read-Secret 'Test account password'
            if (!$username -or !$password) { throw 'Username and password are required.' }
            $json = @{ username = $username; password = $password } | ConvertTo-Json -Compress
            $envelope = Convert-AccountEnvelope $NodePath $Target $json -Seal
            [BddCredentialManager]::Save($Target, $envelope)
        }
        'read' {
            if (![Console]::IsOutputRedirected) { throw 'Credential reads require an internal pipe.' }
            [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
            $envelope = [BddCredentialManager]::Read($Target)
            $json = 'null'
            if ($null -ne $envelope) {
                $json = Convert-AccountEnvelope $NodePath $Target $envelope
            }
            [Console]::Write($json)
        }
        'forget' { [BddCredentialManager]::Forget($Target) }
    }
} catch {
    [Console]::Error.WriteLine('Windows Credential Manager operation failed.')
    exit 1
}
