#!/usr/bin/env node
// Puts the version in VERSION into every manifest that carries it, and keeps the package LICENSE
// copies equal to the root LICENSE. `--check` changes nothing: it lists what is out of step and
// exits 1. Run it from the repository root after bumping VERSION; then commit the result.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const check = process.argv.includes("--check");
const version = readFileSync("VERSION", "utf8").trim();
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`VERSION is not a semantic version: '${version}'`);
  process.exit(1);
}

const drift = [];

/** Apply `edit` to a text file; in check mode record the file instead of writing it. */
function update(file, edit) {
  const before = readFileSync(file, "utf8");
  const after = edit(before);
  if (after === before) return;
  if (check) drift.push(file);
  else writeFileSync(file, after);
}

/** Replace every match of `re` (which must match at least once) with `$1<version>$2`. */
function setAll(re, what) {
  return (text) => {
    if (!re.test(text)) throw new Error(`${what}: pattern ${re} not found`);
    re.lastIndex = 0;
    return text.replace(re, (_, pre, post) => `${pre}${version}${post}`);
  };
}

const dirs = (parent) =>
  existsSync(parent)
    ? readdirSync(parent, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(parent, d.name))
    : [];

// Cargo: the workspace version, and the pinned version of every internal path dependency.
update("Cargo.toml", setAll(/^(\[workspace\.package\][^[]*?^version = ")[^"]+(")/m, "Cargo.toml"));
for (const file of [...dirs("crates"), "sdks/rust"].map((d) => join(d, "Cargo.toml")).filter(existsSync)) {
  update(file, (text) =>
    text.replace(/(package = "deepstrike-[a-z-]+", path = "[^"]+", version = ")[^"]+(")/g, `$1${version}$2`),
  );
}
const internalCrates = readFileSync("Cargo.lock", "utf8")
  .match(/^name = "(?:deepstrike-[a-z-]+|ds-bindings-[a-z]+)"$/gm)
  ?.map((line) => line.slice(8, -1));
update("Cargo.lock", (text) =>
  (internalCrates ?? []).reduce(
    (acc, name) => acc.replace(new RegExp(`(^name = "${name}"\\nversion = ")[^"]+(")`, "m"), `$1${version}$2`),
    text,
  ),
);

// npm: the workspace root, its workspaces and the native platform packages.
const npmPackages = [".", "sdks/typescript", "sdks/wasm", ...dirs("packages"), "benchmarks", ...dirs("sdks/typescript/npm")]
  .map((d) => join(d, "package.json"))
  .filter(existsSync);
for (const file of npmPackages) {
  update(file, setAll(/^(\s*"version": ")[^"]+(")/m, file));
}
// Published add-on packages accept any @deepstrike/sdk of the same release line.
for (const file of npmPackages) {
  update(file, (text) =>
    text.replace(/("peerDependencies": \{[^}]*"@deepstrike\/sdk": "\^)[^"]+(")/, `$1${version}$2`),
  );
}
update("package-lock.json", (text) => {
  const lock = JSON.parse(text);
  lock.version = version;
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    // The root ("") and the workspaces; links and registry packages keep their own versions.
    if (!path.startsWith("node_modules/") && entry.version !== undefined) entry.version = version;
    if (!path.startsWith("node_modules/") && entry.peerDependencies?.["@deepstrike/sdk"]) {
      entry.peerDependencies["@deepstrike/sdk"] = `^${version}`;
    }
  }
  return `${JSON.stringify(lock, null, 2)}\n`;
});

// PyPI.
update("sdks/python/pyproject.toml", setAll(/^(\[project\][^[]*?^version = ")[^"]+(")/m, "pyproject.toml"));

// The version the SDKs report to MCP servers.
update("sdks/typescript/src/security.ts", setAll(/(clientInfo: \{ name: "deepstrike-v3", version: ")[^"]+(")/, "security.ts"));
update("sdks/python/deepstrike/security.py", setAll(/("clientInfo": \{"name": "deepstrike-v3-py", "version": ")[^"]+(")/, "security.py"));

// Each published package ships the root LICENSE.
const license = readFileSync("LICENSE", "utf8");
for (const file of [
  "sdks/python/LICENSE",
  "sdks/typescript/LICENSE",
  "sdks/wasm/LICENSE",
  "packages/store-postgres/LICENSE",
  "packages/workgraph/LICENSE",
]) {
  if (existsSync(file) && readFileSync(file, "utf8") === license) continue;
  if (check) drift.push(file);
  else writeFileSync(file, license);
}

if (check && drift.length > 0) {
  console.error(`Out of step with VERSION=${version} or the root LICENSE:\n  ${drift.join("\n  ")}`);
  console.error("Run `node scripts/sync-release-version.mjs` and commit the result.");
  process.exit(1);
}
console.log(check ? `All manifests carry ${version}.` : `Manifests set to ${version}.`);
