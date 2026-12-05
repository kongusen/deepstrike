export interface WasmBlobPutResult {
  blob_ref: string;
  sha256: string;
  byte_len: number;
}

export interface WasmBlobRangePage {
  content: Uint8Array;
  total_bytes: number;
  has_more: boolean;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes).buffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Pure Web-standard in-memory BlobStore (browser/edge safe, content-addressed `blob://`). */
export class InMemoryWasmBlobStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(tenantId: string, bytes: Uint8Array): Promise<WasmBlobPutResult> {
    const sha256 = await sha256Hex(bytes);
    const ref = `blob://${tenantId}/${sha256}`;
    this.blobs.set(ref, new Uint8Array(bytes));
    return { blob_ref: ref, sha256, byte_len: bytes.byteLength };
  }

  async readRange(blobRef: string, offset: number, limit: number): Promise<WasmBlobRangePage> {
    const raw = this.blobs.get(blobRef);
    if (!raw) throw new Error(`Blob not found: ${blobRef}`);
    const total = raw.byteLength;
    if (offset >= total || limit <= 0) {
      return { content: new Uint8Array(0), total_bytes: total, has_more: false };
    }
    const end = Math.min(total, offset + limit);
    return {
      content: raw.subarray(offset, end),
      total_bytes: total,
      has_more: end < total,
    };
  }

  async delete(blobRef: string): Promise<boolean> {
    return this.blobs.delete(blobRef);
  }
}

export interface WasmStoredSuspension {
  suspensionId: string;
  runId: string;
  kind: Record<string, unknown>;
  snapshot: unknown;
  /** Whether the run was tainted when it parked; restored on resume. */
  tainted?: boolean;
}

export class InMemoryWasmSuspensionStore {
  private readonly items = new Map<string, WasmStoredSuspension>();

  save(entry: WasmStoredSuspension): void {
    this.items.set(entry.suspensionId, entry);
  }

  load(suspensionId: string): WasmStoredSuspension | undefined {
    return this.items.get(suspensionId);
  }

  delete(suspensionId: string): boolean {
    return this.items.delete(suspensionId);
  }
}
