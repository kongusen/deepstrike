import { createHash } from "node:crypto";
import type { BlobStore } from "./native.js";
import type { Attachment, PreparedRequest, RunConfig, TurnMessage } from "./types.js";

/**
 * Build an attachment (an image or a PDF) from its bytes, or from base64 text.
 *
 * ```js
 * await runAgent(agent, "What is wrong with this layout?", {
 *   attachments: [attachment("image/png", await readFile("screen.png"))],
 * });
 * ```
 */
export function attachment(
  mediaType: string,
  data: Uint8Array | ArrayBuffer | string,
  opts: { name?: string; tokenEstimate?: number } = {},
): Attachment {
  const bytes =
    typeof data === "string"
      ? Buffer.from(data, "base64")
      : data instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(data))
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return {
    media_type: mediaType,
    data: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byte_len: bytes.byteLength,
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.tokenEstimate !== undefined ? { token_estimate: opts.tokenEstimate } : {}),
  };
}

const TOOL_RESULT_BRAND = "__ds_tool_result";

export interface ToolResultWithAttachments {
  [TOOL_RESULT_BRAND]: true;
  content: unknown;
  attachments: Attachment[];
}

/**
 * A tool's return value that carries attachments next to its content, for example a screenshot
 * for a vision model to look at. `content` is formatted like any other tool return value.
 */
export function toolResult(opts: { content: unknown; attachments?: Attachment[] }): ToolResultWithAttachments {
  return { [TOOL_RESULT_BRAND]: true, content: opts.content, attachments: opts.attachments ?? [] };
}

export function isToolResultWithAttachments(raw: unknown): raw is ToolResultWithAttachments {
  return typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)[TOOL_RESULT_BRAND] === true;
}

const CHILD_RUNS_PENDING_BRAND = "__ds_child_runs_pending";

export interface ChildRunsPendingResult {
  [CHILD_RUNS_PENDING_BRAND]: true;
  childRunIds: string[];
  waitMode: "all" | "any";
  metadata?: Record<string, unknown>;
}

/**
 * Branded tool return indicating this tool delegated execution to one or more child runs and
 * the parent kernel should enter `SuspensionKind::ChildRuns` until resolved.
 */
export function childRunsPending(opts: {
  childRunIds: string[];
  waitMode?: "all" | "any";
  metadata?: Record<string, unknown>;
}): ChildRunsPendingResult {
  return {
    [CHILD_RUNS_PENDING_BRAND]: true,
    childRunIds: opts.childRunIds,
    waitMode: opts.waitMode ?? "all",
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
}

export function isChildRunsPending(raw: unknown): raw is ChildRunsPendingResult {
  return (
    typeof raw === "object" &&
    raw !== null &&
    (raw as Record<string, unknown>)[CHILD_RUNS_PENDING_BRAND] === true
  );
}

/** Move inline attachment bytes into the blob store, so snapshots and journals stay small. */
export async function offloadAttachments(
  attachments: Attachment[] | undefined,
  tenantId: string,
  blobStore: BlobStore | undefined,
): Promise<Attachment[] | undefined> {
  if (!attachments?.length || !blobStore) return attachments;
  return Promise.all(
    attachments.map(async (a) => {
      if (a.data === undefined || a.blob_ref !== undefined) return a;
      const { data, ...rest } = a;
      const handle = await blobStore.put(tenantId, Buffer.from(data, "base64"));
      return { ...rest, blob_ref: handle.blob_ref, sha256: handle.sha256, byte_len: handle.byte_len };
    }),
  );
}

/** `offloadAttachments` for a run's goal attachments and history. */
export async function offloadConfigAttachments(
  config: RunConfig,
  tenantId: string,
  blobStore: BlobStore | undefined,
): Promise<RunConfig> {
  if (!blobStore || (!config.goal_attachments?.length && !config.history?.length)) return config;
  const history = config.history
    ? await Promise.all(
        config.history.map(async (m): Promise<TurnMessage> =>
          m.role === "assistant" || !m.attachments?.length
            ? m
            : { ...m, attachments: await offloadAttachments(m.attachments, tenantId, blobStore) },
        ),
      )
    : undefined;
  return {
    ...config,
    ...(config.goal_attachments
      ? { goal_attachments: await offloadAttachments(config.goal_attachments, tenantId, blobStore) }
      : {}),
    ...(history ? { history } : {}),
  };
}

/**
 * `offloadAttachments` for an inbox payload (`{ goal, attachments?, history? }`), so the inbox row
 * keeps references instead of image bytes.
 */
export async function offloadPayloadAttachments(
  payload: unknown,
  tenantId: string,
  blobStore: BlobStore | undefined,
): Promise<unknown> {
  if (!blobStore || typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
  const p = payload as { goal?: unknown; attachments?: Attachment[]; history?: TurnMessage[] };
  if (typeof p.goal !== "string" || (!Array.isArray(p.attachments) && !Array.isArray(p.history))) return payload;
  const offloaded = await offloadConfigAttachments(
    { run_id: "", goal: p.goal, goal_attachments: p.attachments, history: p.history },
    tenantId,
    blobStore,
  );
  return {
    ...p,
    ...(p.attachments ? { attachments: offloaded.goal_attachments } : {}),
    ...(p.history ? { history: offloaded.history } : {}),
  };
}

async function readBlob(blobStore: BlobStore, blobRef: string, byteLen: number | undefined): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let offset = 0;
  const limit = byteLen && byteLen > 0 ? byteLen : 8 * 1024 * 1024;
  for (;;) {
    const page = await blobStore.readRange(blobRef, offset, limit);
    chunks.push(page.content);
    offset += page.content.byteLength;
    if (!page.has_more || page.content.byteLength === 0) break;
  }
  return Buffer.concat(chunks);
}

/**
 * Resolve every `blob_ref` attachment of a provider request into `data`, so a provider only ever
 * sees bytes. Returns the request itself when it has no such attachment.
 */
export async function hydrateRequestAttachments(
  request: PreparedRequest,
  blobStore: BlobStore | undefined,
): Promise<PreparedRequest> {
  const needs = (list?: Attachment[]) => Boolean(list?.some((a) => a.data === undefined && a.blob_ref));
  if (!needs(request.state_attachments) && !request.turns.some((m) => m.role !== "assistant" && needs(m.attachments))) {
    return request;
  }
  if (!blobStore) {
    throw new Error("the request has attachments stored by blob_ref, but the run has no blobStore to read them from");
  }
  const cache = new Map<string, Promise<Buffer>>();
  const hydrate = async (list?: Attachment[]) =>
    list
      ? Promise.all(
          list.map(async (a) => {
            if (a.data !== undefined || !a.blob_ref) return a;
            let bytes = cache.get(a.blob_ref);
            if (!bytes) {
              bytes = readBlob(blobStore, a.blob_ref, a.byte_len);
              cache.set(a.blob_ref, bytes);
            }
            return { ...a, data: (await bytes).toString("base64") };
          }),
        )
      : list;
  return {
    ...request,
    state_attachments: await hydrate(request.state_attachments),
    turns: await Promise.all(
      request.turns.map(async (m) =>
        m.role === "assistant" || !m.attachments?.length ? m : { ...m, attachments: await hydrate(m.attachments) },
      ),
    ),
  };
}
