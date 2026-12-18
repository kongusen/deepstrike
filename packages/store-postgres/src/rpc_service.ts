import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AgentStore,
  ArchiveListOptions,
  BlobStore,
  OutboxMessageRecord,
} from "@deepstrike/sdk";
import type {
  DecisionEvent,
  DecisionTrace,
  ChildRunAuthority,
  ChildRunAuthorityCmd,
  GroupSlotOutcome,
  ListChildRunsCmd,
  StoredChild,
  ClaimOutboxCmd,
  ListToolEffectsCmd,
  MemorySlot,
  RunCheckpoint,
  SaveRunCheckpointCmd,
  ToolEffectRecord,
  SubagentPlans,
} from "@deepstrike/sdk/advanced";
import { archivePage, hostPlanSubagent } from "@deepstrike/sdk/advanced";
import { invokeStore, type AtomicRpcStore, type RpcReceipt } from "./rpc_dispatch.js";
import { S3BlobStore } from "./s3_blob_store.js";

export interface RpcRequest {
  method: "POST";
  path: string;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

export interface RpcResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export type RpcTransport = (req: RpcRequest) => Promise<RpcResponse>;

export class RpcClientError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "RpcClientError";
  }
}

export interface DatabaseServiceOptions {
  store: AgentStore;
  blobStore?: BlobStore;
  authorizeTenant?: (bearerToken: string | undefined, tenantId: string) => boolean;
  /** Authorizes global cross-tenant scheduler polling (`pollDueTimers` / `pollExpiredSuspensions` without `tenantId`). */
  authorizeScheduler?: (bearerToken: string | undefined) => boolean;
  /** Maximum HTTP RPC JSON body size in bytes (defaults to 16 MiB). */
  maxBodyBytes?: number;
}

function extractBearer(headers: Record<string, string | undefined>): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && v) {
      return v.replace(/^Bearer\s+/i, "").trim();
    }
  }
  return undefined;
}

function extractIdempotencyKey(headers: Record<string, string | undefined>): string | undefined {
  let key: string | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (!/^(x-)?idempotency-key$/i.test(k) || v === undefined) continue;
    if (!v.trim() || (key !== undefined && v !== key)) {
      throw new RpcClientError("Empty or conflicting idempotency keys", 400, "bad_request");
    }
    key = v;
  }
  return key;
}

function mapBackendError(err: unknown): RpcResponse {
  const msg = err instanceof Error ? err.message : String(err);
  const statusHint = (err as { status?: number })?.status;
  const codeHint = (err as { code?: string })?.code;
  if (msg.includes("business_key_conflict")) {
    return { status: 409, headers: { "content-type": "application/json" }, body: { error: msg, code: "business_key_conflict" } };
  }
  if (statusHint === 409 || /fenc|stale.*lease|generation/i.test(msg)) {
    return { status: 409, headers: { "content-type": "application/json" }, body: { error: msg, code: "stale_lease" } };
  }
  if (codeHint === "revision_conflict" || /revision conflict|terminal state/i.test(msg)) {
    return { status: 409, headers: { "content-type": "application/json" }, body: { error: msg, code: "revision_conflict" } };
  }
  if (statusHint === 404 || /not found|NoSuchKey/i.test(msg)) {
    return { status: 404, headers: { "content-type": "application/json" }, body: { error: msg, code: "not_found" } };
  }
  if (
    statusHint === 400 ||
    codeHint === "invalid_input" ||
    codeHint === "read_only_slot" ||
    /invalid input|read-only|mismatch|must be/i.test(msg)
  ) {
    return { status: 400, headers: { "content-type": "application/json" }, body: { error: msg, code: "bad_request" } };
  }
  return { status: 500, headers: { "content-type": "application/json" }, body: { error: msg, code: "internal_error" } };
}

function replayError(code: Exclude<RpcReceipt, { result: unknown }>["error"]): RpcResponse {
  const error = {
    idempotency_conflict: "Idempotency key reused for a different request",
    claim_replayed: "Outbox claim already issued",
    stale_lease: "Wakeup claim is no longer current",
  }[code];
  return { status: 409, headers: { "content-type": "application/json" }, body: { code, error } };
}

