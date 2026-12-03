import { createHash } from "node:crypto";
import type { BlobStore } from "../../../sdks/typescript/dist/index.js";
import { PassthroughCodec, type StorageCodec } from "./codec.js";

export interface S3ClientLike {
  putObject(cmd: { Bucket: string; Key: string; Body: Buffer }): Promise<void>;
  getObject(cmd: { Bucket: string; Key: string; Range?: string }): Promise<{ Body: Buffer }>;
  headObject?(cmd: { Bucket: string; Key: string }): Promise<{ ContentLength: number } | null>;
  deleteObject(cmd: { Bucket: string; Key: string }): Promise<boolean>;
}

/** Reference in-memory S3-compatible client for offline testing and encryption-at-rest inspection. */
export class MemoryS3Client implements S3ClientLike {
  private readonly objects = new Map<string, Buffer>();

  private objectKey(bucket: string, key: string): string {
    return `${bucket}/${key}`;
  }

  async putObject(cmd: { Bucket: string; Key: string; Body: Buffer }): Promise<void> {
    this.objects.set(this.objectKey(cmd.Bucket, cmd.Key), Buffer.from(cmd.Body));
  }

  async getObject(cmd: { Bucket: string; Key: string; Range?: string }): Promise<{ Body: Buffer }> {
    const raw = this.objects.get(this.objectKey(cmd.Bucket, cmd.Key));
    if (!raw) throw new Error(`NoSuchKey: ${cmd.Bucket}/${cmd.Key}`);
    if (cmd.Range) {
      const m = /^bytes=(\d+)-(\d+)?$/.exec(cmd.Range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] !== undefined ? Number(m[2]) : raw.byteLength - 1;
        return { Body: Buffer.from(raw.subarray(start, end + 1)) };
      }
    }
    return { Body: Buffer.from(raw) };
  }

  async headObject(cmd: { Bucket: string; Key: string }): Promise<{ ContentLength: number } | null> {
    const raw = this.objects.get(this.objectKey(cmd.Bucket, cmd.Key));
    return raw ? { ContentLength: raw.byteLength } : null;
  }

  async deleteObject(cmd: { Bucket: string; Key: string }): Promise<boolean> {
    return this.objects.delete(this.objectKey(cmd.Bucket, cmd.Key));
  }

  /** Test inspection helper: read raw stored bytes directly from the bucket. */
  inspectRaw(bucket: string, key: string): Buffer | undefined {
    return this.objects.get(this.objectKey(bucket, key));
  }
}

export class S3BlobStore implements BlobStore {
  private readonly prefix: string;
  private readonly codec: StorageCodec;

  constructor(
    private readonly opts: {
      client: S3ClientLike;
      bucket: string;
      prefix?: string;
      codec?: StorageCodec;
    },
  ) {
    this.prefix = (opts.prefix ?? "deepstrike-blobs").replace(/^\/+|\/+$/g, "");
    this.codec = opts.codec ?? new PassthroughCodec();
  }

  static parseBlobRef(blobRef: string): { tenantId: string; sha256: string } {
    if (!blobRef.startsWith("blob://")) {
      throw new Error(`Invalid blob_ref '${blobRef}'`);
    }
    const rest = blobRef.slice("blob://".length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1) {
      throw new Error(`Invalid blob_ref '${blobRef}'`);
    }
    return { tenantId: rest.slice(0, slash), sha256: rest.slice(slash + 1) };
  }

  objectKeyFor(tenantId: string, sha256: string): string {
    return this.prefix ? `${this.prefix}/${tenantId}/${sha256}` : `${tenantId}/${sha256}`;
  }

  async put(
    tenantId: string,
    bytes: Buffer,
  ): Promise<{ blob_ref: string; sha256: string; byte_len: number }> {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const encoded = this.codec.encode(bytes);
    await this.opts.client.putObject({
      Bucket: this.opts.bucket,
      Key: this.objectKeyFor(tenantId, sha256),
      Body: encoded,
    });
    return {
      blob_ref: `blob://${tenantId}/${sha256}`,
      sha256,
      byte_len: bytes.byteLength,
    };
  }

  async readRange(
    blobRef: string,
    offset: number,
    limit: number,
  ): Promise<{ content: Buffer; total_bytes: number; has_more: boolean }> {
    const { tenantId, sha256 } = S3BlobStore.parseBlobRef(blobRef);
    const key = this.objectKeyFor(tenantId, sha256);

    if (this.codec instanceof PassthroughCodec && this.opts.client.headObject) {
      const head = await this.opts.client.headObject({ Bucket: this.opts.bucket, Key: key });
      if (!head) throw new Error(`Blob not found: ${blobRef}`);
      const total = head.ContentLength;
      if (offset >= total || limit <= 0) {
        return { content: Buffer.alloc(0), total_bytes: total, has_more: false };
      }
      const end = Math.min(total - 1, offset + limit - 1);
      const obj = await this.opts.client.getObject({
        Bucket: this.opts.bucket,
        Key: key,
        Range: `bytes=${offset}-${end}`,
      });
      return {
        content: obj.Body,
        total_bytes: total,
        has_more: offset + obj.Body.byteLength < total,
      };
    }

    const obj = await this.opts.client.getObject({ Bucket: this.opts.bucket, Key: key });
    const full = this.codec.decode(obj.Body);
    const total = full.byteLength;
    if (offset >= total || limit <= 0) {
      return { content: Buffer.alloc(0), total_bytes: total, has_more: false };
    }
    const end = Math.min(total, offset + limit);
    const slice = Buffer.from(full.subarray(offset, end));
    return {
      content: slice,
      total_bytes: total,
      has_more: end < total,
    };
  }

  async delete(blobRef: string): Promise<boolean> {
    const { tenantId, sha256 } = S3BlobStore.parseBlobRef(blobRef);
    return this.opts.client.deleteObject({
      Bucket: this.opts.bucket,
      Key: this.objectKeyFor(tenantId, sha256),
    });
  }
}
