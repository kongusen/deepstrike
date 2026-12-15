import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { criteria, type GoalSpec } from "./rules.js";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export function releaseSpec(tag: string, platform = "linux-" + process.arch + "-gnu"): GoalSpec {
  if (!/^v0\.3\.\d+$/.test(tag) || !/^linux-(arm64|x64)-gnu$/.test(platform))
    throw new Error("Expected a local v0.3.x tag and a Linux arm64/x64 GNU target");
  const commit = git("rev-parse", "--verify", "refs/tags/" + tag + "^{commit}");
  const read = (path: string) => git("show", commit + ":" + path);
  const version = tag.slice(1);
  if (read("VERSION") !== version) throw new Error("Tag and release version differ");
  const native = git("ls-tree", "-r", "--name-only", commit, "sdks/typescript/npm")
    .split("\n").filter(path => path.endsWith("/package.json"));
  const manifests = ["sdks/typescript", "sdks/wasm", "packages/store-postgres", "packages/workgraph"]
    .map(dir => dir + "/package.json").concat(native);
  const packages = manifests.map(path => {
    const pkg = JSON.parse(read(path));
    if (pkg.version !== version || !/^@deepstrike\/[a-z0-9-]+$/.test(pkg.name))
      throw new Error("Invalid package at " + path);
    return "npm:" + pkg.name;
  });
  // Parse the data, never execute a release script from the target.
  const crates = read("scripts/publish-crates.sh").match(/^CRATES=\(([^)]+)\)/m)?.[1].split(/\s+/);
  const python = read("sdks/python/pyproject.toml").match(/^\[project\]\s*([^[]+)/m)?.[1];
  if (!crates?.length || !crates.every(name => /^deepstrike-[a-z-]+$/.test(name)) ||
      !packages.includes("npm:@deepstrike/core-" + platform) ||
      !packages.includes("npm:@deepstrike/sdk") || !packages.includes("npm:@deepstrike/wasm") ||
      !python?.includes('name = "deepstrike"') || !python.includes('version = "' + version + '"'))
    throw new Error("Unsupported release layout");
  packages.push("pypi:deepstrike", ...crates.map(name => "crates.io:" + name));
  if (new Set(packages).size !== packages.length) throw new Error("Duplicate release package");
  return {
    goalId: "release/kongusen/deepstrike/" + tag, owner: "local/release-owner", version: 1,
    target: { repo: "kongusen/deepstrike", tag, commit }, criteria, packages, platform,
    checkerVersion: "release-v1",
  };
}