export class DatabaseServiceHandler {
  private readonly idemCache = new Map<string, { digest: string; result: Promise<RpcResponse> }>();

  constructor(private readonly opts: DatabaseServiceOptions) {}

  private checkTenant(token: string | undefined, tenantId: string): RpcResponse | null {
    if (!this.opts.authorizeTenant) return null;
    if (!this.opts.authorizeTenant(token, tenantId)) {
      return {
        status: 403,
        headers: { "content-type": "application/json" },
        body: { error: `Forbidden for tenant '${tenantId}'`, code: "forbidden_tenant" },
      };
    }
    return null;
  }

  // Authenticate before entering the cache. A key identifies one request,
  // including concurrent retries, never a later mutation with a different body.
  private async once(
    req: RpcRequest, token: string | undefined, perform: () => Promise<RpcResponse>,
    storeBinding?: SubagentPlans["rpc"],
  ): Promise<RpcResponse> {
    const key = extractIdempotencyKey(req.headers);
    if (!key) return perform();
    const cacheKey = storeBinding?.key_hash ?? createHash("sha256").update(JSON.stringify([req.path, token, key])).digest("hex");
    const digest = storeBinding?.request_hash ?? createHash("sha256").update(JSON.stringify(req.body, (_, value) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
        : value,
    )).digest("hex");
    const previous = this.idemCache.get(cacheKey);
    if (previous) {
      if (previous.digest !== digest) {
        return replayError("idempotency_conflict");
      }
      const response = await previous.result;
      if (storeBinding && storeBinding.policy !== "receipt" && response.status === 200) {
        // No way to recheck lease generation and inbox membership on this backend.
        const { action } = hostPlanSubagent({ op: "rpc_receipt", plan: storeBinding,
          result: (response.body as { result: unknown }).result, replay: { wall_ms: 0, created_at_ms: 0 },
        });
        if (action !== "replay") return replayError(action === "claim_replayed" ? action : "stale_lease");
      }
      return structuredClone(response);
    }
    const result = perform().catch(mapBackendError);
    this.idemCache.set(cacheKey, { digest, result });
    const response = await result;
    if (response.status !== 200) this.idemCache.delete(cacheKey);
    if (this.idemCache.size > 2000) {
      const firstKey = this.idemCache.keys().next().value;
      if (firstKey) this.idemCache.delete(firstKey);
    }
    return structuredClone(response);
  }

