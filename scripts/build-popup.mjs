#!/usr/bin/env node
// Deterministic popup build: removes only generated popup artifacts in extension/
// while preserving manifest.json, background.js, lib/, and icons/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const EXT_DIR = path.join(ROOT_DIR, "extension");

const GENERATED_TARGETS = [
  path.join(EXT_DIR, "popup.html"),
  path.join(EXT_DIR, "assets"),
  // Clean legacy vanilla popup outputs if still present.
  path.join(EXT_DIR, "popup.js"),
  path.join(EXT_DIR, "popup.css"),
];

for (const target of GENERATED_TARGETS) {
  fs.rmSync(target, { recursive: true, force: true });
}

await build({
  configFile: path.join(ROOT_DIR, "vite.config.mjs"),
  logLevel: "info",
});

const builtPopup = path.join(EXT_DIR, "popup.html");
const builtAssets = path.join(EXT_DIR, "assets");
if (!fs.existsSync(builtPopup) || !fs.existsSync(builtAssets)) {
  throw new Error("Popup build did not emit extension/popup.html and extension/assets/");
}
