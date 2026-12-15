# yt-dlp Chrome downloader

An unpacked Chrome MV3 extension that downloads videos with yt-dlp through a local native messaging host. The popup checks the active page, accepts a pasted link, and starts a download that keeps running after the popup closes.

## What it does

- Opening the popup checks the active http(s) page and says whether a downloadable video is there.
- A pasted link can be checked instead of the page.
- Downloads run `yt-dlp` and `ffmpeg` on this machine through the native host. Nothing is uploaded.
- The extension service worker owns the download and the native port, so closing the popup does not stop a running download. Reopening the popup restores live progress.

## Quick install

The repository and its GitHub releases are public. One command downloads the latest release, installs the native host and installs any missing tools. No source checkout is needed.

Linux and macOS:

```sh
curl -fsSL https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.sh | bash
```

Windows PowerShell:

```powershell
irm https://github.com/DaniFdz/ytdlp-chrome-downloader/releases/latest/download/install.ps1 | iex
```

What the installers do:

- Download the release archive and install the app in a stable folder, replacing only `app/` on re-runs so the config folder and downloads are kept:
  - Linux: `${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader`
  - macOS: `~/Library/Application Support/ytdlp-chrome-downloader`
  - Windows: `%LOCALAPPDATA%\ytdlp-chrome-downloader`
  - `app/` holds `extension/`, `host/`, `scripts/` and `README.md`; `runtime/` holds portable tools downloaded when needed.
- Install missing tools automatically:
  - Node.js 20 or newer: use it from `PATH`, otherwise download a pinned Node.js LTS (v22.14.0 by default) into `runtime/node`. The native installer pins the Node it ran with, so that Node must stay installed.
  - yt-dlp: use it from `PATH`, otherwise download the standalone latest-release binary into `runtime/bin` (`runtime\bin` on Windows).
  - ffmpeg: use it from `PATH`, otherwise install it with the system package manager (`apt-get` on Debian/Ubuntu, `dnf` on Fedora, `pacman` on Arch, `zypper` on openSUSE) or Homebrew on macOS, installing Homebrew first if needed. On Windows it downloads a static ffmpeg build into `runtime\bin`. On Linux and macOS these steps may ask for your password or use `sudo`, and Homebrew may prompt for a password. If ffmpeg cannot be installed automatically, the installer warns and continues so the native installer can still search common locations, including the Nix store on NixOS.
- Run `scripts/install.mjs` with the resolved tools. It writes `config.json`, the launcher and the native messaging host manifests, and on Windows registers the HKCU registry keys. The app install needs no root or admin rights.

Load the extension manually after the one-liner finishes; the installers cannot load an unpacked Chrome extension for you. The installer prints the full extension folder path:

- Linux: `${XDG_DATA_HOME:-$HOME/.local/share}/ytdlp-chrome-downloader/app/extension`
- macOS: `~/Library/Application Support/ytdlp-chrome-downloader/app/extension`
- Windows: `%LOCALAPPDATA%\ytdlp-chrome-downloader\app\extension`

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked and choose that `extension` folder.
4. If the extension is already loaded from another folder, remove that old unpacked copy first; the pinned extension ID `ogokjcjhdhmnghjonbnapdajijkhehnp` would otherwise collide.

To update later, run the same one-liner again, then click Reload on the extension card. Installer environment overrides: `YTDLP_DOWNLOADER_VERSION` (release version, default `1.0.0`) and `YTDLP_DOWNLOADER_NODE_VERSION` (Node.js version used when Node 20+ is missing, default `22.14.0`).

The manual archive install is still available below.

## Requirements

- A Chromium-family browser with Manifest V3 and native messaging (Chrome, Chromium, Brave, Edge, Vivaldi, Opera). The installer supports Linux, macOS and Windows.
- Node.js 20 or newer. The installer pins the absolute path of the Node it ran with, so that Node must stay installed. Tested with Node 24.20.0. The Quick install one-liners install a pinned Node.js LTS when Node 20+ is missing.
- `yt-dlp` and `ffmpeg` on `PATH`, in a known location, or passed with `--ytdlp` and `--ffmpeg`. On Windows these are `yt-dlp.exe` and `ffmpeg.exe`. The Quick install one-liners download missing yt-dlp and ffmpeg, or install ffmpeg with the system package manager or Homebrew, then pass those paths to the installer.
- A writable download folder.