  async handleRpc(req: RpcRequest): Promise<RpcResponse> {
    if (req.method !== "POST") {
      return { status: 400, headers: { "content-type": "application/json" }, body: { error: "POST required", code: "bad_request" } };
    }

    const token = extractBearer(req.headers);
    if (req.path.startsWith("/v1/store/")) {
      // The store API mixes positional (tenantId) and command (tenant_id)
      // parameters. Authorize just one scope, including any embedded proof.
      const scopes = [
        req.body?.tenant_id, req.body?.tenantId,
        (req.body?.lease as { tenant_id?: unknown } | undefined)?.tenant_id,
        (req.body?.parent_lease as { tenant_id?: unknown } | undefined)?.tenant_id,
        (req.body?.claim as { tenant_id?: unknown } | undefined)?.tenant_id,
      ].filter((id) => id !== undefined);
      if (scopes.some((id) => typeof id !== "string" || !id.trim() || id !== scopes[0])) {
        return {
          status: 403,
          headers: { "content-type": "application/json" },
          body: { error: "Forbidden: tenant_id mismatch", code: "forbidden_tenant" },
        };
      }
    }
    const body = req.body ?? {};
    const ok = (result: unknown): RpcResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: { result },
    });

    let response: RpcResponse;
    try {
      if (req.path.startsWith("/v1/blobs/")) {
        if (!this.opts.blobStore) {
          response = { status: 400, headers: { "content-type": "application/json" }, body: { error: "BlobStore not enabled", code: "bad_request" } };
        } else {
          const op = req.path.slice("/v1/blobs/".length);
          if (op === "put") {
            const tenantId = String(body.tenant_id ?? "default");
            const denied = this.checkTenant(token, tenantId);
            if (denied) return denied;
            const buf = Buffer.from(String(body.data_base64 ?? ""), "base64");
            return await this.once(req, token, async () => ok(await this.opts.blobStore!.put(tenantId, buf)));
          } else if (op === "readRange") {
            const blobRef = String(body.blob_ref ?? "");
            const { tenantId } = S3BlobStore.parseBlobRef(blobRef);
            const denied = this.checkTenant(token, tenantId);
            if (denied) return denied;
            const r = await this.opts.blobStore.readRange(blobRef, Number(body.offset ?? 0), Number(body.limit ?? 8192));
            response = ok({
              content_base64: r.content.toString("base64"),
              total_bytes: r.total_bytes,
              has_more: r.has_more,
            });
          } else if (op === "delete") {
            const blobRef = String(body.blob_ref ?? "");
            const { tenantId } = S3BlobStore.parseBlobRef(blobRef);
            const denied = this.checkTenant(token, tenantId);
            if (denied) return denied;
            return await this.once(req, token, async () => ok(await this.opts.blobStore!.delete(blobRef)));
          } else {
            response = { status: 400, headers: { "content-type": "application/json" }, body: { error: `Unknown blob op '${op}'`, code: "bad_request" } };
          }
        }
      } else if (req.path.startsWith("/v1/store/")) {
        const method = req.path.slice("/v1/store/".length);
        const s = this.opts.store;
        const tenantFromBody = (): string => {
          if (typeof body.tenant_id === "string") return body.tenant_id;
          if (typeof body.tenantId === "string") return body.tenantId;
          if (body.lease && typeof (body.lease as { tenant_id?: string }).tenant_id === "string") {
            return (body.lease as { tenant_id: string }).tenant_id;
          }
          return "default";
        };

        const tenantIdFromPoll = (): string | undefined => {
          if (typeof body.tenant_id === "string" && body.tenant_id.length > 0) return body.tenant_id;
          if (typeof body.tenantId === "string" && body.tenantId.length > 0) return body.tenantId;
          return undefined;
        };

        const reqTenant = tenantFromBody();
        const isPollMethod = method === "pollDueTimers" || method === "pollExpiredSuspensions";
        const pollTenantId = isPollMethod ? tenantIdFromPoll() : undefined;
        if (isPollMethod) {
          if (pollTenantId !== undefined) {
            const denied = this.checkTenant(token, pollTenantId);
            if (denied) return denied;
          } else if (this.opts.authorizeScheduler) {
            if (!this.opts.authorizeScheduler(token)) {
              return {
                status: 403,
                headers: { "content-type": "application/json" },
                body: {
                  error: "Forbidden: scheduler authorization required for global poll",
                  code: "forbidden_scheduler",
                },
              };
            }
          } else if (this.opts.authorizeTenant) {
            return {
              status: 403,
              headers: { "content-type": "application/json" },
              body: {
                error: "Forbidden: global poll requires authorizeScheduler or a tenantId",
                code: "forbidden_scheduler",
              },
            };
          }
        } else {
          const denied = this.checkTenant(token, reqTenant);
          if (denied) return denied;
          if ((method === "commitSuspension" || method === "completeRun") && Array.isArray(body.follow_up_inbox_events)) {
            for (const ev of body.follow_up_inbox_events as Array<Record<string, unknown>>) {
              const evTenant = typeof ev?.tenant_id === "string" ? ev.tenant_id : "";
              if (evTenant !== reqTenant) {
                return {
                  status: 403,
                  headers: { "content-type": "application/json" },
                  body: { error: `Forbidden for tenant '${evTenant}'`, code: "forbidden_tenant" },
                };
              }
            }
          }
        }

        const tenant_id = isPollMethod ? pollTenantId ?? null : reqTenant;
        const key = extractIdempotencyKey(req.headers);
        const perform = async () => ok(await invokeStore(s, method, tenant_id, body));
        if (!key || hostPlanSubagent({ op: "rpc", method }).policy === "live") return await perform();
        const binding = { tenant_id, key, body };
        if ("rpcOnce" in s && typeof s.rpcOnce === "function") {
          const receipt = await (s as AtomicRpcStore).rpcOnce({ method, binding });
          return "result" in receipt ? ok(receipt.result) : replayError(receipt.error);
        }
        // Third-party stores without an atomic RPC hook only deduplicate in this process.
        return await this.once(req, token, perform, hostPlanSubagent({ op: "rpc", method, binding }));
      } else {
        response = { status: 400, headers: { "content-type": "application/json" }, body: { error: `Unknown route '${req.path}'`, code: "bad_request" } };
      }
    } catch (err) {
      response = mapBackendError(err);
    }

    return response;
  }
}

