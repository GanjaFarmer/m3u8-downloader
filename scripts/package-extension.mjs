#!/usr/bin/env node
/**
 * Validates extension/manifest.json (and every referenced asset) and builds a
 * release-ready Chromium MV3 archive in dist/<repo>-v<version>.zip.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extDir = path.join(rootDir, "extension");
const distDir = path.join(rootDir, "dist");
const manifestPath = path.join(extDir, "manifest.json");

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (manifest.manifest_version !== 3) {
  console.error("Expected manifest_version 3, got:", manifest.manifest_version);
  process.exit(1);
}

const requiredPaths = [];
if (manifest.background?.service_worker) requiredPaths.push(manifest.background.service_worker);
if (manifest.action?.default_popup) requiredPaths.push(manifest.action.default_popup);
if (manifest.side_panel?.default_path) requiredPaths.push(manifest.side_panel.default_path);
for (const entry of manifest.content_scripts ?? []) {
  for (const file of entry.js ?? []) requiredPaths.push(file);
  for (const file of entry.css ?? []) requiredPaths.push(file);
}
for (const icon of Object.values(manifest.icons ?? {})) requiredPaths.push(icon);
for (const icon of Object.values(manifest.action?.default_icon ?? {})) requiredPaths.push(icon);
for (const war of manifest.web_accessible_resources ?? []) {
  for (const res of war.resources ?? []) {
    if (!res.includes("*")) requiredPaths.push(res);
  }
}

const missing = [...new Set(requiredPaths)].filter((rel) => !fs.existsSync(path.join(extDir, rel)));
if (missing.length > 0) {
  console.error("Missing files referenced in manifest.json:", missing);
  process.exit(1);
}

fs.mkdirSync(distDir, { recursive: true });
const slug = path.basename(rootDir);
const outZip = path.join(distDir, `${slug}-v${manifest.version}.zip`);
if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

execFileSync("zip", ["-r", "-q", outZip, "."], { cwd: extDir, stdio: "inherit" });
const sizeKb = (fs.statSync(outZip).size / 1024).toFixed(1);
console.log(`Packaged ${manifest.name} v${manifest.version} -> ${outZip} (${sizeKb} KB)`);
