import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Artifact, GoalSpec, Observation } from "./rules.js";

export const execute = promisify(execFile);
export async function get(url: string, limit = 4 * 1024 * 1024, revalidate = false) {
  const { stdout } = await execute("curl", [
    "-q", "--silent", "--show-error", "--proto", "=https", "--connect-timeout", "8",
    "--max-time", "35", "--max-filesize", String(limit), "--write-out", "%{http_code}",
    ...(revalidate ? ["--header", "Cache-Control: no-cache"] : []), url,
  ], { encoding: "buffer", maxBuffer: limit + 3, timeout: 40_000 });
  return { status: Number(stdout.subarray(-3).toString()), body: stdout.subarray(0, -3) };
}

export async function lookup(spec: GoalSpec, key: string, read = get): Promise<Artifact> {
  const [registry, name] = key.split(":");
  const version = spec.target.tag.slice(1);
  const url = registry === "npm" ? "https://registry.npmjs.org/" + name.replace("/", "%2F") + "/" + version
    : registry === "pypi" ? "https://pypi.org/pypi/deepstrike/" + version + "/json"
    : "https://index.crates.io/de/ep/" + name;
  try {
    const { status, body } = await read(url);
    if (status === 404) return "not-found";
    if (status !== 200) return "timeout";
    const raw = body.toString("utf8").trim();
    if (registry === "crates.io") {
      const entries = raw.split("\n").map(line => JSON.parse(line));
      if (entries.some(item => item.name !== name || !item.vers)) return "timeout";
      const item = entries.find(item => item.vers === version);
      if (!item) return "not-found";
      if (!/^[0-9a-f]{64}$/.test(item.cksum)) return "timeout";
      return { version, url, digest: item.cksum, ...(item.yanked ? { mismatch: "已撤回" } : {}) };
    }
    const data = JSON.parse(raw);
    if (registry === "pypi") {
      if (data.info.name !== name || !data.info.version) return "timeout";
      const hashes = data.urls.filter((file: { yanked: boolean }) => !file.yanked)
        .map((file: { digests: { sha256: string } }) => file.digests.sha256);
      if (!hashes.length || hashes.some((hash: string) => !/^[0-9a-f]{64}$/.test(hash))) return "timeout";
      return { version: data.info.version, url, digest: hashes.sort().join(",") };
    }
    if (data.name !== name || !data.version || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(data.dist.integrity))
      return "timeout";
    const item: Artifact = { version: data.version, url, digest: data.dist.integrity };
    if (name === "@deepstrike/sdk") {
      const expected = spec.packages.filter(pkg => pkg.startsWith("npm:@deepstrike/core-"));
      const native = Object.keys(data.optionalDependencies ?? {}).filter(pkg => pkg.startsWith("@deepstrike/core-"));
      if (native.length !== expected.length || expected.some(pkg => data.optionalDependencies?.[pkg.slice(4)] !== version))
        item.mismatch = "原生依赖与 tag 清单不符";
    }
    return item;
  } catch {
    return "timeout";
  }
}

export async function artifacts(spec: GoalSpec, active = () => true, read = get): Promise<Observation> {
  const packages: Record<string, Artifact> = {};
  for (let i = 0; i < spec.packages.length; i += 5) {
    if (!active()) break;
    await Promise.all(spec.packages.slice(i, i + 5).map(async key => {
      packages[key] = await lookup(spec, key, read);
    }));
  }
  return { criterionId: "artifacts", packages };
}

// Scope the check to the rendered installation article, excluding navigation and Next.js payloads.
export function parsePage(url: string, html: string) {
  const article = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (!article) return;
  const text = article.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, "").replace(/&quot;|&#34;/g, '"').replace(/&nbsp;/g, " ");
  const declared = text.match(/DeepStrike\s+v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)\s/)?.[1];
  if (!declared) return;
  const pattern = /(?:@deepstrike\/[\w-]+@|deepstrike\s*==\s*|deepstrike-sdk\s*(?:=\s*["']|@))([~^=]?\d+\.\d+\.\d+(?:-[\w.-]+)?)/g;
  return { url, declared, pins: Array.from(text.matchAll(pattern), match => match[1]) };
}

export async function website(read = get, languages: readonly ("en" | "zh")[] = ["en", "zh"]): Promise<Observation> {
  const result: Extract<Observation, { criterionId: "website" }> = { criterionId: "website", pages: {} };
  await Promise.all(languages.map(async lang => {
    const url = "https://deepstrike.cc" + (lang === "zh" ? "/zh" : "") + "/docs/getting-started/installation";
    try {
      const { status, body } = await read(url);
      if (status === 200) result.pages[lang] = parsePage(url, body.toString());
    } catch { /* A missing page is unknown, never a pass. */ }
  }));
  return result;
}
