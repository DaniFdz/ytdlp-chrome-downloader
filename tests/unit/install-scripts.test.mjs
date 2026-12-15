import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, '..', '..');

function readText(relativePath) {
  return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

const installSh = readText('install.sh');
const installPs1 = readText('install.ps1');
const readme = readText('README.md');
const pkg = JSON.parse(readText('package.json'));
const constants = JSON.parse(readText('shared/constants.json'));

const bashProbe = spawnSync('bash', ['-c', 'exit 0'], { encoding: 'utf8' });
const bashAvailable = !bashProbe.error && bashProbe.status === 0;

function defaultVersionFromSh(text) {
  const match = text.match(/VERSION="\$\{YTDLP_DOWNLOADER_VERSION:-([^}]+)\}"/);
  assert.ok(match, 'install.sh must define VERSION with a default');
  return match[1];
}

test(
  'install.sh passes bash -n syntax validation',
  { skip: bashAvailable ? false : 'bash is not available on this host' },
  () => {
    const result = spawnSync('bash', ['-n', path.join(projectRoot, 'install.sh')], {
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `bash -n failed: ${result.stderr}`);
  },
);

test('install.sh covers release download, OS/arch mapping, stable paths and tool auto-install', () => {
  assert.ok(installSh.startsWith('#!/usr/bin/env bash'));
  assert.ok(installSh.includes('set -euo pipefail'));
  assert.ok(installSh.includes('YTDLP_DOWNLOADER_VERSION'));
  assert.ok(installSh.includes('YTDLP_DOWNLOADER_NODE_VERSION'));
  assert.ok(installSh.includes('NODE_VERSION="${YTDLP_DOWNLOADER_NODE_VERSION:-22.14.0}"'));
  assert.ok(Number(installSh.match(/YTDLP_DOWNLOADER_NODE_VERSION:-(\d+)/)[1]) >= 20);

  // Release URL and archive naming must match the published release assets.
  assert.ok(
    installSh.includes('https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/download/v${VERSION}'),
  );
  assert.ok(installSh.includes('ytdlp-chrome-downloader-${VERSION}-${OS}.tar.gz'));

  // OS and architecture mapping.
  assert.ok(installSh.includes('Unsupported operating system'));
  assert.ok(installSh.includes('Unsupported architecture'));
  assert.match(installSh, /linux:x86_64\|linux:amd64\)\s*\n\s*NODE_ARCH="x64"\s*\n\s*YTDLP_ASSET="yt-dlp_linux"/);
  assert.match(
    installSh,
    /linux:aarch64\|linux:arm64\)\s*\n\s*NODE_ARCH="arm64"\s*\n\s*YTDLP_ASSET="yt-dlp_linux_aarch64"/,
  );
  assert.match(installSh, /macos:x86_64\|macos:amd64\)\s*\n\s*NODE_ARCH="x64"\s*\n\s*YTDLP_ASSET="yt-dlp_macos"/);
  assert.match(installSh, /macos:arm64\)\s*\n\s*NODE_ARCH="arm64"\s*\n\s*YTDLP_ASSET="yt-dlp_macos"/);

  // Stable app and runtime folders, temp folder cleanup and download tools.
  assert.ok(installSh.includes('ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader"'));
  assert.ok(installSh.includes('ROOT="$HOME/Library/Application Support/ytdlp-chrome-downloader"'));
  assert.ok(installSh.includes('APP_DIR="$ROOT/app"'));
  assert.ok(installSh.includes('RUNTIME_DIR="$ROOT/runtime"'));
  assert.ok(installSh.includes('mktemp -d "$TMP_BASE/ytdlp-chrome-downloader-install.XXXXXX"'));
  assert.ok(installSh.includes('trap cleanup EXIT'));
  assert.ok(installSh.includes('command -v curl'));
  assert.ok(installSh.includes('command -v wget'));

  // Node, yt-dlp and ffmpeg download sources and package managers.
  assert.ok(installSh.includes('https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE_NAME}.tar.gz'));
  assert.ok(installSh.includes('node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}'));
  assert.ok(installSh.includes('https://github.com/yt-dlp/yt-dlp/releases/latest/download'));
  assert.ok(installSh.includes('"$RUNTIME_DIR/node/bin/node"'));
  assert.ok(installSh.includes('"$RUNTIME_DIR/bin/yt-dlp"'));
  for (const snippet of [
    'sudo "$@"',
    'run_privileged apt-get update',
    'run_privileged apt-get install -y ffmpeg',
    'run_privileged dnf install -y ffmpeg',
    'run_privileged pacman -S --needed --noconfirm ffmpeg',
    'run_privileged zypper --non-interactive install ffmpeg',
    'NONINTERACTIVE=1 /bin/bash -c',
    '"$brew" install ffmpeg',
  ]) {
    assert.ok(installSh.includes(snippet), `install.sh should include: ${snippet}`);
  }

  // Native installer invocation and manual Load unpacked step.
  assert.ok(
    installSh.includes(
      '( cd "$APP_DIR" && "$NODE_BIN" scripts/install.mjs --ytdlp "$YTDLP_BIN" --ffmpeg "$FFMPEG_BIN" </dev/null )',
    ),
  );
  assert.ok(installSh.includes('( cd "$APP_DIR" && "$NODE_BIN" scripts/install.mjs --ytdlp "$YTDLP_BIN" </dev/null )'));
  assert.ok(installSh.includes('EXTENSION_DIR="$APP_DIR/extension"'));
  assert.ok(installSh.includes('chrome://extensions'));
  assert.ok(installSh.includes('Enable Developer mode'));
  assert.ok(installSh.includes('Click Load unpacked'));
  assert.ok(installSh.includes('remove that old unpacked copy first'));

  // Safe when piped into bash: no reads from stdin.
  assert.equal(/^\s*read\b/m.test(installSh), false, 'install.sh must not read from stdin');
  assert.equal(installSh.includes('/dev/tty'), false);
});

