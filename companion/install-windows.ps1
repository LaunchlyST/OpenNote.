# Desknoty Creator companion: one-time setup for Windows.
# Run from the unzipped folder:  right-click > Run with PowerShell  (or start-windows.bat does it for you).
# It checks Windows, virtualisation, Node.js, Java and the Android SDK (ADB, emulator,
# an Android version), installs the companion's packages, pairs this PC with your Creator dashboard and adds Start menu shortcuts.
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

# ---------- 2. Windows version and hardware ----------
Step 'Checking this computer'
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
Write-Host "$($os.Caption) (build $build)"
if ($build -lt 19041) { Write-Host 'Windows 10 version 2004 or newer (or Windows 11) is needed for fast Android phones.' -ForegroundColor Yellow }
$ramGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$freeGB = [math]::Round((Get-PSDrive -Name ($env:LOCALAPPDATA.Substring(0,1))).Free / 1GB)
Write-Host "$($cpu.Name), $($cpu.NumberOfLogicalProcessors) threads, $ramGB GB memory, $freeGB GB free disk"
if ($ramGB -lt 8) { Write-Host 'Under 8 GB of memory: one phone at a time is realistic.' -ForegroundColor Yellow }
if ($freeGB -lt 20) { Write-Host 'Less than 20 GB free disk: each Android version needs about 2 GB and each phone 4-10 GB.' -ForegroundColor Yellow }

# ---------- 3. Hardware virtualisation (WHPX) ----------
Step 'Checking virtualisation'
$fw = $cpu.VirtualizationFirmwareEnabled
$hv = (Get-CimInstance -ClassName Win32_ComputerSystem).HypervisorPresent
if ($hv) { Write-Host 'Hypervisor is running: Android phones run at full speed.' -ForegroundColor Green }
else {
  if ($fw -eq $false) { Write-Host 'Virtualisation (Intel VT-x / AMD-V, sometimes called SVM) is OFF in your BIOS/UEFI. Turn it on there, then run this again.' -ForegroundColor Yellow }
  Write-Host 'Android phones need "Windows Hypervisor Platform" for full speed.'
  if (Ask 'Turn on Windows Hypervisor Platform now? (needs administrator approval and a restart)') {
    Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-Command','Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All -NoRestart'
    Write-Host 'Done. Restart Windows after setup finishes.' -ForegroundColor Yellow
  }
}

# ---------- 4. Java (needed by Google's Android SDK tools) ----------
Step 'Checking Java'
$java = Get-Command java -ErrorAction SilentlyContinue
$javaOk = $false
if ($java) { $jv = (& java -version 2>&1 | Select-Object -First 1) -replace '.*version "([0-9]+).*', '$1'; $javaOk = ([int]$jv) -ge 17; Write-Host "Found Java $jv" }
if (-not $javaOk) {
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask 'Java 17 (free, Eclipse Temurin) is needed to download Android versions. Install it with winget?')) {
    winget install --id EclipseAdoptium.Temurin.17.JRE -e --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  } else { Write-Host 'Without Java you can still use phones made in Android Studio.' -ForegroundColor Yellow }
}

# ---------- 5. Android SDK: command-line tools, ADB, emulator ----------
Step 'Checking Android tools'
$sdk = $env:ANDROID_SDK_ROOT
if (-not $sdk) { $sdk = $env:ANDROID_HOME }
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
New-Item -ItemType Directory -Force -Path $sdk | Out-Null
[Environment]::SetEnvironmentVariable('ANDROID_SDK_ROOT', $sdk, 'User'); $env:ANDROID_SDK_ROOT = $sdk
$sdkmanager = Join-Path $sdk 'cmdline-tools\latest\bin\sdkmanager.bat'
if (-not (Test-Path -LiteralPath $sdkmanager)) {
  if (Ask "Download Google's Android command-line tools (free) into $sdk ?") {
    # The current download link is read from Google's own package list, so it never goes stale.
    $xml = (Invoke-WebRequest -UseBasicParsing -Uri 'https://dl.google.com/android/repository/repository2-3.xml').Content
    $m = [regex]::Match($xml, '<remotePackage path="cmdline-tools;latest">[\s\S]*?(commandlinetools-win-\d+_latest\.zip)')
    if (-not $m.Success) { throw 'Could not find the Android command-line tools download.' }
    $zip = Join-Path $env:TEMP $m.Groups[1].Value
    Invoke-WebRequest -UseBasicParsing -Uri ('https://dl.google.com/android/repository/' + $m.Groups[1].Value) -OutFile $zip
    $tmp = Join-Path $env:TEMP 'desknoty-cmdline-tools'; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    New-Item -ItemType Directory -Force -Path (Join-Path $sdk 'cmdline-tools') | Out-Null
    Remove-Item -Recurse -Force (Join-Path $sdk 'cmdline-tools\latest') -ErrorAction SilentlyContinue
    Move-Item (Join-Path $tmp 'cmdline-tools') (Join-Path $sdk 'cmdline-tools\latest')
    Remove-Item -LiteralPath $zip
  }
}
if ((Test-Path -LiteralPath $sdkmanager) -and (Get-Command java -ErrorAction SilentlyContinue)) {
  $need = @()
  if (-not (Test-Path (Join-Path $sdk 'platform-tools\adb.exe'))) { $need += 'platform-tools' }
  if (-not (Test-Path (Join-Path $sdk 'emulator\emulator.exe'))) { $need += 'emulator' }
  $hasImage = Test-Path (Join-Path $sdk 'system-images')
  if (-not $hasImage) {
    Write-Host 'No Android version is installed yet. Recommended: Android 14 with Google Play (about 1.6 GB).'
    if (Ask 'Download Android 14 with Google Play now? You accept the Android SDK License (developer.android.com/studio/terms).') { $need += 'system-images;android-34;google_apis_playstore;x86_64' }
  }
  if ($need.Count) {
    Write-Host "Installing: $($need -join ', ')"
    $yes = ('y' + [Environment]::NewLine) * 20
    $yes | & $sdkmanager "--sdk_root=$sdk" @need
    if ($LASTEXITCODE -ne 0) { Write-Host 'Some Android downloads failed. You can retry later from Creator (New phone > Android version).' -ForegroundColor Yellow }
  } else { Write-Host 'Android tools are installed.' }
} elseif (-not (Test-Path -LiteralPath (Join-Path $sdk 'platform-tools\adb.exe'))) {
  if (Ask 'Download just ADB (platform-tools) so the companion can reach phones?') {
    $zip = Join-Path $env:TEMP 'platform-tools-latest-windows.zip'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile $zip
    Expand-Archive -LiteralPath $zip -DestinationPath $sdk -Force; Remove-Item -LiteralPath $zip
  }
}
$emu = Join-Path $sdk 'emulator\emulator.exe'
if (Test-Path -LiteralPath $emu) { Write-Host 'Emulator acceleration check:'; & $emu -accel-check 2>&1 | Select-Object -Last 2 | ForEach-Object { Write-Host "  $_" } }

# ---------- 6. FFmpeg (video editor, conversions) ----------
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask 'Install FFmpeg (free) for the video editor and media conversions?')) {
    winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
  }
}

# ---------- 7. Packages ----------
Step 'Installing the companion packages'
& npm install --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }

# ---------- 8. Pairing ----------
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

# ---------- 9. Shortcuts ----------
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