On Linux and macOS, common yt-dlp locations include `~/.yt-dlp-venv/bin/yt-dlp`, and ffmpeg discovery scans `/nix/store` as a last resort. On Windows the installer also checks the WinGet Links folder (`%LOCALAPPDATA%\Microsoft\WinGet\Links`), the Scoop shims folder (`%USERPROFILE%\scoop\shims`) and the Chocolatey bin folder (`%ProgramData%\chocolatey\bin`). Those are detection results, not requirements.

## Install

Installation has two parts: write the host files for the browser, then load the unpacked extension.

From a GitHub release archive, extract it, open a terminal in the extracted `ytdlp-chrome-downloader-1.0.0` folder, and run `node scripts/install.mjs` (or `node scripts\install.mjs` on Windows). The `npm` commands below are available in a source checkout.

### 1. Install the native host

From the checkout:

```sh
cd /home/dani/Projects/ytdlp-chrome-downloader
npm run install-host
```

`npm run install-host` runs `node scripts/install.mjs`. It detects Node, yt-dlp, ffmpeg and the download folder, computes the extension ID from the pinned key in `extension/manifest.json`, prints what it found, and writes:

- `config.json` and a launcher in the config folder. The config folder is `~/.config/ytdlp-chrome-downloader` on Linux (`$XDG_CONFIG_HOME/ytdlp-chrome-downloader` when set), `~/Library/Application Support/ytdlp-chrome-downloader` on macOS, and `%APPDATA%\ytdlp-chrome-downloader` on Windows. The launcher is `run-host.sh` on Linux and macOS and `run-host.cmd` on Windows. It pins the absolute Node path, the absolute path to `host/native_host.mjs`, and sets `YTDLP_DOWNLOADER_CONFIG` to this `config.json` when the environment has not already set it. That makes `--config-dir` work when the browser launches the host, while an explicit `YTDLP_DOWNLOADER_CONFIG` is kept.
- `com.dani.ytdlp_downloader.json`, the native host manifest:
  - Linux: in the `NativeMessagingHosts` folder of each existing Chrome-family browser config folder: `google-chrome`, `google-chrome-beta`, `google-chrome-unstable`, `chromium`, `BraveSoftware/Brave-Browser` (plus `-Beta` and `-Nightly`), `microsoft-edge` (plus `-beta` and `-dev`), `vivaldi` (plus `-snapshot`), `opera` (plus `-beta` and `-developer`).
  - macOS: in the `NativeMessagingHosts` folder of each existing browser config folder: `Google/Chrome` (plus `Google/Chrome Beta` and `Google/Chrome Canary`), `Chromium`, `BraveSoftware/Brave-Browser` (plus `-Beta` and `-Nightly`), `Microsoft Edge` (plus `Microsoft Edge Beta` and `Microsoft Edge Dev`), `Vivaldi` (plus `Vivaldi Snapshot`), `com.operasoftware.Opera`.
  - If none exist it prints a warning and falls back to `google-chrome` (`Google/Chrome` on macOS). Flatpak, Snap and other non-standard installs use `--browser-dir`.
  - Windows: the manifest is written to `%APPDATA%\ytdlp-chrome-downloader\com.dani.ytdlp_downloader.json` and registered under `HKCU` for Chrome, Chromium, Edge, Brave and Vivaldi with `reg.exe add`. No admin rights are needed. The launcher is `run-host.cmd`, and the manifest points at it with an absolute path.

Every written path and registry key is printed. Options:

```sh
node scripts/install.mjs --dry-run
node scripts/install.mjs --ytdlp /path/to/yt-dlp --ffmpeg /path/to/ffmpeg
node scripts/install.mjs --download-dir ~/Videos --config-dir ~/.config/ytdlp-chrome-downloader
node scripts/install.mjs --browser-dir ~/.config/chromium
node scripts/install.mjs --uninstall
```

