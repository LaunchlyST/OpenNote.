# Desknoty Creator companion: one-time setup for Windows.
# Run from the unzipped folder:  right-click > Run with PowerShell  (or start-windows.bat does it for you).
# It checks for Node.js and Android platform-tools (ADB), installs the companion's
# packages, pairs this PC with your Creator dashboard and adds Start menu shortcuts.
# Nothing is installed without asking first.

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Ask([string]$question) {
  $a = Read-Host "$question [Y/n]"
  return ($a -eq '' -or $a -match '^[Yy]')
}
function Step([string]$text) { Write-Host ''; Write-Host "== $text" -ForegroundColor Cyan }

# ---------- 1. Node.js 20 or newer ----------
Step 'Checking Node.js'
$node = Get-Command node -ErrorAction SilentlyContinue
$nodeOk = $false
if ($node) {
  $v = (& node --version) -replace '^v', ''
  $nodeOk = ([int]($v.Split('.')[0])) -ge 20
  Write-Host "Found Node.js $v"
}
if (-not $nodeOk) {
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask 'Node.js 20+ is needed. Install Node.js LTS now with winget?')) {
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  } else {
    Write-Host 'Install Node.js LTS from https://nodejs.org, then run this again.' -ForegroundColor Yellow
    exit 1
  }
}

# ---------- 2. Android SDK platform-tools (adb) ----------
Step 'Checking Android tools'
$sdk = $env:ANDROID_SDK_ROOT
if (-not $sdk) { $sdk = $env:ANDROID_HOME }
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$adb = Join-Path $sdk 'platform-tools\adb.exe'
if (Test-Path -LiteralPath $adb) {
  Write-Host "Found ADB in $sdk"
} elseif (Ask "ADB (Android platform-tools, free from Google) was not found. Download it into $sdk now?") {
  New-Item -ItemType Directory -Force -Path $sdk | Out-Null
  $zip = Join-Path $env:TEMP 'platform-tools-latest-windows.zip'
  Invoke-WebRequest -UseBasicParsing -Uri 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile $zip
  Expand-Archive -LiteralPath $zip -DestinationPath $sdk -Force
  Remove-Item -LiteralPath $zip
  Write-Host "Installed ADB in $sdk"
} else {
  Write-Host 'Without ADB the companion cannot reach any phone. Android Studio also installs it.' -ForegroundColor Yellow
}
if (-not (Test-Path -LiteralPath (Join-Path $sdk 'emulator\emulator.exe'))) {
  Write-Host 'Tip: to create virtual phones on this PC, install Android Studio (free), open Device Manager once and download a system image. Real phones and existing emulators work without it.'
}

# ---------- 3. Hardware acceleration ----------
Step 'Checking virtualisation'
try {
  $hv = (Get-CimInstance -ClassName Win32_ComputerSystem).HypervisorPresent
  if ($hv) { Write-Host 'A hypervisor is running: emulators run at full speed.' }
  else { Write-Host 'No hypervisor detected. For fast emulators, turn on "Windows Hypervisor Platform" in Windows Features and enable virtualisation (VT-x / AMD-V) in your BIOS.' -ForegroundColor Yellow }
} catch { Write-Host 'Could not check virtualisation.' }

# ---------- 4. Packages ----------
Step 'Installing the companion packages'
& npm install --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }

# ---------- 5. Pairing ----------
Step 'Pairing with your Creator dashboard'
$status = & node companion.mjs status
if ($status -match '^Paired') {
  Write-Host $status
  $pair = Ask 'Pair again with a new code?'
} else { $pair = $true }
if ($pair) {
  Write-Host 'In Creator, open Connected Computers and click "Get pairing code".'
  $code = (Read-Host 'Pairing code').Trim()
  $server = (Read-Host 'Desknoty address [https://desknoty.com]').Trim()
  if (-not $server) { $server = 'https://desknoty.com' }
  $name = (Read-Host "Name for this computer [$env:COMPUTERNAME]").Trim()
  if (-not $name) { $name = $env:COMPUTERNAME }
  & node companion.mjs pair $code --server $server --name $name
  if ($LASTEXITCODE -ne 0) { throw 'Pairing failed. Get a fresh code in Creator and run this again.' }
}

# ---------- 6. Shortcuts ----------
Step 'Shortcuts'
$shell = New-Object -ComObject WScript.Shell
$programs = [Environment]::GetFolderPath('Programs')
$lnk = $shell.CreateShortcut((Join-Path $programs 'Desknoty Creator companion.lnk'))
$lnk.TargetPath = Join-Path $PSScriptRoot 'start-windows.bat'
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.Save()
Write-Host 'Added "Desknoty Creator companion" to the Start menu.'
if (Ask 'Start the companion automatically when you sign in to Windows?') {
  $startup = [Environment]::GetFolderPath('Startup')
  $s = $shell.CreateShortcut((Join-Path $startup 'Desknoty Creator companion.lnk'))
  $s.TargetPath = Join-Path $PSScriptRoot 'start-windows.bat'
  $s.WorkingDirectory = $PSScriptRoot
  $s.WindowStyle = 7
  $s.Save()
  Write-Host 'It will start when you sign in. Remove it from shell:startup to undo.'
}

Step 'Done'
Write-Host 'Starting the companion now. Keep this window open while you use Creator.'
& node companion.mjs run
