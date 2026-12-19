#!/usr/bin/env bun
/**
 * Keep the published npm tarball small: `prepack` swaps CHANGELOG.md for a
 * version containing only the current release's section, `postpack` restores
 * the full file from the backup. Usage: trim-changelog.ts --trim|--restore
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const CHANGELOG = "CHANGELOG.md";
const BACKUP = ".CHANGELOG.md.backup";
const mode = process.argv[2];

if (mode === "--restore") {
  if (existsSync(BACKUP)) {
    renameSync(BACKUP, CHANGELOG);
    console.log("Restored full CHANGELOG.md");
  } else {
    console.log("No CHANGELOG backup found, nothing to restore");
  }
  process.exit(0);
}

if (mode !== "--trim") {
  console.error("Usage: trim-changelog.ts --trim | --restore");
  process.exit(1);
}

if (existsSync(BACKUP)) {
  console.error(`Backup ${BACKUP} already exists — run --restore first.`);
  process.exit(1);
}

const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
const full = readFileSync(CHANGELOG, "utf8");

const heading = `## [${version}]`;
const sectionStart = full.indexOf(heading);
if (sectionStart === -1) {
  console.error(`No CHANGELOG section found for version ${version}`);
  process.exit(1);
}
const nextSection = full.indexOf("\n## [", sectionStart + heading.length);
const sectionEnd = nextSection === -1 ? full.length : nextSection + 1;

const headerEnd = full.indexOf("\n## [");
const header = headerEnd === -1 ? "" : full.slice(0, headerEnd + 1);
const trimmed = header + full.slice(sectionStart, sectionEnd).trimEnd() + "\n";

renameSync(CHANGELOG, BACKUP);
writeFileSync(CHANGELOG, trimmed, "utf8");
console.log(`Trimmed CHANGELOG.md to the ${version} section for packaging (backup: ${BACKUP})`);