- `--dry-run` prints what would be written and writes nothing.
- `--ytdlp` and `--ffmpeg` set tool paths; a missing tool stops the installer with an actionable message and a nonzero exit.
- `--download-dir` sets the output folder.
- `--config-dir` sets where `config.json` and the launcher (`run-host.sh`, or `run-host.cmd` on Windows) go. It works on all three platforms.
- `--browser-dir` targets a browser config folder on Linux and macOS; repeat it for several browsers. It applies to Linux and macOS only and is rejected on Windows, where the browser looks up the host through the HKCU registry keys.
- `--uninstall` removes the generated config, launcher and host manifests. On Windows it also deletes the HKCU registry keys and tolerates keys or files that are already gone.
- `--help`, `-h` prints usage.

### 2. Load the unpacked extension

The built popup (`extension/popup.html` and `extension/assets/*`) is committed in the repository, so Load unpacked works immediately after cloning with no dev server required.

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select the `extension` folder inside the extracted release archive or checkout. On this host the checkout path is `/home/dani/Projects/ytdlp-chrome-downloader/extension`.

The manifest's pinned `key` fixes the extension ID to `ogokjcjhdhmnghjonbnapdajijkhehnp`; the installed host manifest allows only `chrome-extension://ogokjcjhdhmnghjonbnapdajijkhehnp/`. Do not change or remove that key. Chrome may need the extension loaded once; the native host manifest does not require restarting Chrome. After rebuilding or changing extension files, click Reload on the extension card.

## Use

- Open a video page and click the extension icon. The status section shows "Checking page…", then "Ready to download" with the video preview (thumbnail or placeholder, title, uploader, site, duration or Live) and a Download button. Click Download.
- On a non-web tab the popup shows "Not a web page" and "Open a video page or paste a link below."
- Paste a link into the link field: a paste starts the check, and Enter or Check runs it too. Check with an empty field rechecks the active page. The status bar labels the source "This page" or "Pasted link". If a pasted link fails, "Check this page instead" appears.
- While that link is active the button is disabled and reads "Starting…" or "Downloading…". Starting the same active link again does not start a second download.
- When a check fails and the helper is not the problem, the heading reads "No video at this link" for a pasted link or "No video on this page" for the page. Other failure codes show their friendly message as a detail line under the heading; `NO_VIDEO` shows the heading alone with no detail line.
- Invalid text shows the inline link error. On a settled status view the status section itself is left unchanged. While a check is in flight, invalid text cancels the pending check and restores the previous settled state, or rechecks the active page when nothing has settled yet, so a late probe result cannot overwrite it.
- Files are saved in the configured folder, created if missing, named `<title> [<id>].<ext>` by yt-dlp's output template.
- Format selection prefers H.264/AAC MP4 and falls back to the best available streams. Streams are merged to MP4 when compatible and MKV otherwise.
- The Downloads section shows active downloads and up to two recent finished or failed ones. Active items show title, progress bar, phase label ("Downloading video", "Downloading audio", "Finishing up", or "Starting download..."), percent, speed, ETA when known, and the note "Continues if popup closes". Done items show "Done · <size>" and "Saved to <displayPath>"; failed ones show the error. Dismiss removes a finished or failed item.
- When yt-dlp or the host cannot be reached, the heading reads "Downloader helper needs attention" with the message and a Retry button that repeats the last check. After running the installer, clicking Retry in the already-open popup recovers without restarting the browser.

## Configuration

The host reads `config.json` from the config folder:

```json
{ "ytdlpPath": "/path/to/yt-dlp", "ffmpegPath": "/path/to/ffmpeg", "downloadDir": "/home/you/Downloads" }
```

