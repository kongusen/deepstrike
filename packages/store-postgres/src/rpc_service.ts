import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AgentStore,
  BlobStore,
  ClaimOutboxCmd,
  ListToolEffectsCmd,
  MemorySlot,
  OutboxMessageRecord,
  RunCheckpoint,
  SaveRunCheckpointCmd,
  ToolEffectRecord,
} from "@deepstrike/sdk";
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
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "x-idempotency-key" && v) return v;
  }
  return undefined;
}

function mapBackendError(err: unknown): RpcResponse {
  const msg = err instanceof Error ? err.message : String(err);
  const statusHint = (err as { status?: number })?.status;
  const codeHint = (err as { code?: string })?.code;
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

export class DatabaseServiceHandler {
  private readonly idemCache = new Map<string, RpcResponse>();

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

  async handleRpc(req: RpcRequest): Promise<RpcResponse> {
    if (req.method !== "POST") {
      return { status: 400, headers: { "content-type": "application/json" }, body: { error: "POST required", code: "bad_request" } };
    }

    const token = extractBearer(req.headers);
    const idemKey = extractIdempotencyKey(req.headers);
    if (idemKey) {
      const cached = this.idemCache.get(`${req.path}:${token ?? ""}:${idemKey}`);
      if (cached) return cached;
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
            response = ok(await this.opts.blobStore.put(tenantId, buf));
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
            response = ok(await this.opts.blobStore.delete(blobRef));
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
          const reqTenant = tenantFromBody();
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

        switch (method) {
          case "pushInbox": response = ok(await s.pushInbox(body as unknown as Parameters<AgentStore["pushInbox"]>[0])); break;
          case "claimNextWakeup": response = ok(await s.claimNextWakeup(body as Parameters<AgentStore["claimNextWakeup"]>[0])); break;
          case "claimNextReadyWakeup": response = ok(await s.claimNextReadyWakeup(body as Parameters<AgentStore["claimNextReadyWakeup"]>[0])); break;
          case "renewLease": response = ok(await s.renewLease(body as Parameters<AgentStore["renewLease"]>[0])); break;
          case "ackWakeup": await s.ackWakeup(body as Parameters<AgentStore["ackWakeup"]>[0]); response = ok(null); break;
          case "nackWakeup": await s.nackWakeup(body as Parameters<AgentStore["nackWakeup"]>[0]); response = ok(null); break;
          case "upsertTimer": response = ok(await s.upsertTimer(body)); break;
          case "cancelTimer": response = ok(await s.cancelTimer(String(body.tenantId), String(body.agentId), String(body.name), Number(body.nowMs))); break;
          case "listTimers": response = ok(await s.listTimers(String(body.tenantId), String(body.agentId))); break;
          case "pollDueTimers": {
            const rows = await s.pollDueTimers(Number(body.nowMs), pollTenantId);
            response = ok(rows);
            break;
          }
          case "createRunGroup": response = ok(await s.createRunGroup(body)); break;
          case "getRunGroup": response = ok(await s.getRunGroup(String(body.tenantId), String(body.groupId))); break;
          case "acquireGroupSlot": response = ok(await s.acquireGroupSlot(body)); break;
          case "cancelRunGroup": response = ok(await s.cancelRunGroup(String(body.tenantId), String(body.groupId), String(body.reason), Number(body.nowMs))); break;
          case "createRun": await s.createRun(body); response = ok(null); break;
          case "commitSuspension": await s.commitSuspension(body as Parameters<AgentStore["commitSuspension"]>[0]); response = ok(null); break;
          case "loadSuspension": response = ok(await s.loadSuspension(String(body.tenantId), String(body.suspensionId))); break;
          case "pollExpiredSuspensions": {
            const rows = await s.pollExpiredSuspensions(Number(body.nowMs), pollTenantId);
            response = ok(rows);
            break;
          }
          case "completeRun": await s.completeRun(body as Parameters<AgentStore["completeRun"]>[0]); response = ok(null); break;
          case "saveRunCheckpoint": await s.saveRunCheckpoint(body as unknown as SaveRunCheckpointCmd); response = ok(null); break;
          case "loadRunCheckpoint": response = ok(await s.loadRunCheckpoint(String(body.tenantId), String(body.runId))); break;
          case "beginToolEffect": response = ok(await s.beginToolEffect(body as Parameters<AgentStore["beginToolEffect"]>[0])); break;
          case "finishToolEffect": await s.finishToolEffect(body as Parameters<AgentStore["finishToolEffect"]>[0]); response = ok(null); break;
          case "listToolEffects":
            if (!s.listToolEffects) throw new Error("the backing store does not implement listToolEffects");
            response = ok(await s.listToolEffects(body as unknown as ListToolEffectsCmd));
            break;
          case "enqueueOutbox": response = ok(await s.enqueueOutbox(body as Parameters<AgentStore["enqueueOutbox"]>[0])); break;
          case "claimDueOutbox": response = ok(await s.claimDueOutbox(body as unknown as ClaimOutboxCmd)); break;
          case "markOutboxDelivered": await s.markOutboxDelivered(body as Parameters<AgentStore["markOutboxDelivered"]>[0]); response = ok(null); break;
          case "markOutboxFailed": await s.markOutboxFailed(body as Parameters<AgentStore["markOutboxFailed"]>[0]); response = ok(null); break;
          case "listOutbox": response = ok(await s.listOutbox(String(body.tenantId), String(body.agentId))); break;
          case "upsertMemory": response = ok(await s.upsertMemory(body)); break;
          case "getMemory": response = ok(await s.getMemory(String(body.tenantId), String(body.agentId), String(body.recordId))); break;
          case "listMemoryIndex": response = ok(await s.listMemoryIndex(String(body.tenantId), String(body.agentId))); break;
          case "searchMemory": response = ok(await s.searchMemory(String(body.tenantId), String(body.agentId), String(body.query), Number(body.topK))); break;
          case "listMemoryDocuments": response = ok(await s.listMemoryDocuments(String(body.tenantId), String(body.agentId), body.slot as MemorySlot | undefined)); break;
          case "upsertSkill": response = ok(await s.upsertSkill(body)); break;
          case "listSkillCatalog": response = ok(await s.listSkillCatalog(String(body.tenantId), String(body.agentId))); break;
          case "getSkillBody": response = ok(await s.getSkillBody(String(body.tenantId), String(body.agentId), String(body.skillName))); break;
          case "appendAudit": response = ok(await s.appendAudit(body)); break;
          case "listAudit": response = ok(await s.listAudit(String(body.tenantId), String(body.agentId), Number(body.sinceSeq), Number(body.limit))); break;
          case "syncMemoryDir": response = ok(await s.syncMemoryDir(String(body.tenantId), String(body.agentId), String(body.dirPath), Number(body.nowMs))); break;
          case "loadSkillsDir": response = ok(await s.loadSkillsDir(String(body.tenantId), String(body.scopeId), String(body.dirPath), Number(body.nowMs))); break;
          default:
            response = { status: 400, headers: { "content-type": "application/json" }, body: { error: `Unknown store method '${method}'`, code: "bad_request" } };
        }
      } else {
        response = { status: 400, headers: { "content-type": "application/json" }, body: { error: `Unknown route '${req.path}'`, code: "bad_request" } };
      }
    } catch (err) {
      response = mapBackendError(err);
    }

    if (idemKey && response.status === 200) {
      this.idemCache.set(`${req.path}:${token ?? ""}:${idemKey}`, response);
      if (this.idemCache.size > 2000) {
        const firstKey = this.idemCache.keys().next().value;
        if (firstKey) this.idemCache.delete(firstKey);
      }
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

  for (let attempt = 0; ; attempt++) {
    const res = await transport({ method: "POST", path, headers, body });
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
}

export class RemoteRpcAgentStore implements AgentStore {
  private readonly transport: RpcTransport;
  private readonly bearerToken?: string;
  private readonly maxRetries: number;

  constructor(opts: RemoteRpcClientOptions) {
    if (!opts.transport && !opts.baseUrl) {
      throw new Error("RemoteRpcAgentStore requires either transport or baseUrl");
    }
    this.transport = opts.transport ?? createFetchTransport(opts.baseUrl!);
    this.bearerToken = opts.bearerToken;
    this.maxRetries = opts.maxRetries ?? 2;
  }

  private rpc<T>(method: string, body: Record<string, unknown>, idemKey?: string): Promise<T> {
    return callRpc<T>(this.transport, `/v1/store/${method}`, body, {
      bearerToken: this.bearerToken,
      maxRetries: this.maxRetries,
      idempotencyKey: idemKey,
    });
  }

  pushInbox(cmd: Parameters<AgentStore["pushInbox"]>[0]) { return this.rpc<{ event_id: string; deduplicated: boolean }>("pushInbox", cmd as unknown as Record<string, unknown>); }
  claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]) { return this.rpc<ReturnType<AgentStore["claimNextWakeup"]> extends Promise<infer R> ? R : never>("claimNextWakeup", cmd as unknown as Record<string, unknown>); }
  claimNextReadyWakeup(cmd: Parameters<AgentStore["claimNextReadyWakeup"]>[0]) { return this.rpc<ReturnType<AgentStore["claimNextReadyWakeup"]> extends Promise<infer R> ? R : never>("claimNextReadyWakeup", cmd as unknown as Record<string, unknown>); }
  renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]) { return this.rpc<ReturnType<AgentStore["renewLease"]> extends Promise<infer R> ? R : never>("renewLease", cmd as unknown as Record<string, unknown>); }
  ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]) { return this.rpc<void>("ackWakeup", cmd as unknown as Record<string, unknown>); }
  nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]) { return this.rpc<void>("nackWakeup", cmd as unknown as Record<string, unknown>); }
  upsertTimer(cmd: Record<string, unknown>) { return this.rpc<Record<string, unknown>>("upsertTimer", cmd); }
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
  acquireGroupSlot(cmd: Record<string, unknown>) { return this.rpc<{ MemoHit?: { output_json: unknown }; Admitted?: { tainted: boolean } }>("acquireGroupSlot", cmd); }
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
  beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]) { return this.rpc<ReturnType<AgentStore["beginToolEffect"]> extends Promise<infer R> ? R : never>("beginToolEffect", cmd as unknown as Record<string, unknown>); }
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
