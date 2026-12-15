# yt-dlp Chrome downloader installer for Windows.
#
# One-liner (PowerShell):
#   irm https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.ps1 | iex
#
# What it does:
#   - Downloads the release zip and installs the app into
#       %LOCALAPPDATA%\ytdlp-chrome-downloader\app
#     replacing only app\ on re-runs. runtime\ sits next to it for portable
#     tools, and config\downloads live elsewhere and are never touched here.
#   - Reuses Node.js 20 or newer from PATH. Otherwise it downloads Node.js
#     v22.14.0 (pinned LTS) for this architecture into runtime\node and runs
#     the installer with that node.exe.
#   - Reuses yt-dlp.exe from PATH when found. Otherwise it downloads the
#     standalone latest release yt-dlp.exe into runtime\bin\yt-dlp.exe.
#   - Reuses ffmpeg.exe from PATH when found. Otherwise it downloads a static
#     Windows ffmpeg build (BtbN FFmpeg-Builds latest) into runtime\bin and
#     extracts only ffmpeg.exe. If that fails it warns and continues without
#     --ffmpeg so the native installer can still search PATH and common
#     Windows tool folders.
#   - Runs scripts\install.mjs from app\ with --ytdlp and --ffmpeg. That writes
#     %APPDATA%\ytdlp-chrome-downloader\config.json, run-host.cmd and the host
#     manifest, and registers the HKCU native messaging keys. No admin rights
#     are needed.
#   - Prints the full extension folder for Chrome's Load unpacked step.
#
# Environment overrides:
#   YTDLP_DOWNLOADER_VERSION       Release version to install (default: 1.0.0)
#   YTDLP_DOWNLOADER_NODE_VERSION  Node.js version used when Node 20+ is absent
#                                  (default: 22.14.0)
#
# Requirements: Windows 10/11, Windows PowerShell 5.1 or PowerShell 7. The
# script uses only PowerShell 5.1-compatible syntax.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Windows PowerShell 5.1 needs TLS 1.2 for GitHub and nodejs.org downloads.
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
    Write-Verbose 'Could not set TLS 1.2 through ServicePointManager; continuing with the default.'
}

$Version = '1.0.0'
if ($env:YTDLP_DOWNLOADER_VERSION) { $Version = $env:YTDLP_DOWNLOADER_VERSION }
$NodeVersion = '22.14.0'
if ($env:YTDLP_DOWNLOADER_NODE_VERSION) { $NodeVersion = $env:YTDLP_DOWNLOADER_NODE_VERSION }

$ReleaseBase = "https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/download/v$Version"
$NodeDistBase = "https://nodejs.org/dist/v$NodeVersion"
$YtdlpUrl = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
$FfmpegBaseUrl = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'

if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set, so there is no user folder to install into.' }
if (-not $env:TEMP) { $env:TEMP = [System.IO.Path]::GetTempPath() }

$Root = Join-Path $env:LOCALAPPDATA 'ytdlp-chrome-downloader'
$AppDir = Join-Path $Root 'app'
$RuntimeDir = Join-Path $Root 'runtime'
$TempDir = Join-Path $env:TEMP ('ytdlp-install-' + [Guid]::NewGuid().ToString('N'))

function Get-RemoteFile {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$OutFile
    )
    $attempts = 3
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        try {
            Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
            return
        } catch {
            if ($attempt -eq $attempts) { throw $_ }
            Start-Sleep -Seconds (2 * $attempt)
        }
    }
}

function Test-ExeFile {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
        return ([System.IO.Path]::GetExtension($Path) -ieq '.exe')
    } catch {
        return $false
    }
}

function Find-CommandExe {
    param([string]$Name)
    $commands = @(Get-Command $Name -CommandType Application -All -ErrorAction SilentlyContinue)
    foreach ($command in $commands) {
        if ($null -eq $command) { continue }
        $source = $null
        if ($command.Source) { $source = [string]$command.Source }
        if ($source -and (Test-ExeFile -Path $source)) { return $source }
    }
    return $null
}

function Get-NodeMajor {
    param([string]$Exe)
    $major = 0
    $previous = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = @(& $Exe --version 2>$null)
        if ($LASTEXITCODE -ne 0 -or $output.Count -eq 0) { return 0 }
        $text = ([string]$output[0]).Trim()
        if ($text.StartsWith('v')) { $text = $text.Substring(1) }
        $parts = $text.Split('.')
        if ($parts.Length -eq 0) { return 0 }
        if ([int]::TryParse($parts[0], [ref]$major)) { return $major }
        return 0
    } catch {
        return 0
    } finally {
        $ErrorActionPreference = $previous
    }
}