- Fields: `ytdlpPath`, `ffmpegPath`, `downloadDir`, written by the installer from detection or flags.
- The default download folder is `%USERPROFILE%\Downloads` on Windows. On Linux and macOS it is the XDG download folder when configured, otherwise `~/Downloads`.
- Tool lookup order: environment override, `config.json`, `PATH`, common locations, then a `/nix/store` scan for ffmpeg on Linux and macOS only. A configured path that is no longer executable falls back to discovery. On Windows the `PATH` lookup honors `PATHEXT` and only resolves `.exe` and `.com` candidates, so `.cmd` and `.bat` shims are skipped and the host can spawn the tool without a shell.
- Environment overrides: `YTDLP_BIN` and `FFMPEG_BIN` for tool paths, `YTDLP_DOWNLOAD_DIR` for the download folder, `YTDLP_DOWNLOADER_CONFIG` for the full path to a different `config.json`. The first three are also read by installer detection; `--ytdlp`, `--ffmpeg` and `--download-dir` win over them.
- Re-run the installer after moving the checkout or changing tools. The generated launcher (`run-host.sh`, or `run-host.cmd` on Windows) exports `YTDLP_DOWNLOADER_CONFIG` to its own `config.json` when the variable is unset, so installs with `--config-dir` work when the browser starts the host. An explicitly set `YTDLP_DOWNLOADER_CONFIG` takes precedence.

## How it is put together

```text
popup (React 19 + HeroUI v3 built into extension/popup.html + extension/assets/*)
  -> service worker (background.js), extension messages and state port
  -> native port (chrome.runtime.connectNative, framed JSON)
  -> native host (host/native_host.mjs)
  -> yt-dlp + ffmpeg (child processes)
```

- The service worker is the single owner of the probe cache, download records and the one native port. The popup is a stateless React view (built with Vite, Tailwind CSS v4, `@heroui/react` and `@heroui/styles`): it sends probe and download requests and listens for state updates. The worker keeps the port while a probe is pending or a download is active and disconnects it when idle. Records live in `chrome.storage.session`; a worker restart marks records that were still active as interrupted. A port disconnect fails pending probes and active downloads with a helper error.
- The host reads 4-byte length-prefixed JSON on stdin and writes framed JSON on stdout; stdout is protocol only and logs go to stderr. It runs yt-dlp probes (25 second timeout per attempt, one short retry for a transient YouTube bot check) and downloads, throttles progress to 200 ms, and verifies the finished file stays inside the download folder, and bounds outbound message metadata under Chrome's 1 MiB limit. When stdin ends or the port closes it terminates active child processes and their descendants.
- Permissions: `nativeMessaging` talks to the local host; `storage` holds session state; `tabs` reads the active tab URL (no history access is used). There are no content scripts, no host permissions and no network requests from the extension itself. Thumbnails load from the video site. Only URLs you open or paste are sent to yt-dlp. Popup and worker accept messages from the extension's own contexts only.
- Layout:
  - `ui/`: React 19 + HeroUI v3 popup source (`ui/popup.html`, `ui/src/**`).
  - `extension/`: MV3 manifest, built popup (`popup.html` and `assets/`), service worker, shared `lib/` modules, icons.
  - `host/`: `native_host.mjs` and `host/lib/` for config and discovery, errors, framing and yt-dlp arguments.
  - `scripts/`: installer, deterministic popup build script (`build-popup.mjs`) and dependency-free icon generator.
  - `shared/constants.json`: host name, extension name, version and pinned key.
  - `tests/unit/` and `tests/fixtures/`: unit tests and fake tool fixtures; `tests/e2e/`: browser checks.

## Development

To modify the popup UI under `ui/`:

```sh
npm install
npm run build
```

`npm run build` runs `scripts/build-popup.mjs`, which removes only the generated popup outputs (`extension/popup.html` and `extension/assets/`) and builds the React + HeroUI popup into `extension/` with Vite (`vite.config.mjs`) while preserving `manifest.json`, `background.js`, `lib/` and `icons/`. Then click Reload on the extension card in `chrome://extensions`.

## Troubleshooting

If the status card heading is "Downloader helper needs attention" (helper, timeout and bad response failures), the detail line under it names the problem. On any other failed check the heading is the empty-state heading for the source and the detail line carries the code's message, except for `NO_VIDEO`, which shows the heading alone. Error codes are defined in `extension/lib/errors.js` and `host/lib/errors.mjs`.