test('install.sh stays Bash 3.2 compatible and removes only managed paths', () => {
  for (const forbidden of ['mapfile', 'readarray', 'declare -A', 'local -n', ';;&', '&>>']) {
    assert.equal(installSh.includes(forbidden), false, `Bash 4+ feature found: ${forbidden}`);
  }
  assert.equal(/\$\{[A-Za-z_][A-Za-z0-9_]*,,/.test(installSh), false, 'lowercase expansion is Bash 4+');
  assert.equal(/\$\{[A-Za-z_][A-Za-z0-9_]*\^\^/.test(installSh), false, 'uppercase expansion is Bash 4+');

  const removeLines = installSh
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^rm -rf\b/.test(line));
  assert.ok(removeLines.length >= 4, 'expected explicit rm -rf cleanup lines');
  const allowed = /^rm -rf "\$(TMP_DIR|APP_DIR|APP_DIR\.new|APP_DIR\.old|RUNTIME_DIR\/node)"( "\$(APP_DIR\.old)")?$/;
  for (const line of removeLines) {
    assert.match(line, allowed, `unsafe rm -rf target: ${line}`);
  }
  assert.equal(
    removeLines.some((line) => /"(\$ROOT|\$HOME|\$XDG_DATA_HOME|\$XDG_CONFIG_HOME)"/.test(line)),
    false,
  );
});

test('install.ps1 is PowerShell 5.1 compatible with balanced syntax', () => {
  assert.ok(installPs1.includes("$ErrorActionPreference = 'Stop'"));
  assert.ok(installPs1.includes("$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(installPs1.includes('[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12'));
  assert.ok(installPs1.includes('Invoke-WebRequest'));
  assert.ok(installPs1.includes('-UseBasicParsing'));
  assert.ok(installPs1.includes('$LASTEXITCODE'));
  assert.ok(installPs1.includes('Expand-Archive'));
  assert.ok(installPs1.includes('Unblock-File'));

  for (const forbidden of [' ?? ', '?.', '?[', '-AsHashtable', '-Parallel']) {
    assert.equal(installPs1.includes(forbidden), false, `PowerShell 7-only syntax found: ${forbidden}`);
  }

  // PowerShell 5.1 Join-Path only accepts two path arguments; nested calls are used instead.
  const joinArgsPattern =
    /Join-Path\s+(?:\$[\w:]+|'[^']*'|"[^"]*")\s+(?:\$[\w:]+|'[^']*'|"[^"]*")\s+(?:\$[\w:]+|'[^']*'|"[^"]*")/;
  for (const line of installPs1.split('\n').filter((entry) => entry.includes('Join-Path'))) {
    assert.equal(joinArgsPattern.test(line), false, `multi-argument Join-Path is PowerShell 6+: ${line.trim()}`);
  }

  const count = (text, needle) => text.split(needle).length - 1;
  assert.equal(count(installPs1, '{'), count(installPs1, '}'), 'unbalanced braces in install.ps1');
  assert.equal(count(installPs1, '('), count(installPs1, ')'), 'unbalanced parentheses in install.ps1');
  assert.equal(count(installPs1, '['), count(installPs1, ']'), 'unbalanced brackets in install.ps1');
});

test('install.ps1 covers Windows paths, auto-installed tools and native installer failure handling', () => {
  assert.ok(installPs1.includes("$Version = '1.0.0'"));
  assert.ok(installPs1.includes('$env:YTDLP_DOWNLOADER_VERSION'));
  assert.ok(installPs1.includes("$NodeVersion = '22.14.0'"));
  assert.ok(installPs1.includes('$env:YTDLP_DOWNLOADER_NODE_VERSION'));
  assert.ok(Number(installPs1.match(/\$NodeVersion = '(\d+)/)[1]) >= 20);

  // Paths and temp cleanup.
  assert.ok(installPs1.includes("$Root = Join-Path $env:LOCALAPPDATA 'ytdlp-chrome-downloader'"));
  assert.ok(installPs1.includes("$AppDir = Join-Path $Root 'app'"));
  assert.ok(installPs1.includes("$RuntimeDir = Join-Path $Root 'runtime'"));
  assert.ok(installPs1.includes("$TempDir = Join-Path $env:TEMP ('ytdlp-install-' + [Guid]::NewGuid().ToString('N'))"));
  assert.ok(installPs1.includes('} finally {'));
  assert.ok(installPs1.includes('Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue'));
  assert.ok(installPs1.includes('Refusing to replace $AppDir because it is not inside $Root.'));
  assert.ok(installPs1.includes("$appNew = Join-Path $Root 'app.new'"));
  assert.ok(installPs1.includes("$appOld = Join-Path $Root 'app.old'"));

  // Release archive, Node, yt-dlp and ffmpeg sources and targets.
  assert.ok(installPs1.includes('https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/download/v$Version'));
  assert.ok(installPs1.includes('ytdlp-chrome-downloader-$Version-windows.zip'));
  assert.ok(installPs1.includes('https://nodejs.org/dist/v$NodeVersion'));
  assert.ok(installPs1.includes('node-v$NodeVersion-win-$nodeArch.zip'));
  assert.ok(installPs1.includes('PROCESSOR_ARCHITECTURE'));
  assert.ok(installPs1.includes('ARM64'));
  assert.ok(installPs1.includes("$runtimeNodeDir = Join-Path $RuntimeDir 'node'"));
  assert.ok(installPs1.includes("Join-Path $runtimeNodeDir 'node.exe'"));
  assert.ok(installPs1.includes("Join-Path $RuntimeDir 'bin'"));
  assert.ok(installPs1.includes("'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'"));
  assert.ok(installPs1.includes('https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'));
  assert.ok(installPs1.includes('ffmpeg-master-latest-$ffmpegArch-gpl.zip'));
  assert.ok(installPs1.includes("Join-Path $binDir 'yt-dlp.exe'"));
  assert.ok(installPs1.includes("Join-Path $binDir 'ffmpeg.exe'"));

  // Native installer invocation, exit code check and printed Load unpacked step.
  assert.ok(installPs1.includes("'--ytdlp'"));
  assert.ok(installPs1.includes("'--ffmpeg'"));
  assert.ok(installPs1.includes('& $NodeExe @installerArgs'));
  assert.ok(installPs1.includes('if ($LASTEXITCODE -ne 0)'));
  assert.ok(installPs1.includes('throw "The native host installer failed with exit code $LASTEXITCODE.'));
  assert.ok(installPs1.includes("$extensionDir = Join-Path $AppDir 'extension'"));
  assert.ok(installPs1.includes('chrome://extensions'));
  assert.ok(installPs1.includes('Enable Developer mode'));
  assert.ok(installPs1.includes('Click Load unpacked'));
  assert.ok(installPs1.includes('remove that old unpacked copy first'));

  // Only app/, the runtime node folder and the temp folder may be removed.
  const removeLines = installPs1
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^Remove-Item\b/.test(line));
  assert.ok(removeLines.length >= 5, 'expected explicit Remove-Item cleanup lines');
  for (const line of removeLines) {
    assert.ok(/\$(TempDir|AppDir|appNew|appOld|runtimeNodeDir)\b/.test(line), `unexpected Remove-Item target: ${line}`);
    assert.equal(
      /\$(Root|env:LOCALAPPDATA|env:APPDATA|env:USERPROFILE)\b/.test(line),
      false,
      `unsafe Remove-Item target: ${line}`,
    );
  }
});

test('README Quick install shows the public one-liners, install locations and manual Load unpacked step', () => {
  const curlLine =
    'curl -fsSL https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.sh | bash';
  const psLine =
    'irm https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.ps1 | iex';
  assert.ok(readme.includes(curlLine), 'README must include the Linux/macOS one-liner');
  assert.ok(readme.includes(psLine), 'README must include the Windows PowerShell one-liner');

  const quickIndex = readme.indexOf('## Quick install');
  assert.ok(quickIndex > 0, 'README must have a Quick install section');
  assert.ok(quickIndex < readme.indexOf('## Requirements'), 'Quick install should be near the top');
  assert.ok(quickIndex < readme.indexOf('## Install'));

  const nextHeading = readme.indexOf('\n## ', quickIndex + 1);
  const quickSection = readme.slice(quickIndex, nextHeading > quickIndex ? nextHeading : readme.length);
  for (const snippet of [
    '${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader',
    '~/Library/Application Support/ytdlp-chrome-downloader',
    '%LOCALAPPDATA%\\ytdlp-chrome-downloader',
    'runtime/',
    'Node.js 20 or newer',
    'yt-dlp',
    'ffmpeg',
    'apt-get',
    'Homebrew',
    'sudo',
    'chrome://extensions',
    'Enable Developer mode',
    'Load unpacked',
    'remove that old unpacked copy first',
    'pinned extension ID',
    'YTDLP_DOWNLOADER_VERSION',
    'YTDLP_DOWNLOADER_NODE_VERSION',
  ]) {
    assert.ok(quickSection.includes(snippet), `Quick install section should mention: ${snippet}`);
  }
});

test('README keeps the manual archive install below Quick install', () => {
  const quickIndex = readme.indexOf('## Quick install');
  const manualIndex = readme.indexOf('## Install');
  assert.ok(quickIndex > 0);
  assert.ok(manualIndex > quickIndex, 'manual archive install should stay below Quick install');
  for (const snippet of [
    'From a GitHub release archive, extract it',
    'ytdlp-chrome-downloader-1.0.0',
    'node scripts/install.mjs',
    '### 1. Install the native host',
    '### 2. Load the unpacked extension',
  ]) {
    assert.ok(readme.includes(snippet), `manual install section should keep: ${snippet}`);
  }
});

test('installer defaults, package version and shared constants stay in sync', () => {
  assert.equal(defaultVersionFromSh(installSh), pkg.version);
  assert.equal(pkg.version, constants.extensionVersion);
  const psVersion = installPs1.match(/\$Version = '([^']+)'/);
  assert.ok(psVersion, 'install.ps1 must define a default Version');
  assert.equal(psVersion[1], pkg.version);
  assert.ok(installSh.includes('ytdlp-chrome-downloader-${VERSION}-${OS}.tar.gz'));
  assert.ok(installPs1.includes('ytdlp-chrome-downloader-$Version-windows.zip'));
  assert.ok(readme.includes(`ytdlp-chrome-downloader-${pkg.version}`));
});

test('install scripts are ASCII only with no emojis or long dashes', () => {
  for (const [name, text] of [
    ['install.sh', installSh],
    ['install.ps1', installPs1],
  ]) {
    assert.equal(/[^\x00-\x7F]/.test(text), false, `${name} must be ASCII only`);
    assert.equal(/[\u2013\u2014]/.test(text), false, `${name} must not contain en or em dashes`);
  }
});
