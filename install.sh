#!/usr/bin/env bash
# yt-dlp Chrome downloader installer for Linux and macOS.
#
# One-liner:
#   curl -fsSL https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.sh | bash
#
# What it does:
#   - Downloads the release archive and installs the app into a stable folder,
#     replacing only app/ on re-runs so updates keep the existing config:
#       Linux: ${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader
#       macOS: $HOME/Library/Application Support/ytdlp-chrome-downloader
#     Inside that folder: app/ holds extension/, host/, scripts/ and README.md;
#     runtime/ holds portable tools downloaded when they are missing.
#   - Reuses Node.js 20 or newer from PATH. Otherwise it downloads Node.js
#     v22.14.0 (pinned LTS) from nodejs.org into runtime/node and runs the
#     installer with that Node.
#   - Reuses yt-dlp from PATH when it resolves an executable. Otherwise it
#     downloads the standalone latest-release binary for this OS/arch into
#     runtime/bin/yt-dlp.
#   - Reuses ffmpeg from PATH. Otherwise it tries the native package manager:
#     apt-get (Debian/Ubuntu), dnf (Fedora), pacman (Arch) or zypper (openSUSE)
#     on Linux, or Homebrew on macOS (installing Homebrew first if needed).
#     A failed ffmpeg install only prints a warning; the native installer then
#     searches common locations, including the Nix store, on its own.
#   - Runs scripts/install.mjs from app/ with --ytdlp and, when resolved,
#     --ffmpeg. That writes config.json, the launcher and the native messaging
#     host manifests. The app install itself needs no root; installing ffmpeg
#     may use sudo and Homebrew may ask for a password.
#   - Prints the full extension folder path for Chrome's Load unpacked step.
#
# Environment overrides:
#   YTDLP_DOWNLOADER_VERSION       Release version to install (default: 1.0.0)
#   YTDLP_DOWNLOADER_NODE_VERSION  Node.js version used when Node 20+ is absent
#                                  (default: 22.14.0)
#
# Requirements: Linux or macOS on x86_64/amd64 or arm64/aarch64, bash, tar and
# curl (preferred) or wget. macOS default Bash 3.2 is supported. The script
# never reads stdin, so piping it into bash is safe.

set -euo pipefail

VERSION="${YTDLP_DOWNLOADER_VERSION:-1.0.0}"
NODE_VERSION="${YTDLP_DOWNLOADER_NODE_VERSION:-22.14.0}"
RELEASE_BASE="https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/download/v${VERSION}"
YTDLP_RELEASE_BASE="https://github.com/yt-dlp/yt-dlp/releases/latest/download"
# Honor explicit tool paths before the script assigns its own resolution variables.
YTDLP_ENV="${YTDLP_BIN:-}"
FFMPEG_ENV="${FFMPEG_BIN:-}"