export class DatabaseServiceServer {
  public readonly handler: DatabaseServiceHandler;
  private readonly maxBodyBytes: number;
  private server: http.Server | null = null;

  constructor(opts: DatabaseServiceOptions) {
    this.handler = new DatabaseServiceHandler(opts);
    this.maxBodyBytes = opts.maxBodyBytes ?? 16 * 1024 * 1024;
  }

  private async handleNodeHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const maxBytes = this.maxBodyBytes;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const c of req) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Payload exceeds limit of ${maxBytes} bytes`, code: "payload_too_large" }));
        return;
      }
      chunks.push(buf);
    }
    let parsed: Record<string, unknown> = {};
    try {
      const text = Buffer.concat(chunks).toString("utf8");
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body", code: "bad_request" }));
      return;
    }
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    const rpcRes = await this.handler.handleRpc({
      method: (req.method?.toUpperCase() ?? "GET") as "POST",
      path: (req.url ?? "/").split("?")[0],
      headers,
      body: parsed,
    });
    res.writeHead(rpcRes.status, rpcRes.headers);
    res.end(JSON.stringify(rpcRes.body));
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ port: number; url: string }> {
    this.server = http.createServer((req, res) => {
      this.handleNodeHttp(req, res).catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err), code: "internal_error" }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address();
    const p = addr && typeof addr === "object" ? addr.port : port;
    return { port: p, url: `http://${host}:${p}` };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

function createFetchTransport(baseUrl: string): RpcTransport {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return async (req) => {
    const hdrs: Record<string, string> = { "content-type": "application/json" };
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) hdrs[k] = v;
    }
    const res = await fetch(`${cleanBase}${req.path}`, {
      method: req.method,
      headers: hdrs,
      body: JSON.stringify(req.body),
    });
    const body = await res.json();
    return { status: res.status, headers: { "content-type": "application/json" }, body };
  };
}

async function callRpc<T>(
  transport: RpcTransport,
  path: string,
  body: Record<string, unknown>,
  opts: { bearerToken?: string; maxRetries?: number; idempotencyKey?: string },
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 2;
  const headers: Record<string, string | undefined> = {};
  if (opts.bearerToken) headers.authorization = `Bearer ${opts.bearerToken}`;
  if (opts.idempotencyKey) headers["x-idempotency-key"] = opts.idempotencyKey;

  // A caller can reuse or mutate a command object while a request is in flight.
  // Every retry must send the same wire body with the original key.
  const wire = opts.idempotencyKey ? JSON.stringify(body) : undefined;
  for (let attempt = 0; ; attempt++) {
    let res: RpcResponse;
    try {
      res = await transport({ method: "POST", path, headers: { ...headers }, body: wire ? JSON.parse(wire) : body });
    } catch (error) {
      if (!wire || attempt >= maxRetries || error instanceof RpcClientError) throw error;
      await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
      continue;
    }
    if (res.status >= 200 && res.status < 300) {
      return (res.body as { result: T }).result;
    }
    const transient = res.status === 502 || res.status === 503 || res.status === 504;
    if (transient && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
      continue;
    }
    const errObj = (res.body ?? {}) as { error?: string; code?: string };
    throw new RpcClientError(
      errObj.error ?? `RPC error HTTP ${res.status}`,
      res.status,
      errObj.code ?? `http_${res.status}`,
    );
  }
}