try {
    New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

    # 1. Resolve Node.js 20+ from PATH, an existing runtime copy, or nodejs.org.
    $NodeExe = $null
    $nodeCommands = @(Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue)
    foreach ($nodeCommand in $nodeCommands) {
        if ($null -eq $nodeCommand) { continue }
        $nodeSource = $null
        if ($nodeCommand.Source) { $nodeSource = [string]$nodeCommand.Source }
        if ($nodeSource -and (Test-Path -LiteralPath $nodeSource -PathType Leaf)) {
            $nodeMajor = Get-NodeMajor -Exe $nodeSource
            if ($nodeMajor -ge 20) {
                $NodeExe = $nodeSource
                break
            }
        }
    }
    if ($NodeExe) {
        Write-Host "Using Node.js from $NodeExe"
    }

    $runtimeNodeDir = Join-Path $RuntimeDir 'node'
    $runtimeNodeExe = Join-Path $runtimeNodeDir 'node.exe'
    if (-not $NodeExe) {
        if (Test-Path -LiteralPath $runtimeNodeExe -PathType Leaf) {
            $runtimeNodeMajor = Get-NodeMajor -Exe $runtimeNodeExe
            if ($runtimeNodeMajor -ge 20) {
                $NodeExe = $runtimeNodeExe
                Write-Host "Using installed Node.js from $NodeExe"
            }
        }
    }

    if (-not $NodeExe) {
        $nodeArch = 'x64'
        if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
            $nodeArch = 'arm64'
        }
        $nodeZipName = "node-v$NodeVersion-win-$nodeArch.zip"
        $nodeZipUrl = "$NodeDistBase/$nodeZipName"
        $nodeZipPath = Join-Path $TempDir $nodeZipName
        Write-Host "Downloading Node.js v$NodeVersion from nodejs.org..."
        Get-RemoteFile -Url $nodeZipUrl -OutFile $nodeZipPath
        $nodeExtractDir = Join-Path $TempDir 'node'
        Expand-Archive -LiteralPath $nodeZipPath -DestinationPath $nodeExtractDir -Force
        $foundNode = Get-ChildItem -LiteralPath $nodeExtractDir -Recurse -Filter 'node.exe' -File | Select-Object -First 1
        if ($null -eq $foundNode) { throw 'The Node.js archive did not contain node.exe.' }
        $nodeSrcDir = Split-Path -Parent $foundNode.FullName
        New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
        if (Test-Path -LiteralPath $runtimeNodeDir) {
            Remove-Item -LiteralPath $runtimeNodeDir -Recurse -Force
        }
        Move-Item -LiteralPath $nodeSrcDir -Destination $runtimeNodeDir
        $runtimeNodeExe = Join-Path $runtimeNodeDir 'node.exe'
        Unblock-File -LiteralPath $runtimeNodeExe -ErrorAction SilentlyContinue
        if (-not (Test-Path -LiteralPath $runtimeNodeExe -PathType Leaf)) {
            throw "Node.js install failed: node.exe was not found at $runtimeNodeExe."
        }
        $NodeExe = $runtimeNodeExe
        Write-Host "Installed Node.js v$NodeVersion at $NodeExe"
    }

    # 2. Resolve yt-dlp.exe from PATH or download the latest standalone binary.
    $YtdlpExe = Find-CommandExe -Name 'yt-dlp'
    if ($YtdlpExe) {
        Write-Host "Using yt-dlp from $YtdlpExe"
    }
    if (-not $YtdlpExe) {
        $binDir = Join-Path $RuntimeDir 'bin'
        New-Item -ItemType Directory -Force -Path $binDir | Out-Null
        Write-Host 'Downloading yt-dlp...'
        $ytdlpTemp = Join-Path $TempDir 'yt-dlp.exe'
        Get-RemoteFile -Url $YtdlpUrl -OutFile $ytdlpTemp
        $ytdlpTarget = Join-Path $binDir 'yt-dlp.exe'
        Copy-Item -LiteralPath $ytdlpTemp -Destination $ytdlpTarget -Force
        Unblock-File -LiteralPath $ytdlpTarget -ErrorAction SilentlyContinue
        $YtdlpExe = $ytdlpTarget
        Write-Host "Installed yt-dlp at $YtdlpExe"
    }

    # 3. Resolve ffmpeg.exe from PATH or download a static Windows build.
    $FfmpegExe = Find-CommandExe -Name 'ffmpeg'
    if ($FfmpegExe) {
        Write-Host "Using ffmpeg from $FfmpegExe"
    }
    if (-not $FfmpegExe) {
        try {
            $ffmpegArch = 'win64'
            if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
                $ffmpegArch = 'winarm64'
            }
            $ffmpegZipName = "ffmpeg-master-latest-$ffmpegArch-gpl.zip"
            $ffmpegZipUrl = "$FfmpegBaseUrl/$ffmpegZipName"
            $ffmpegZipPath = Join-Path $TempDir $ffmpegZipName
            Write-Host 'Downloading ffmpeg (static Windows build, this can take a minute)...'
            Get-RemoteFile -Url $ffmpegZipUrl -OutFile $ffmpegZipPath
            Write-Host 'Extracting ffmpeg...'
            $ffmpegExtractDir = Join-Path $TempDir 'ffmpeg'
            Expand-Archive -LiteralPath $ffmpegZipPath -DestinationPath $ffmpegExtractDir -Force
            $foundFfmpeg = Get-ChildItem -LiteralPath $ffmpegExtractDir -Recurse -Filter 'ffmpeg.exe' -File | Select-Object -First 1
            if ($null -eq $foundFfmpeg) { throw 'The ffmpeg archive did not contain ffmpeg.exe.' }
            $binDir = Join-Path $RuntimeDir 'bin'
            New-Item -ItemType Directory -Force -Path $binDir | Out-Null
            $ffmpegTarget = Join-Path $binDir 'ffmpeg.exe'
            Copy-Item -LiteralPath $foundFfmpeg.FullName -Destination $ffmpegTarget -Force
            Unblock-File -LiteralPath $ffmpegTarget -ErrorAction SilentlyContinue
            $FfmpegExe = $ffmpegTarget
            Write-Host "Installed ffmpeg at $FfmpegExe"
        } catch {
            Write-Warning "Couldn't install ffmpeg automatically: $($_.Exception.Message)"
            Write-Warning 'Continuing without --ffmpeg; the native installer will search PATH and common Windows locations.'
            $FfmpegExe = $null
        }
    }

    # 4. Download and extract the release zip.
    $archiveName = "ytdlp-chrome-downloader-$Version-windows.zip"
    $archiveUrl = "$ReleaseBase/$archiveName"
    $archivePath = Join-Path $TempDir $archiveName
    Write-Host "Downloading yt-dlp Chrome downloader v$Version..."
    Get-RemoteFile -Url $archiveUrl -OutFile $archivePath
    $releaseExtractDir = Join-Path $TempDir 'release'
    Expand-Archive -LiteralPath $archivePath -DestinationPath $releaseExtractDir -Force
    $releaseDir = Join-Path $releaseExtractDir "ytdlp-chrome-downloader-$Version"
    $releaseInstaller = Join-Path (Join-Path $releaseDir 'scripts') 'install.mjs'
    if (-not (Test-Path -LiteralPath $releaseInstaller -PathType Leaf)) {
        $foundInstaller = Get-ChildItem -LiteralPath $releaseExtractDir -Recurse -Filter 'install.mjs' -File |
            Where-Object { $_.Directory.Name -eq 'scripts' } |
            Select-Object -First 1
        if ($null -eq $foundInstaller) { throw 'The release archive did not contain scripts\install.mjs.' }
        $releaseDir = Split-Path -Parent (Split-Path -Parent $foundInstaller.FullName)
    }

    # 5. Replace only app\. Never remove Root, runtime, config or downloads.
    Write-Host "Installing app files to $AppDir..."
    New-Item -ItemType Directory -Force -Path $Root | Out-Null
    $rootPrefix = $Root + [System.IO.Path]::DirectorySeparatorChar
    if (-not $AppDir.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to replace $AppDir because it is not inside $Root."
    }
    $appNew = Join-Path $Root 'app.new'
    $appOld = Join-Path $Root 'app.old'
    if (Test-Path -LiteralPath $appNew) {
        Remove-Item -LiteralPath $appNew -Recurse -Force
    }
    if (Test-Path -LiteralPath $appOld) {
        Remove-Item -LiteralPath $appOld -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $appNew | Out-Null
    Get-ChildItem -LiteralPath $releaseDir -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $appNew $_.Name) -Recurse -Force
    }
    if (Test-Path -LiteralPath $AppDir) {
        Move-Item -LiteralPath $AppDir -Destination $appOld
    }
    try {
        Move-Item -LiteralPath $appNew -Destination $AppDir
    } catch {
        if (Test-Path -LiteralPath $appOld) {
            Move-Item -LiteralPath $appOld -Destination $AppDir -ErrorAction SilentlyContinue
        }
        throw $_
    }
    if (Test-Path -LiteralPath $appOld) {
        Remove-Item -LiteralPath $appOld -Recurse -Force
    }

    # 6. Run the native host installer with the chosen Node and tools.
    Write-Host 'Running the native host installer...'
    $installerPath = Join-Path (Join-Path $AppDir 'scripts') 'install.mjs'
    $installerArgs = @($installerPath, '--ytdlp', $YtdlpExe)
    if ($FfmpegExe) { $installerArgs += @('--ffmpeg', $FfmpegExe) }
    & $NodeExe @installerArgs
    if ($LASTEXITCODE -ne 0) {
        throw "The native host installer failed with exit code $LASTEXITCODE. If it reported that ffmpeg was not found, install ffmpeg (for example with winget install Gyan.FFmpeg) and run this installer again."
    }

    $extensionDir = Join-Path $AppDir 'extension'
    Write-Host ''
    Write-Host 'Done. The native host is installed.'
    Write-Host ''
    Write-Host 'Extension folder:'
    Write-Host "  $extensionDir"
    Write-Host ''
    Write-Host 'Load the extension in Chrome:'
    Write-Host '  1. Open chrome://extensions'
    Write-Host '  2. Enable Developer mode'
    Write-Host '  3. Click Load unpacked'
    Write-Host "  4. Choose: $extensionDir"
    Write-Host ''
    Write-Host 'If the extension is already loaded from another folder, remove that old unpacked copy first;'
    Write-Host 'the pinned extension ID would otherwise collide.'
    Write-Host ''
    Write-Host 'To update later, run this installer again, then click Reload on the extension card.'
} finally {
    if (Test-Path -LiteralPath $TempDir) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
