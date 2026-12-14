#!/usr/bin/env node
// Deterministic stand-in for ffmpeg used by unit tests (only -version is needed).
const argv = process.argv.slice(2);

if (argv.includes('-version') || argv.includes('--version')) {
  process.stdout.write(
    `ffmpeg version ${process.env.FAKE_FFMPEG_VERSION || '9.0.1'} Copyright (c) 2000-2026 the FFmpeg developers\n`,
  );
  process.exit(0);
}

process.stderr.write(`fake-ffmpeg got unsupported arguments: ${argv.join(' ')}\n`);
process.exit(1);
