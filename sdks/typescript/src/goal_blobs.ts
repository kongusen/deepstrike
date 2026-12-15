import { createHash } from "node:crypto";
import type { BlobStore } from "./native.js";
import type { Evidence } from "./goals.js";

export interface ExternalProof extends Evidence { parts: string[] }
export type Proof = { evidence: string; blob?: ExternalProof; bytes: Buffer | null };
const chunkSize = 256 * 1024;
const maxBytes = 64 * 1024 * 1024; // BlobStore.put accepts one Buffer.
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function valid(tenant: string, ref: Evidence) {
  if (!tenant || /[\\/\x00-\x1f]/.test(tenant) || tenant.includes("..") ||
      !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.blob_ref !== "blob://" + tenant + "/" + ref.sha256 ||
      !Number.isSafeInteger(ref.byte_len) || ref.byte_len <= 0 || ref.byte_len > maxBytes)
    throw new Error("invalid_blob_reference");
}

export function validateManifest(tenant: string, ref: ExternalProof) {
  valid(tenant, ref);
  if (!Array.isArray(ref.parts) || ref.parts.length !== Math.ceil(ref.byte_len / chunkSize) ||
      ref.parts.some(hash => !/^[a-f0-9]{64}$/.test(hash))) throw new Error("invalid_blob_manifest");
}

async function part(store: BlobStore, ref: Evidence, offset: number) {
  const size = Math.min(ref.byte_len - offset, chunkSize);
  const { content, total_bytes } = await store.readRange(ref.blob_ref, offset, size);
  if (total_bytes !== ref.byte_len || content.length !== size) throw new Error("blob_length_mismatch");
  return content;
}

async function scan(store: BlobStore, ref: Evidence, output?: Buffer) {
  const parts = [];
  const hash = createHash("sha256");
  for (let offset = 0; offset < ref.byte_len; offset += chunkSize) {
    const bytes = await part(store, ref, offset);
    hash.update(bytes);
    parts.push(digest(bytes));
    if (output) bytes.copy(output, offset);
  }
  if (hash.digest("hex") !== ref.sha256) throw new Error("corrupt_blob");
  return parts;
}

export async function proofFor(store: BlobStore | undefined, tenant: string, value: Uint8Array | Evidence): Promise<Proof> {
  if (value instanceof Uint8Array) {
    if (!value.byteLength) throw new Error("empty_evidence");
    if (value.byteLength > 1024 * 1024) throw new Error("evidence_too_large");
    const bytes = Buffer.from(value);
    return { bytes, evidence: digest(bytes) };
  }
  const { sha256, blob_ref, byte_len } = value;
  const ref = { sha256, blob_ref, byte_len };
  valid(tenant, ref);
  if (!store) throw new Error("blob_store_required");
  return { bytes: null, evidence: sha256, blob: { ...ref, parts: await scan(store, ref) } };
}

export async function readProof(store: BlobStore | undefined, tenant: string, ref: ExternalProof, collect = false) {
  validateManifest(tenant, ref);
  if (!store) throw new Error("blob_store_required");
  const output = collect ? Buffer.alloc(ref.byte_len) : undefined;
  const hashes = await scan(store, ref, output);
  if (hashes.some((hash, i) => hash !== ref.parts[i])) throw new Error("corrupt_blob_manifest");
  return output;
}

export interface Parts {
  load(index: number): Promise<Uint8Array | undefined>;
  save(index: number, bytes: Buffer): Promise<void>;
}

// The destination checkpoint contains actual verified bytes. The source can
// disappear at any range boundary, including just after the final PUT.
export async function transferBlob(source: BlobStore | undefined, destination: BlobStore | undefined,
  tenant: string, ref: ExternalProof, parts: Parts) {
  validateManifest(tenant, ref);
  if (!destination) throw new Error("blob_store_required");
  try {
    await readProof(destination, tenant, ref);
    return; // Already present, including a lost upload acknowledgement.
  } catch (error) {
    // Only an explicit miss permits PUT. A timeout may hide a successful
    // previous upload, and corrupt pre-existing evidence needs investigation.
    const e = error as { code?: string; name?: string; message?: string };
    if (!["ENOENT", "NoSuchKey", "NotFound"].includes(e?.code ?? "") &&
        !["NoSuchKey", "NotFound"].includes(e?.name ?? "") &&
        !/^(?:not found: )?blob not found: |^NoSuchKey: /i.test(e?.message ?? "")) throw error;
  }
  const output = Buffer.alloc(ref.byte_len);
  for (const [index, hash] of ref.parts.entries()) {
    const offset = index * chunkSize;
    const saved = await parts.load(index);
    let bytes: Buffer | undefined = saved && Buffer.from(saved);
    if (!bytes || digest(bytes) !== hash) {
      if (!source) throw new Error("blob_store_required");
      bytes = await part(source, ref, offset);
      if (digest(bytes) !== hash) throw new Error("corrupt_source_chunk");
      await parts.save(index, bytes);
    }
    bytes.copy(output, offset);
  }
  if (digest(output) !== ref.sha256) throw new Error("corrupt_transfer");
  const stored = await destination.put(tenant, output);
  if (stored.blob_ref !== ref.blob_ref || stored.sha256 !== ref.sha256 || stored.byte_len !== ref.byte_len)
    throw new Error("invalid_blob_receipt");
  await readProof(destination, tenant, ref);
}
