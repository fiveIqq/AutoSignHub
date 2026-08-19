// Checks manifest.json against the files it references, and keeps its version
// in sync with package.json. Run: node tools/validate-manifest.mjs
import { readFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];

const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

if (manifest.manifest_version !== 3) {
  problems.push(`manifest_version is ${manifest.manifest_version}, expected 3`);
}

if (manifest.version !== pkg.version) {
  problems.push(`version drift: manifest.json ${manifest.version} vs package.json ${pkg.version}`);
}

// Every path the manifest points at must actually exist, or Chrome refuses to load.
const referenced = [
  ...Object.values(manifest.icons ?? {}),
  manifest.action?.default_popup,
  manifest.options_page,
  manifest.background?.service_worker,
].filter(Boolean);

for (const rel of referenced) {
  try {
    await access(path.join(root, rel));
  } catch {
    problems.push(`manifest references missing file: ${rel}`);
  }
}

if (problems.length) {
  console.error("manifest validation failed:");
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}

console.log(`manifest.json ok — v${manifest.version}, ${referenced.length} referenced files present`);
