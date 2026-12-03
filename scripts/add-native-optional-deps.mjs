#!/usr/bin/env node
// Release step: lists the native platform packages (sdks/typescript/npm/*) as optional
// dependencies of @deepstrike/sdk, pinned to the SDK's version, so npm installs the one matching
// the user's platform. The committed manifest leaves them out: the workspace's `npm ci` could not
// resolve versions that are not published yet.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sdkManifest = "sdks/typescript/package.json";
const sdk = JSON.parse(readFileSync(sdkManifest, "utf8"));
const optionalDependencies = {};
for (const dir of readdirSync("sdks/typescript/npm").sort()) {
  const pkg = JSON.parse(readFileSync(join("sdks/typescript/npm", dir, "package.json"), "utf8"));
  if (pkg.version !== sdk.version) {
    throw new Error(`${pkg.name} is at ${pkg.version}, @deepstrike/sdk at ${sdk.version}`);
  }
  optionalDependencies[pkg.name] = pkg.version;
}
sdk.optionalDependencies = optionalDependencies;
writeFileSync(sdkManifest, `${JSON.stringify(sdk, null, 2)}\n`);
console.log(`@deepstrike/sdk optionalDependencies: ${Object.keys(optionalDependencies).join(", ")}`);