- "Downloader helper isn't available. Run the installer, then try again.", "Downloader helper isn't installed. Run the installer, then try again." or "Downloader helper isn't allowed for this extension. Run the installer, then try again." (`HELPER_UNAVAILABLE`): the host manifest is missing for this browser or does not allow this extension. Re-run `npm run install-host`. On Linux and macOS, confirm `NativeMessagingHosts/com.dani.ytdlp_downloader.json` exists under your browser's config folder and pass `--browser-dir` if it lives elsewhere. On Windows, confirm `%APPDATA%\ytdlp-chrome-downloader\com.dani.ytdlp_downloader.json` exists and that `reg query HKCU\Software\Google\Chrome\NativeMessagingHosts\com.dani.ytdlp_downloader` (or the key for your browser) points at it. Confirm the extension ID on `chrome://extensions` is `ogokjcjhdhmnghjonbnapdajijkhehnp`; reload the unpacked extension from the checkout's `extension` folder if not. Once the installer has run, click Retry in an open helper popup and it recovers in place, without a browser restart.
- "yt-dlp was not found. Run the installer, then try again." or "yt-dlp wasn't found. Install yt-dlp, then run the installer again." (`YTDLP_NOT_FOUND`): install yt-dlp or pass `--ytdlp <path>`, then re-run the installer.
- "ffmpeg was not found. Run the installer, then try again." or "ffmpeg wasn't found. Install ffmpeg, then run the installer again." (`FFMPEG_NOT_FOUND`): install ffmpeg or pass `--ffmpeg <path>`, then re-run the installer.
- "This video needs a sign-in, which isn't supported yet." or "This site needs you to sign in before it can be downloaded. Sign-in isn't supported yet." (`SIGN_IN_REQUIRED`): a login is required, or YouTube returned a temporary bot check after the automatic retry. This applies to both checks and downloads. Wait and try again. Cookies and sign-in are not supported.
- "This video isn't available.", "This video is private and can't be downloaded.", "This video is members-only and can't be downloaded.", "This video is age-restricted and can't be downloaded without signing in." or "This video is no longer available." (`UNAVAILABLE`): the video cannot be fetched without an account, or was removed or blocked in your region. Sign-in is not supported.
- "Playlists aren't supported. Open the video you want, then try again." (`PLAYLIST_UNSUPPORTED`): open a single video page instead.
- "No downloadable video found at this link." (`NO_VIDEO`): the host and protocol message for a page or link with no video, or a site yt-dlp does not support. The popup does not print that sentence as a detail line: it shows only the heading, "No video at this link" for a pasted link or "No video on this page" for the page. Open the direct video page, paste the full video URL and update yt-dlp.
- "Could not check this link. Try again." or "Couldn't read this link. Try again." (`PROBE_FAILED`): yt-dlp could not read the link for an unexpected reason. Retry, update yt-dlp, or try the direct video page.
- "The downloader helper sent an unexpected response. Try again." (`BAD_RESPONSE`): the host reply did not match the protocol. Reload the extension and retry.
- "The download was interrupted before it finished. Try again." (`INTERRUPTED`): the browser closed, the extension reloaded or the worker restarted mid-download. Start it again.
- "Downloader helper stopped unexpectedly. Try again." or "Couldn't reach the downloader helper. Try again.": the host exited or its port closed. Retry; if it repeats, check the Node path in `run-host.sh` (or `run-host.cmd` on Windows) and re-run the installer.
- "The downloader helper took too long to respond. Try again." (`TIMEOUT`): the check did not finish within 55 seconds. Check the connection and the site, then retry.
- "Couldn't reach the video site. Check your connection and try again.", "The site took too long to respond. Check your connection and try again." or "Network problem talking to the video site. Try again." (`NETWORK`): a DNS, timeout or connection failure. Check the network and retry.
- "The download failed. Try again.", "The download finished, but the file couldn't be found.", "The download finished, but the file wasn't inside the download folder." or "Couldn't create the download folder <dir>." (`DOWNLOAD_FAILED`): make sure the download folder is writable and the disk has space, update yt-dlp, and retry. Files outside the configured download folder are rejected.
- "Enter a full http or https link.", "That doesn't look like a web link." or "Enter a valid http or https video link." (`INVALID_URL`): the link field accepts http and https links only.
- Uninstall: run `npm run uninstall-host` or `node scripts/install.mjs --uninstall`, with the same `--config-dir` flag used at install if any, and the same `--browser-dir` flags on Linux and macOS. It prints and removes the generated `config.json`, the launcher (`run-host.sh`, or `run-host.cmd` on Windows) and the host manifests, and on Windows it also deletes the five HKCU registry keys. It tolerates files or keys that are already gone and leaves downloads and project files alone. Then remove the extension from `chrome://extensions`.

