import http from "node:http";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { EgressPolicyEngine } from "./engine.js";
import type { EgressProxyOptions, EgressRequest, EgressResponse, UpstreamTransport } from "./types.js";

const defaultNodeTransport: UpstreamTransport = async (req) => {
  const target = new URL(req.url);
  const client = target.protocol === "https:" ? https : http;
  const headers: Record<string, string> = { ...req.headers };
  delete headers["content-length"];
  if (req.body) {
    headers["content-length"] = String(req.body.byteLength);
  }
  return new Promise<EgressResponse>((resolve, reject) => {
    const outReq = client.request(
      target,
      { method: req.method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const respHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) respHeaders[k] = v;
          }
          resolve({
            status: res.statusCode ?? 502,
            headers: respHeaders,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    outReq.on("error", reject);
    if (req.body && req.body.byteLength > 0) {
      outReq.write(req.body);
    }
    outReq.end();
  });
};

export class EgressProxyServer {
  public readonly engine: EgressPolicyEngine;
  private server: http.Server | null = null;

  constructor(opts: EgressProxyOptions) {
    this.engine = new EgressPolicyEngine({
      ...opts,
      upstreamTransport: opts.upstreamTransport ?? defaultNodeTransport,
    });
  }

  async handleRequest(req: EgressRequest): Promise<EgressResponse> {
    return this.engine.handleRequest(req);
  }

  private async onHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const out = await this.engine.handleRequest({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    });
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ port: number; url: string }> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === "object") {
        return { port: addr.port, url: `http://${host}:${addr.port}` };
      }
    }
    this.server = http.createServer((req, res) => {
      this.onHttpRequest(req, res).catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });
    this.server.on("connect", (req: IncomingMessage, socket: Socket) => {
      const res = this.engine.evaluateConnect(req.url ?? "");
      socket.write(`HTTP/1.1 ${res.status} Forbidden\r\nContent-Type: application/json\r\n\r\n${res.body}`);
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address();
    const boundPort = addr && typeof addr === "object" ? addr.port : port;
    return { port: boundPort, url: `http://${host}:${boundPort}` };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}
