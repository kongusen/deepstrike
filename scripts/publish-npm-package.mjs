#!/usr/bin/env node
// Publishes a package directory or a packed .tgz, unless that exact version is already on npm, so
// a re-run of a release workflow skips what an earlier run published.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const target = resolve(process.argv[2] ?? ".");
const manifest = target.endsWith(".tgz")
  ? execFileSync("tar", ["-xzOf", target, "package/package.json"], { encoding: "utf8" })
  : readFileSync(resolve(target, "package.json"), "utf8");
const pkg = JSON.parse(manifest);
const spec = `${pkg.name}@${pkg.version}`;

try {
  execFileSync("npm", ["view", spec, "version"], { stdio: "ignore" });
  console.log(`Skipping ${spec}: already published`);
} catch {
  execFileSync("npm", ["publish", target, "--access", "public"], { stdio: "inherit" });
}
