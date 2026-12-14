#!/usr/bin/env node
// CLI entry for installing/uninstalling the native messaging host.
import {
  USAGE,
  InstallerError,
  parseArgs,
  install,
  uninstall,
  defaultProjectRoot,
} from './lib/install-lib.mjs';

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err?.message || err}\n\n${USAGE}\n`);
    return err instanceof InstallerError ? err.exitCode : 1;
  }

  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const projectRoot = process.env.YTDLP_DOWNLOADER_PROJECT_ROOT
    ? process.env.YTDLP_DOWNLOADER_PROJECT_ROOT
    : defaultProjectRoot();

  const options = {
    projectRoot,
    dryRun: args.dryRun,
    ytdlp: args.ytdlp,
    ffmpeg: args.ffmpeg,
    downloadDir: args.downloadDir,
    configDir: args.configDir,
    browserDirs: args.browserDirs,
    env: process.env,
    platform: process.platform,
    nodePath: process.execPath,
  };

  try {
    if (args.uninstall) {
      await uninstall(options);
    } else {
      await install(options);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`Error: ${err?.message || err}\n`);
    return err instanceof InstallerError ? err.exitCode : 1;
  }
}

process.exitCode = await main();