export interface RemoteRpcClientOptions {
  baseUrl?: string;
  transport?: RpcTransport;
  bearerToken?: string;
  maxRetries?: number;
  /** Stable operation key for a retried store mutation across client restarts. */
  idempotencyKey?: (method: string, body: Readonly<Record<string, unknown>>) => string | undefined;
}

export class RemoteRpcAgentStore implements AgentStore {
  private readonly transport: RpcTransport;
  private readonly bearerToken?: string;
  private readonly maxRetries: number;
  private readonly operationKey: RemoteRpcClientOptions["idempotencyKey"];

  constructor(opts: RemoteRpcClientOptions) {
    if (!opts.transport && !opts.baseUrl) {
      throw new Error("RemoteRpcAgentStore requires either transport or baseUrl");
    }
    this.transport = opts.transport ?? createFetchTransport(opts.baseUrl!);
    this.bearerToken = opts.bearerToken;
    this.maxRetries = opts.maxRetries ?? 2;
    this.operationKey = opts.idempotencyKey;
  }

  private async rpc<T>(method: string, body: Record<string, unknown>): Promise<T> {
    let key: string | undefined;
    if ((this.operationKey || this.maxRetries > 0) && hostPlanSubagent({ op: "rpc", method }).policy !== "live") {
      key = this.operationKey?.(method, body);
      if (key !== undefined && (!key.trim() || key.startsWith("ds-retry-v1:"))) {
        throw new RpcClientError("Invalid or reserved idempotency key", 400, "bad_request");
      }
      if (this.maxRetries > 0) key ??= "ds-retry-v1:" + randomUUID();
    }
    return callRpc<T>(this.transport, `/v1/store/${method}`, body, {
      bearerToken: this.bearerToken,
      maxRetries: this.maxRetries,
      idempotencyKey: key,
    });
  }

