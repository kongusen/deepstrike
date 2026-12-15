import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute, get } from "./registry.js";
import { root } from "./release.js";
import type { GoalSpec, Observation } from "./rules.js";

type Artifacts = Extract<Observation, { criterionId: "artifacts" }>;
type Smoke = Extract<Observation, { criterionId: "smoke" }>;

async function stage(dir: string, name: string, version: string, digest: string) {
  const url = "https://registry.npmjs.org/@deepstrike/" + name + "/-/" + name + "-" + version + ".tgz";
  const { status, body } = await get(url, 48 * 1024 * 1024);
  if (status !== 200 || "sha512-" + createHash("sha512").update(body).digest("base64") !== digest)
    throw new Error("下载失败或摘要不匹配 " + name);
  await writeFile(join(dir, name + ".tgz"), body, { mode: 0o644 });
}

// Only verified archives and the two local smoke scripts cross the container boundary.
// No host npm config, lifecycle scripts, network, writable mounts or Docker socket.
export async function smoke(spec: GoalSpec, artifacts: Artifacts, active = () => true): Promise<Smoke> {
  const version = spec.target.tag.slice(1);
  const native = "core-" + spec.platform;
  const temp = await mkdtemp(join(tmpdir(), "release-smoke-"));
  const dir = join(temp, "inputs");
  const digests: Record<string, string> = {};
  const result: Smoke = { criterionId: "smoke", runs: {}, digests };
  try {
    await mkdir(dir);
    for (const name of ["sdk", native, "wasm"]) {
      if (!active()) return result;
      const item = artifacts.packages["npm:@deepstrike/" + name];
      if (!item || typeof item === "string" || item.version !== version) throw new Error("缺少制品证据");
      digests[name] = item.digest;
      await stage(dir, name, version, item.digest);
    }
    for (const name of ["node", "wasm"]) {
      const script = name + "-sdk.mjs";
      await copyFile(join(root, "scripts/smoke", script), join(dir, script));
    }
    const arch = spec.platform === "linux-arm64-gnu" ? "arm64" : "amd64";
    for (const name of ["node", "wasm"] as const) {
      if (!active()) return result;
      const args = [
        "run", "--rm", "--pull=never", "--platform=linux/" + arch, "--network=none", "--read-only",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=100", "--memory=768m",
        "--tmpfs=/work:rw,exec,size=320m,mode=1777", "--user=1000:1000", "--workdir=/work",
        "--mount", "type=bind,src=" + dir + ",dst=/inputs,readonly",
        "-e", "HOME=/work", "-e", "TMPDIR=/work", "node:22-bookworm-slim",
        "timeout", "60", "sh", "-ec", [
          'cp /inputs/"$1"-sdk.mjs .',
          'if [ "$1" = node ]; then files="/inputs/sdk.tgz /inputs/$2.tgz"; else files=/inputs/wasm.tgz; fi',
          'npm install --offline --ignore-scripts --no-audit --no-fund $files',
          'node -e \'for (const name of process.argv.slice(2)) if (require("./node_modules/@deepstrike/"+name+"/package.json").version !== process.argv[1]) process.exit(1)\' "$3" "$4" ${5:-}',
          'node "$1"-sdk.mjs',
        ].join("\n"), "check", name, native, version, ...(name === "node" ? ["sdk", native] : ["wasm"]),
      ];
      let exitCode = 0, log: string;
      try {
        const output = await execute("docker", args, { timeout: 75_000 });
        log = output.stdout + output.stderr;
      } catch (err) {
        const failure = err as { code?: number; stdout?: string; stderr?: string };
        if (typeof failure.code !== "number" || failure.code >= 124) throw new Error("Docker 不可用或隔离测试超时");
        exitCode = failure.code;
        log = (failure.stdout ?? "") + (failure.stderr ?? "");
      }
      result.runs[name] = { version, platform: spec.platform, isolated: true, exitCode,
        logRef: "#/observation/runs/" + name + "/log", log: log.slice(-4096) };
    }
  } catch (error) {
    result.error = error instanceof Error && !error.message.startsWith("Command failed")
      ? error.message.split("\n")[0] : "制品下载或容器启动失败";
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return result;
}
