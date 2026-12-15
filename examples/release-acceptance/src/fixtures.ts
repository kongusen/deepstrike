import { createHash } from "node:crypto";
import { criteria, type GoalSpec, type Observation } from "./rules.js";

// Frozen from v0.3.3. The Node release generates optionalDependencies from
// sdks/typescript/npm/*/package.json. Never read the current branch during replay.
export const spec: GoalSpec = {
  goalId: "release/kongusen/deepstrike/v0.3.3",
  version: 1,
  owner: "fixture/release-owner",
  target: {
    repo: "kongusen/deepstrike",
    tag: "v0.3.3",
    commit: "aee0b42bf71d56fdd8766f643b60f7c74978142e",
  },
  checkerVersion: "offline-v1",
  criteria,
  platform: "linux-x64-gnu",
  packages: [
    "npm:@deepstrike/sdk", "npm:@deepstrike/wasm",
    "npm:@deepstrike/store-postgres", "npm:@deepstrike/workgraph",
    "npm:@deepstrike/core-darwin-arm64", "npm:@deepstrike/core-darwin-x64",
    "npm:@deepstrike/core-linux-arm64-gnu", "npm:@deepstrike/core-linux-arm64-musl",
    "npm:@deepstrike/core-linux-x64-gnu", "npm:@deepstrike/core-linux-x64-musl",
    "npm:@deepstrike/core-win32-x64-msvc",
    "pypi:deepstrike",
    "crates.io:deepstrike-tokenizer", "crates.io:deepstrike-kernel", "crates.io:deepstrike-runtime",
    "crates.io:deepstrike-store-sqlite", "crates.io:deepstrike-sdk",
  ],
};

// All observations, timestamps and digests below are synthetic.
const version = "0.3.3";
const packages = Object.fromEntries(spec.packages.map(name => [name, {
  version, digest: createHash("sha256").update("fixture:" + name + "@" + version).digest("hex"),
}]));
function website(declared: string): Observation {
  const page = (lang: string) => ({ url: "fixture://" + lang + "/install", declared, pins: [declared] });
  return { criterionId: "website", pages: { en: page("en"), zh: page("zh") } };
}
const run = (name: string) => ({
  version, platform: "linux-x64-gnu", isolated: true, exitCode: 0, logRef: "fixture://logs/" + name,
});

export const initial: Observation[] = [
  { criterionId: "artifacts", packages },
  { criterionId: "smoke", runs: {} },
  website("0.3.2"),
];

export const updates = {
  "site-fixed": website(version),
  "smoke-passed": { criterionId: "smoke", runs: { node: run("node"), wasm: run("wasm") } },
} satisfies Record<string, Observation>;