  pushInbox(cmd: Parameters<AgentStore["pushInbox"]>[0]) { return this.rpc<{ event_id: string; deduplicated: boolean }>("pushInbox", cmd as unknown as Record<string, unknown>); }
  claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]) { return this.rpc<ReturnType<AgentStore["claimNextWakeup"]> extends Promise<infer R> ? R : never>("claimNextWakeup", cmd as unknown as Record<string, unknown>); }
  claimNextReadyWakeup(cmd: Parameters<AgentStore["claimNextReadyWakeup"]>[0]) { return this.rpc<ReturnType<AgentStore["claimNextReadyWakeup"]> extends Promise<infer R> ? R : never>("claimNextReadyWakeup", cmd as unknown as Record<string, unknown>); }
  renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]) { return this.rpc<ReturnType<AgentStore["renewLease"]> extends Promise<infer R> ? R : never>("renewLease", cmd as unknown as Record<string, unknown>); }
  ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]) { return this.rpc<void>("ackWakeup", cmd as unknown as Record<string, unknown>); }
  nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]) { return this.rpc<void>("nackWakeup", cmd as unknown as Record<string, unknown>); }
  upsertTimer(cmd: Record<string, unknown>) { return this.rpc<Record<string, unknown>>("upsertTimer", cmd); }
  cancelFollowup(tenantId: string, agentId: string, name: string, nowMs: number) { return this.rpc<boolean>("cancelFollowup", { tenantId, agentId, name, nowMs }); }
  cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number) { return this.rpc<boolean>("cancelTimer", { tenantId, agentId, name, nowMs }); }
  listTimers(tenantId: string, agentId: string) { return this.rpc<Array<Record<string, unknown>>>("listTimers", { tenantId, agentId }); }
  pollDueTimers(nowMs: number, tenantId?: string) {
    return this.rpc<Array<Record<string, unknown>>>("pollDueTimers", {
      nowMs,
      ...(tenantId !== undefined ? { tenantId } : {}),
    });
  }
  createRunGroup(cmd: Record<string, unknown>) { return this.rpc<Record<string, unknown>>("createRunGroup", cmd); }
  getRunGroup(tenantId: string, groupId: string) { return this.rpc<Record<string, unknown> | null>("getRunGroup", { tenantId, groupId }); }
  acquireGroupSlot(cmd: Record<string, unknown>) { return this.rpc<GroupSlotOutcome>("acquireGroupSlot", cmd); }
  listChildRuns(cmd: ListChildRunsCmd) { return this.rpc<StoredChild[]>("listChildRuns", { ...cmd }); }
  childRunAuthority(cmd: ChildRunAuthorityCmd) { return this.rpc<ChildRunAuthority>("childRunAuthority", cmd as unknown as Record<string, unknown>); }
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number) { return this.rpc<number>("cancelRunGroup", { tenantId, groupId, reason, nowMs }); }
  createRun(cmd: Record<string, unknown>) { return this.rpc<void>("createRun", cmd); }
  commitSuspension(cmd: Parameters<AgentStore["commitSuspension"]>[0]) { return this.rpc<void>("commitSuspension", cmd as unknown as Record<string, unknown>); }
  loadSuspension(tenantId: string, suspensionId: string) { return this.rpc<ReturnType<AgentStore["loadSuspension"]> extends Promise<infer R> ? R : never>("loadSuspension", { tenantId, suspensionId }); }
  pollExpiredSuspensions(nowMs: number, tenantId?: string) {
    return this.rpc<Array<Record<string, unknown>>>("pollExpiredSuspensions", {
      nowMs,
      ...(tenantId !== undefined ? { tenantId } : {}),
    });
  }
  completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]) { return this.rpc<void>("completeRun", cmd as unknown as Record<string, unknown>); }
  saveRunCheckpoint(cmd: SaveRunCheckpointCmd) { return this.rpc<void>("saveRunCheckpoint", cmd as unknown as Record<string, unknown>); }
  loadRunCheckpoint(tenantId: string, runId: string) { return this.rpc<RunCheckpoint | null>("loadRunCheckpoint", { tenantId, runId }); }
  appendDecision(event: DecisionEvent) { return this.rpc<void>("appendDecision", structuredClone({ ...event })); }
  listArchives(tenantId: string, agentId: string, opts?: ArchiveListOptions) {
    return this.rpc<string[]>("listArchives", { tenantId, agentId, ...archivePage(opts) });
  }
  loadDecisionTrace(tenantId: string, agentId: string, runId: string) {
    return this.rpc<DecisionTrace | null>("loadDecisionTrace", { tenantId, agentId, runId });
  }
  beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]) { return this.rpc<ReturnType<AgentStore["beginToolEffect"]> extends Promise<infer R> ? R : never>("beginToolEffect", cmd as unknown as Record<string, unknown>); }
  beginBusinessEffect(cmd: Parameters<NonNullable<AgentStore["beginBusinessEffect"]>>[0]) {
    return this.rpc<Awaited<ReturnType<AgentStore["beginToolEffect"]>>>("beginBusinessEffect", cmd);
  }
  finishToolEffect(cmd: Parameters<AgentStore["finishToolEffect"]>[0]) { return this.rpc<void>("finishToolEffect", cmd as unknown as Record<string, unknown>); }
  listToolEffects(cmd: ListToolEffectsCmd) { return this.rpc<ToolEffectRecord[]>("listToolEffects", cmd as unknown as Record<string, unknown>); }
  enqueueOutbox(cmd: Parameters<AgentStore["enqueueOutbox"]>[0]) { return this.rpc<ReturnType<AgentStore["enqueueOutbox"]> extends Promise<infer R> ? R : never>("enqueueOutbox", cmd as unknown as Record<string, unknown>); }
  claimDueOutbox(cmd: ClaimOutboxCmd) { return this.rpc<OutboxMessageRecord[]>("claimDueOutbox", cmd as unknown as Record<string, unknown>); }
  markOutboxDelivered(cmd: Parameters<AgentStore["markOutboxDelivered"]>[0]) { return this.rpc<void>("markOutboxDelivered", cmd as unknown as Record<string, unknown>); }
  markOutboxFailed(cmd: Parameters<AgentStore["markOutboxFailed"]>[0]) { return this.rpc<void>("markOutboxFailed", cmd as unknown as Record<string, unknown>); }
  listOutbox(tenantId: string, agentId: string) { return this.rpc<OutboxMessageRecord[]>("listOutbox", { tenantId, agentId }); }
  upsertMemory(cmd: Record<string, unknown>) { return this.rpc<Record<string, unknown>>("upsertMemory", cmd); }
  getMemory(tenantId: string, agentId: string, recordId: string) { return this.rpc<Record<string, unknown> | null>("getMemory", { tenantId, agentId, recordId }); }
  listMemoryIndex(tenantId: string, agentId: string) { return this.rpc<ReturnType<AgentStore["listMemoryIndex"]> extends Promise<infer R> ? R : never>("listMemoryIndex", { tenantId, agentId }); }
  searchMemory(tenantId: string, agentId: string, query: string, topK: number) { return this.rpc<Array<Record<string, unknown>>>("searchMemory", { tenantId, agentId, query, topK }); }
  listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot) { return this.rpc<Array<Record<string, unknown>>>("listMemoryDocuments", { tenantId, agentId, slot }); }
  upsertSkill(cmd: Record<string, unknown>) { return this.rpc<Record<string, unknown>>("upsertSkill", cmd); }
  listSkillCatalog(tenantId: string, agentId: string) { return this.rpc<ReturnType<AgentStore["listSkillCatalog"]> extends Promise<infer R> ? R : never>("listSkillCatalog", { tenantId, agentId }); }
  getSkillBody(tenantId: string, agentId: string, skillName: string) { return this.rpc<{ body_markdown: string } | null>("getSkillBody", { tenantId, agentId, skillName }); }
  appendAudit(event: Record<string, unknown>) { return this.rpc<number>("appendAudit", event); }
  listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number) { return this.rpc<Array<Record<string, unknown>>>("listAudit", { tenantId, agentId, sinceSeq, limit }); }
  syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number) { return this.rpc<number>("syncMemoryDir", { tenantId, agentId, dirPath, nowMs }); }
  loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number) { return this.rpc<number>("loadSkillsDir", { tenantId, scopeId, dirPath, nowMs }); }
}

