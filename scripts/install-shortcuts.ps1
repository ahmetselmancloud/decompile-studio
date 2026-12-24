param(
    [string]$ExePath = "",
    [switch]$NoStartup,
    [switch]$NoStartMenu
)

$ErrorActionPreference = "Stop"

if (-not $ExePath) {
    $ExePath = Join-Path $PSScriptRoot "..\release\Decompile Studio-win32-x64\Decompile Studio.exe"
}
$ExePath = [System.IO.Path]::GetFullPath($ExePath)
if (-not (Test-Path $ExePath)) {
    throw "Uygulama bulunamadi: $ExePath - once 'npm run package' calistirin."
}

$appDir = Split-Path -Parent $ExePath
$icoInApp = Join-Path $appDir "resources\app\ui\assets\app-icon.ico"
$iconLocation = if (Test-Path $icoInApp) { "$icoInApp,0" } else { "$ExePath,0" }
$shell = New-Object -ComObject WScript.Shell

function New-AppShortcut([string]$linkPath) {
    if (Test-Path $linkPath) {
        Remove-Item -Force $linkPath
    }
    $shortcut = $shell.CreateShortcut($linkPath)
    $shortcut.TargetPath = $ExePath
    $shortcut.WorkingDirectory = $appDir
    $shortcut.IconLocation = $iconLocation
    $shortcut.Description = "Decompile Studio"
    $shortcut.WindowStyle = 1
    $shortcut.Save()
    Write-Output "  OK: $linkPath (Icon: $iconLocation)"
}

$desktop = [Environment]::GetFolderPath("Desktop")
New-AppShortcut (Join-Path $desktop "Decompile Studio.lnk")

if (-not $NoStartMenu) {
    $startMenu = Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs"
    New-Item -ItemType Directory -Force -Path $startMenu | Out-Null
    New-AppShortcut (Join-Path $startMenu "Decompile Studio.lnk")
}

if (-not $NoStartup) {
    $startup = [Environment]::GetFolderPath("Startup")
    New-AppShortcut (Join-Path $startup "Decompile Studio.lnk")
}

# Flush Windows Explorer shell icon cache so Desktop & Start Menu reflect the new icon immediately
try {
    Add-Type -Namespace Win32 -Name ShellNotify -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("shell32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto, SetLastError = true)]
public static extern void SHChangeNotify(int wEventId, int uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);
"@ -ErrorAction SilentlyContinue
    [Win32.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [System.IntPtr]::Zero, [System.IntPtr]::Zero)
} catch {
    # Non-fatal
}

try {
    $ie4 = Join-Path $env:SystemRoot "System32\ie4uinit.exe"
    if (Test-Path $ie4) {
        Start-Process -FilePath $ie4 -ArgumentList "-show" -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
    }
} catch {
    # Non-fatal
}

Write-Output "Kisayollar hazir ve ikon onbellegi yenilendi. Hedef: $ExePath"