say() {
  printf '%s\n' "$*"
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

is_number() {
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

make_absolute() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    */*) printf '%s/%s\n' "$(cd "$(dirname "$1")" && pwd)" "$(basename "$1")" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

node_major() {
  local version major
  version="$("$1" --version 2>/dev/null </dev/null || true)"
  version="${version#v}"
  major="${version%%.*}"
  if is_number "$major"; then
    printf '%s\n' "$major"
  else
    printf '0\n'
  fi
}

run_privileged() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    return 1
  fi
}

# Never read from stdin: this script may be piped into bash, and bash reads the
# script itself from that same stdin stream.
if [ -z "${HOME:-}" ]; then
  fail "HOME is not set, so there is no user folder to install into."
fi

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

case "$OS_NAME" in
  Linux)
    OS="linux"
    NODE_OS="linux"
    ;;
  Darwin)
    OS="macos"
    NODE_OS="darwin"
    ;;
  *)
    fail "Unsupported operating system: $OS_NAME. This installer supports Linux and macOS. On Windows, run install.ps1 in PowerShell."
    ;;
esac

case "${OS}:${ARCH_NAME}" in
  linux:x86_64|linux:amd64)
    NODE_ARCH="x64"
    YTDLP_ASSET="yt-dlp_linux"
    ;;
  linux:aarch64|linux:arm64)
    NODE_ARCH="arm64"
    YTDLP_ASSET="yt-dlp_linux_aarch64"
    ;;
  macos:x86_64|macos:amd64)
    NODE_ARCH="x64"
    YTDLP_ASSET="yt-dlp_macos"
    ;;
  macos:arm64)
    NODE_ARCH="arm64"
    YTDLP_ASSET="yt-dlp_macos"
    ;;
  *)
    fail "Unsupported architecture: $OS_NAME $ARCH_NAME. Supported: x86_64/amd64 and arm64/aarch64 on Linux and macOS."
    ;;
esac

if command -v curl >/dev/null 2>&1; then
  DOWNLOAD_TOOL="curl"
elif command -v wget >/dev/null 2>&1; then
  DOWNLOAD_TOOL="wget"
else
  fail "curl or wget is required to download the installer files."
fi

download() {
  local url dest
  url="$1"
  dest="$2"
  if [ "$DOWNLOAD_TOOL" = "curl" ]; then
    if ! curl -fsSL --retry 3 --connect-timeout 20 -o "$dest" "$url" </dev/null; then
      fail "Couldn't download $url"
    fi
  else
    if ! wget -q -O "$dest" "$url" </dev/null; then
      fail "Couldn't download $url"
    fi
  fi
}

# Stable install root. Only app/ and runtime/ under this folder are managed;
# config lives in the user config folder and downloads in the Downloads folder.
if [ "$OS" = "macos" ]; then
  ROOT="$HOME/Library/Application Support/ytdlp-chrome-downloader"
else
  ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader"
fi
APP_DIR="$ROOT/app"
RUNTIME_DIR="$ROOT/runtime"

# Temp folder with a random suffix, cleaned up on exit.
TMP_BASE="${TMPDIR:-/tmp}"
while [ "${TMP_BASE%/}" != "$TMP_BASE" ]; do
  TMP_BASE="${TMP_BASE%/}"
done
if [ -z "$TMP_BASE" ]; then
  TMP_BASE="/tmp"
fi
TMP_DIR="$(mktemp -d "$TMP_BASE/ytdlp-chrome-downloader-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. Download and unpack the release archive.
ARCHIVE_URL="${RELEASE_BASE}/ytdlp-chrome-downloader-${VERSION}-${OS}.tar.gz"
say "Downloading yt-dlp Chrome downloader v${VERSION}..."
download "$ARCHIVE_URL" "$TMP_DIR/release.tar.gz"
mkdir -p "$TMP_DIR/release"
if ! tar -xzf "$TMP_DIR/release.tar.gz" -C "$TMP_DIR/release" </dev/null; then
  fail "Couldn't extract the release archive from $ARCHIVE_URL"
fi

RELEASE_DIR="$TMP_DIR/release/ytdlp-chrome-downloader-${VERSION}"
if [ ! -d "$RELEASE_DIR" ]; then
  RELEASE_DIR=""
  for ENTRY in "$TMP_DIR/release"/*; do
    if [ -d "$ENTRY" ] && [ -f "$ENTRY/scripts/install.mjs" ]; then
      RELEASE_DIR="$ENTRY"
      break
    fi
  done
fi
if [ -z "$RELEASE_DIR" ] || [ ! -f "$RELEASE_DIR/scripts/install.mjs" ] || [ ! -f "$RELEASE_DIR/extension/manifest.json" ]; then
  fail "The release archive did not contain the expected app files."
fi

# 2. Resolve Node.js 20+ or download a pinned LTS build into runtime/node.
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_CANDIDATE="$(make_absolute "$(command -v node)")"
  NODE_MAJOR="$(node_major "$NODE_CANDIDATE")"
  if [ "$NODE_MAJOR" -ge 20 ]; then
    NODE_BIN="$NODE_CANDIDATE"
    say "Using Node.js $NODE_MAJOR from $NODE_BIN"
  else
    say "Node.js $NODE_MAJOR at $NODE_CANDIDATE is older than 20; installing Node.js $NODE_VERSION."
  fi
fi

if [ -z "$NODE_BIN" ] && [ -x "$RUNTIME_DIR/node/bin/node" ]; then
  RUNTIME_NODE_MAJOR="$(node_major "$RUNTIME_DIR/node/bin/node")"
  if [ "$RUNTIME_NODE_MAJOR" -ge 20 ]; then
    NODE_BIN="$RUNTIME_DIR/node/bin/node"
    say "Using installed Node.js $RUNTIME_NODE_MAJOR from $NODE_BIN"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  NODE_ARCHIVE_NAME="node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}"
  NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE_NAME}.tar.gz"
  say "Downloading Node.js v${NODE_VERSION} from nodejs.org..."
  download "$NODE_URL" "$TMP_DIR/node.tar.gz"
  mkdir -p "$TMP_DIR/node"
  if ! tar -xzf "$TMP_DIR/node.tar.gz" -C "$TMP_DIR/node" </dev/null; then
    fail "Couldn't extract the Node.js archive from $NODE_URL"
  fi
  if [ ! -x "$TMP_DIR/node/$NODE_ARCHIVE_NAME/bin/node" ]; then
    fail "The Node.js archive did not contain $NODE_ARCHIVE_NAME/bin/node."
  fi
  mkdir -p "$RUNTIME_DIR"
  rm -rf "$RUNTIME_DIR/node"
  mv "$TMP_DIR/node/$NODE_ARCHIVE_NAME" "$RUNTIME_DIR/node"
  NODE_BIN="$RUNTIME_DIR/node/bin/node"
  if [ ! -x "$NODE_BIN" ]; then
    fail "Node.js install failed: $NODE_BIN is not executable."
  fi
  say "Installed Node.js v${NODE_VERSION} at $NODE_BIN"
fi

# 3. Resolve yt-dlp: env override, PATH, common local installs, then standalone binary.
YTDLP_BIN=""
if [ -n "$YTDLP_ENV" ] && [ -f "$YTDLP_ENV" ] && [ -x "$YTDLP_ENV" ]; then
  YTDLP_BIN="$(make_absolute "$YTDLP_ENV")"
  say "Using yt-dlp from $YTDLP_BIN"
fi
if [ -z "$YTDLP_BIN" ] && command -v yt-dlp >/dev/null 2>&1; then
  YTDLP_CANDIDATE="$(make_absolute "$(command -v yt-dlp)")"
  if [ -f "$YTDLP_CANDIDATE" ] && [ -x "$YTDLP_CANDIDATE" ]; then
    YTDLP_BIN="$YTDLP_CANDIDATE"
    say "Using yt-dlp from $YTDLP_BIN"
  fi
fi
if [ -z "$YTDLP_BIN" ]; then
  for YTDLP_CANDIDATE in \
    "$HOME/.yt-dlp-venv/bin/yt-dlp" \
    "$HOME/.local/bin/yt-dlp" \
    "/usr/local/bin/yt-dlp" \
    "/usr/bin/yt-dlp" \
    "/opt/homebrew/bin/yt-dlp" \
    "/nix/var/nix/profiles/default/bin/yt-dlp"; do
    if [ -f "$YTDLP_CANDIDATE" ] && [ -x "$YTDLP_CANDIDATE" ]; then
      YTDLP_BIN="$YTDLP_CANDIDATE"
      say "Using yt-dlp from $YTDLP_BIN"
      break
    fi
  done
fi
if [ -z "$YTDLP_BIN" ]; then
  say "Downloading yt-dlp ($YTDLP_ASSET)..."
  mkdir -p "$RUNTIME_DIR/bin"
  download "${YTDLP_RELEASE_BASE}/${YTDLP_ASSET}" "$TMP_DIR/yt-dlp"
  chmod +x "$TMP_DIR/yt-dlp"
  cp "$TMP_DIR/yt-dlp" "$RUNTIME_DIR/bin/yt-dlp.new"
  chmod +x "$RUNTIME_DIR/bin/yt-dlp.new"
  mv -f "$RUNTIME_DIR/bin/yt-dlp.new" "$RUNTIME_DIR/bin/yt-dlp"
  YTDLP_BIN="$RUNTIME_DIR/bin/yt-dlp"
  say "Installed yt-dlp at $YTDLP_BIN"
fi
if ! "$YTDLP_BIN" --version </dev/null >/dev/null 2>&1; then
  fail "yt-dlp at $YTDLP_BIN did not run on this system. Install yt-dlp for this OS (on NixOS, enable nix-ld or add yt-dlp to PATH), then run this installer again."
fi

# 4. Resolve ffmpeg or try to install it with the system package manager.
FFMPEG_BIN=""
if [ -n "$FFMPEG_ENV" ] && [ -f "$FFMPEG_ENV" ] && [ -x "$FFMPEG_ENV" ]; then
  FFMPEG_BIN="$(make_absolute "$FFMPEG_ENV")"
  say "Using ffmpeg from $FFMPEG_BIN"
fi
if [ -z "$FFMPEG_BIN" ] && command -v ffmpeg >/dev/null 2>&1; then
  FFMPEG_CANDIDATE="$(make_absolute "$(command -v ffmpeg)")"
  if [ -f "$FFMPEG_CANDIDATE" ] && [ -x "$FFMPEG_CANDIDATE" ]; then
    FFMPEG_BIN="$FFMPEG_CANDIDATE"
    say "Using ffmpeg from $FFMPEG_BIN"
  fi
fi

install_ffmpeg_linux() {
  local log
  log="$TMP_DIR/ffmpeg-install.log"
  if command -v apt-get >/dev/null 2>&1; then
    say "Installing ffmpeg with apt-get (may ask for your password)..."
    if run_privileged apt-get update >"$log" 2>&1 </dev/null && \
      run_privileged apt-get install -y ffmpeg >>"$log" 2>&1 </dev/null; then
      return 0
    fi
    return 1
  fi
  if command -v dnf >/dev/null 2>&1; then
    say "Installing ffmpeg with dnf (may ask for your password)..."
    if run_privileged dnf install -y ffmpeg >"$log" 2>&1 </dev/null; then
      return 0
    fi
    return 1
  fi
  if command -v pacman >/dev/null 2>&1; then
    say "Installing ffmpeg with pacman (may ask for your password)..."
    if run_privileged pacman -S --needed --noconfirm ffmpeg >"$log" 2>&1 </dev/null; then
      return 0
    fi
    return 1
  fi
  if command -v zypper >/dev/null 2>&1; then
    say "Installing ffmpeg with zypper (may ask for your password)..."
    if run_privileged zypper --non-interactive install ffmpeg >"$log" 2>&1 </dev/null; then
      return 0
    fi
    return 1
  fi
  return 1
}

install_ffmpeg_macos() {
  local brew
  brew=""
  if command -v brew >/dev/null 2>&1; then
    brew="$(command -v brew)"
  else
    say "Homebrew is not installed. Installing Homebrew (may ask for your password)..."
    if ! NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/null; then
      return 1
    fi
    if command -v brew >/dev/null 2>&1; then
      brew="$(command -v brew)"
    elif [ -x /opt/homebrew/bin/brew ]; then
      brew="/opt/homebrew/bin/brew"
    elif [ -x /usr/local/bin/brew ]; then
      brew="/usr/local/bin/brew"
    fi
  fi
  if [ -z "$brew" ]; then
    return 1
  fi
  say "Installing ffmpeg with Homebrew..."
  if ! "$brew" install ffmpeg </dev/null; then
    return 1
  fi
  FFMPEG_BIN="$("$brew" --prefix 2>/dev/null)/bin/ffmpeg"
  if [ ! -x "$FFMPEG_BIN" ]; then
    FFMPEG_BIN=""
  fi
  return 0
}

if [ -z "$FFMPEG_BIN" ]; then
  if [ "$OS" = "macos" ]; then
    if install_ffmpeg_macos; then
      :
    else
      warn "Couldn't install ffmpeg with Homebrew."
    fi
  else
    if install_ffmpeg_linux; then
      :
    else
      warn "Couldn't install ffmpeg with the system package manager."
    fi
  fi
  if [ -z "$FFMPEG_BIN" ] && command -v ffmpeg >/dev/null 2>&1; then
    FFMPEG_CANDIDATE="$(make_absolute "$(command -v ffmpeg)")"
    if [ -f "$FFMPEG_CANDIDATE" ] && [ -x "$FFMPEG_CANDIDATE" ]; then
      FFMPEG_BIN="$FFMPEG_CANDIDATE"
    fi
  fi
  if [ -n "$FFMPEG_BIN" ]; then
    say "Installed ffmpeg at $FFMPEG_BIN"
  else
    warn "ffmpeg was not installed automatically. Continuing without --ffmpeg; the native installer will search common locations, including the Nix store on NixOS."
  fi
fi

# 5. Replace only app/ so runtime/, config and downloads are preserved.
say "Installing app files to $APP_DIR"
mkdir -p "$ROOT"
rm -rf "$APP_DIR.new" "$APP_DIR.old"
mkdir -p "$APP_DIR.new"
cp -R "$RELEASE_DIR/." "$APP_DIR.new/"
if [ -d "$APP_DIR" ]; then
  mv "$APP_DIR" "$APP_DIR.old"
fi
if ! mv "$APP_DIR.new" "$APP_DIR" </dev/null; then
  if [ -d "$APP_DIR.old" ]; then
    mv "$APP_DIR.old" "$APP_DIR" </dev/null || true
  fi
  fail "Couldn't move the new app files into $APP_DIR"
fi
rm -rf "$APP_DIR.old"

# 6. Run the native host installer with the chosen Node and resolved tools.
say "Running the native host installer..."
INSTALL_STATUS=0
if [ -n "$FFMPEG_BIN" ]; then
  ( cd "$APP_DIR" && "$NODE_BIN" scripts/install.mjs --ytdlp "$YTDLP_BIN" --ffmpeg "$FFMPEG_BIN" </dev/null ) || INSTALL_STATUS=$?
else
  ( cd "$APP_DIR" && "$NODE_BIN" scripts/install.mjs --ytdlp "$YTDLP_BIN" </dev/null ) || INSTALL_STATUS=$?
fi
if [ "$INSTALL_STATUS" -ne 0 ]; then
  if [ -z "$FFMPEG_BIN" ]; then
    printf 'Error: the native host installer failed with exit code %s. If it reported that ffmpeg was not found, install ffmpeg and run this installer again.\n' "$INSTALL_STATUS" >&2
  else
    printf 'Error: the native host installer failed with exit code %s.\n' "$INSTALL_STATUS" >&2
  fi
  exit "$INSTALL_STATUS"
fi

EXTENSION_DIR="$APP_DIR/extension"
say ""
say "Done. The native host is installed."
say ""
say "Extension folder:"
say "  $EXTENSION_DIR"
say ""
say "Load the extension in Chrome:"
say "  1. Open chrome://extensions"
say "  2. Enable Developer mode"
say "  3. Click Load unpacked"
say "  4. Choose: $EXTENSION_DIR"
say ""
say "If the extension is already loaded from another folder, remove that old unpacked copy first;"
say "the pinned extension ID would otherwise collide."
say ""
say "To update later, run this installer again, then click Reload on the extension card."
