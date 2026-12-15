import type { BlobStore } from "@deepstrike/sdk";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readBytes, type Evidence } from "@deepstrike/sdk/goals";

type Asset = { path: string; byteSize: number; mimeType: string };
type Manifest = {
  version: number; format: string;
  document: { componentId: string; title: string; path: string };
  assets: Asset[];
  references: { referenceId: string; targetId: string; imagePaths: string[] }[];
};
export type Target = { componentId: string; documentSha256: string; bundleSha256: string };
export type Snapshot = { manifest: Evidence; document: Evidence; assets: Evidence[] };
const limit = 24 * 1024 * 1024;
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const decode = (bytes: Buffer) => new TextDecoder("utf8", { fatal: true }).decode(bytes);
const nonempty = (s: unknown) => typeof s === "string" && s.trim().length > 0;

// AIPRD documentMarkdownBundle v1. Read only declared files, never fetch a URL.
function parse(bytes: Buffer) {
  const m: Manifest = JSON.parse(decode(bytes));
  if (m.version !== 1 || m.format !== "markdown" || m.document?.path !== "document.md" ||
      !nonempty(m.document.componentId) || !nonempty(m.document.title) ||
      !Array.isArray(m.assets) || !Array.isArray(m.references)) throw new Error("Invalid Markdown manifest");
  const paths = new Set<string>();
  for (const asset of m.assets) {
    if (typeof asset.path !== "string" || !/^assets\/[a-f0-9]{64}\.[a-z0-9]+$/.test(asset.path) ||
        paths.has(asset.path) || !/^image\/[\w.+-]+$/.test(asset.mimeType) ||
        !Number.isSafeInteger(asset.byteSize) || asset.byteSize < 1) throw new Error("Invalid asset");
    paths.add(asset.path);
  }
  for (const ref of m.references) {
    if (!nonempty(ref.referenceId) || !nonempty(ref.targetId) || !Array.isArray(ref.imagePaths) ||
        !ref.imagePaths.length || ref.imagePaths.some(path => !paths.has(path)))
      throw new Error("Unresolved component reference");
  }
  return m;
}

function validate(manifest: Buffer, document: Buffer, assets: Buffer[]) {
  const m = parse(manifest);
  if (m.assets.length !== assets.length) throw new Error("Missing assets");
  m.assets.forEach(({ path, mimeType, byteSize }, i) => {
    const digest = createHash("sha256").update(mimeType).update("\0").update(assets[i]).digest("hex");
    if (assets[i].length !== byteSize || !path.startsWith("assets/" + digest + "."))
      throw new Error("Asset integrity mismatch");
  });
  const documentSha256 = hash(document);
  const markdown = decode(document);
  const registered = new Set(m.assets.map(asset => asset.path));
  for (const [, path] of markdown.matchAll(/!\[(?:\\.|[^\]\\])*\]\(([^)]+)\)/g))
    if (!registered.has(path)) throw new Error("Undeclared image in document");
  // Manifest paths commit to the MIME type and bytes of every referenced image.
  const bundleSha256 = hash(JSON.stringify([hash(manifest), documentSha256]));
  const target: Target = { componentId: m.document.componentId, documentSha256, bundleSha256 };
  return { target, markdown, title: m.document.title };
}

export function loadBundle(root: string) {
  let remaining = limit;
  function read(name: string) {
    const path = join(root, name);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > remaining) throw new Error("Invalid or oversized bundle file");
    const content = readFileSync(path);
    remaining -= content.length;
    if (remaining < 0) throw new Error("Bundle too large");
    return content;
  }
  const manifest = read("manifest.json");
  const document = read("document.md");
  const m = parse(manifest);
  if (m.assets.length && !lstatSync(join(root, "assets")).isDirectory()) throw new Error("Invalid assets directory");
  const assets = m.assets.map(asset => read(asset.path));
  const { target } = validate(manifest, document, assets);
  return {
    target,
    async save(blobs: BlobStore): Promise<Snapshot> {
      const put = (bytes: Buffer) => blobs.put("aiprd", bytes);
      return { manifest: await put(manifest), document: await put(document), assets: await Promise.all(assets.map(put)) };
    },
  };
}

export async function restore(blobs: BlobStore, snapshot: Snapshot) {
  const read = (ref: Evidence) => readBytes(blobs, ref);
  return validate(await read(snapshot.manifest), await read(snapshot.document), await Promise.all(snapshot.assets.map(read)));
}
export type Document = Awaited<ReturnType<typeof restore>>;