## Testing

- `npm run build` rebuilds `extension/popup.html` and `extension/assets/*` from `ui/`.
- `npm run test:unit` runs `node --test tests/unit/*.test.mjs`: 97 tests for the extension libraries, popup React source and built assets, the host, the installer and the one-liner installers, hermetic with fake yt-dlp and ffmpeg fixtures. The Windows and macOS paths are covered through simulated platforms on this Linux host: an injected `platform`, `env` and registry runner, plus temporary `.exe` files. No Windows or macOS hardware was used.
- The one-liner installers are covered by static unit tests: `bash -n` for `install.sh`, release URLs and version consistency, one-liner URLs in this README, auto-install sources, PowerShell 5.1-safe syntax, balanced delimiters and allowed delete targets. `install.sh` was also run end to end in a temporary HOME on this Linux host: it downloaded the public release archive and portable yt-dlp, ran the native installer and the generated launcher answered a status request. `install.ps1` has not been executed on Windows hardware; it is reviewed and statically tested only.
- `npm run test:e2e` runs `npm run build && node tests/e2e/run-all.mjs`: rebuilds the popup first, then runs 5 scenarios, the host scenario plus four browser scenarios.
  - `host`: installs the real native host into a temp config folder, then probes, downloads and ffprobes a real video.
  - `a`: auto-detect on a real page, real download, popup close and reopen, dismiss.
  - `b`: live progress in the popup, and a popup-closed download kept alive past the 30 second worker idle timer.
  - `c`: empty page, paste-link flow, invalid input, stale-probe cancellation, "Check this page instead" and a second real download.
  - `d`: missing host manifest, helper error, in-session Retry recovery after installing the host, and a non-web tab.
- `node tests/e2e/run-all.mjs --scenario all|host|a|b|c|d` filters the suite; the default is `all`. With `host`, no browser is launched.
- The E2E suite needs Playwright on the host, a Chromium binary (`CHROMIUM_BIN` or `chromium` on `PATH`), real `yt-dlp`, `ffmpeg` and `ffprobe` (`E2E_YTDLP`, `E2E_FFMPEG`, `E2E_FFPROBE` override discovery) and network access. It runs headless Chromium 158 on this Linux host.
- A full E2E run requires 9 screenshots under the gitignored `work/screenshots/` folder: `found-light`, `found-dark`, `saved-light`, `empty-light`, `paste-found`, `progress-active`, `keepalive-saved`, `helper-error` and `nonweb-light`.
- Only Chromium on Linux is exercised by the E2E suite. Chrome-family branding compatibility follows the standard native messaging layout and the pinned extension ID, and remains unexercised on branded Chrome.
- Windows is unit-tested only. The `run-host.cmd` launcher, the HKCU registration through `reg.exe` and the `taskkill` process-tree cleanup have never run on Windows hardware here; the unit tests stub the registry runner and check the generated command lines.
- `npm run test:all` runs the unit suite, then the end-to-end suite.
- `npm run uninstall-host` runs the installer with `--uninstall`.
- `npm run icons` regenerates `extension/icons/icon16.png`, `icon32.png`, `icon48.png` and `icon128.png` with `scripts/make-icons.mjs` (no dependencies).

## Limitations

- Single videos only. Playlists are rejected with a clear message.
- No quality or format picker, and no audio-only mode.
- No cookies or sign-in, so private, members-only and age-restricted videos fail.
- Temporary YouTube bot checks can still block a request after the automatic retry.
- The extension is loaded unpacked, not from the Chrome Web Store. Update a one-liner install by running the same installer command again (it replaces `app/` in place), or a checkout by pulling and clicking Reload on `chrome://extensions`.
- Download only what you have the right to download, and respect copyright and each site's terms of service.
