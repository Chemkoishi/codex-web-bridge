param(
    [Parameter(Mandatory)][ValidateSet('Import', 'Read')][string]$Action,
    [Parameter(Mandatory)][string]$SecretFile
)

$ErrorActionPreference = 'Stop'
if ($Action -eq 'Import') {
    $secret = Read-Host 'Device key from the Worker AGENT_KEY' -AsSecureString
} else {
    $secret = Get-Content -LiteralPath $SecretFile -Raw | ConvertTo-SecureString
}

$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
    $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    if ($key -cnotmatch '^[A-Za-z0-9_-]{43}$') {
        throw 'Use a 32-byte base64url key.'
    }
    if ($Action -eq 'Read') {
        [Console]::Out.Write($key)
        exit
    }

    $temporary = "$SecretFile.$([Guid]::NewGuid().ToString('N')).dpapi"
    [IO.File]::WriteAllText($temporary, ($secret | ConvertFrom-SecureString))
    try {
        if ([IO.File]::Exists($SecretFile)) {
            [IO.File]::Replace($temporary, $SecretFile, [NullString]::Value)
        } else {
            [IO.File]::Move($temporary, $SecretFile)
        }
    } finally {
        if ([IO.File]::Exists($temporary)) {
            [IO.File]::Delete($temporary)
        }
    }
    Write-Host 'Device key saved for this Windows user.'
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $secret.Dispose()
}
