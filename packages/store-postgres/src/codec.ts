import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export interface StorageCodec {
  readonly name: string;
  encode(raw: Buffer): Buffer;
  decode(encoded: Buffer): Buffer;
}

export class PassthroughCodec implements StorageCodec {
  readonly name = "passthrough";
  encode(raw: Buffer): Buffer {
    return raw;
  }
  decode(encoded: Buffer): Buffer {
    return encoded;
  }
}

export class GzipCodec implements StorageCodec {
  readonly name = "gzip";
  encode(raw: Buffer): Buffer {
    return gzipSync(raw);
  }
  decode(encoded: Buffer): Buffer {
    return gunzipSync(encoded);
  }
}

const MAGIC = Buffer.from("DSENC1", "ascii");

/**
 * Envelope encryption codec using AES-256-GCM with optional gzip pre-compression.
 * Wire frame: "DSENC1" (6B) | keyIdLen (2B BE) | keyId | flags (1B, bit0=gzip) | iv (12B) | tag (16B) | ciphertext
 */
export class AesGcmEnvelopeCodec implements StorageCodec {
  readonly name = "aes-256-gcm";
  private readonly keyring = new Map<string, Buffer>();
  private readonly activeKeyId: string;
  private readonly compress: boolean;

  constructor(opts: {
    keyId: string;
    key: Buffer;
    extraKeys?: Record<string, Buffer>;
    compress?: boolean;
  }) {
    if (opts.key.byteLength !== 32) {
      throw new Error(`AesGcmEnvelopeCodec requires 32-byte key, got ${opts.key.byteLength}`);
    }
    this.activeKeyId = opts.keyId;
    this.keyring.set(opts.keyId, opts.key);
    for (const [kid, k] of Object.entries(opts.extraKeys ?? {})) {
      if (k.byteLength !== 32) throw new Error(`Key '${kid}' must be 32 bytes`);
      this.keyring.set(kid, k);
    }
    this.compress = opts.compress ?? true;
  }

  encode(raw: Buffer): Buffer {
    const key = this.keyring.get(this.activeKeyId)!;
    const keyIdBuf = Buffer.from(this.activeKeyId, "utf8");
    const payload = this.compress ? gzipSync(raw) : raw;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    const tag = cipher.getAuthTag();

    const header = Buffer.alloc(6 + 2 + keyIdBuf.byteLength + 1);
    MAGIC.copy(header, 0);
    header.writeUInt16BE(keyIdBuf.byteLength, 6);
    keyIdBuf.copy(header, 8);
    header[8 + keyIdBuf.byteLength] = this.compress ? 1 : 0;

    return Buffer.concat([header, iv, tag, encrypted]);
  }

  decode(encoded: Buffer): Buffer {
    if (encoded.byteLength < 6 + 2 + 1 + 12 + 16 || !encoded.subarray(0, 6).equals(MAGIC)) {
      throw new Error("Invalid AesGcmEnvelopeCodec frame header");
    }
    const keyIdLen = encoded.readUInt16BE(6);
    const keyIdStart = 8;
    const keyIdEnd = keyIdStart + keyIdLen;
    if (encoded.byteLength < keyIdEnd + 1 + 12 + 16) {
      throw new Error("Truncated AesGcmEnvelopeCodec frame");
    }
    const keyId = encoded.subarray(keyIdStart, keyIdEnd).toString("utf8");
    const key = this.keyring.get(keyId);
    if (!key) {
      throw new Error(`Unknown encryption keyId '${keyId}'`);
    }
    const flags = encoded[keyIdEnd];
    const ivStart = keyIdEnd + 1;
    const tagStart = ivStart + 12;
    const cipherStart = tagStart + 16;

    const decipher = createDecipheriv("aes-256-gcm", key, encoded.subarray(ivStart, tagStart));
    decipher.setAuthTag(encoded.subarray(tagStart, cipherStart));
    const plaintext = Buffer.concat([decipher.update(encoded.subarray(cipherStart)), decipher.final()]);
    return (flags & 1) === 1 ? gunzipSync(plaintext) : plaintext;
  }
}