export class RemoteRpcBlobStore implements BlobStore {
  private readonly transport: RpcTransport;
  private readonly bearerToken?: string;
  private readonly maxRetries: number;

  constructor(opts: RemoteRpcClientOptions) {
    if (!opts.transport && !opts.baseUrl) {
      throw new Error("RemoteRpcBlobStore requires either transport or baseUrl");
    }
    this.transport = opts.transport ?? createFetchTransport(opts.baseUrl!);
    this.bearerToken = opts.bearerToken;
    this.maxRetries = opts.maxRetries ?? 2;
  }

  async put(tenantId: string, bytes: Buffer) {
    return callRpc<{ blob_ref: string; sha256: string; byte_len: number }>(
      this.transport,
      "/v1/blobs/put",
      { tenant_id: tenantId, data_base64: bytes.toString("base64") },
      { bearerToken: this.bearerToken, maxRetries: this.maxRetries },
    );
  }

  async readRange(blobRef: string, offset: number, limit: number) {
    const r = await callRpc<{ content_base64: string; total_bytes: number; has_more: boolean }>(
      this.transport,
      "/v1/blobs/readRange",
      { blob_ref: blobRef, offset, limit },
      { bearerToken: this.bearerToken, maxRetries: this.maxRetries },
    );
    return {
      content: Buffer.from(r.content_base64, "base64"),
      total_bytes: r.total_bytes,
      has_more: r.has_more,
    };
  }

  async delete(blobRef: string) {
    return callRpc<boolean>(
      this.transport,
      "/v1/blobs/delete",
      { blob_ref: blobRef },
      { bearerToken: this.bearerToken, maxRetries: this.maxRetries },
    );
  }
}
