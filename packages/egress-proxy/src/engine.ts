import { posix } from "node:path";
import type {
  CredentialVault,
  EgressAuditEvent,
  EgressCredentialBinding,
  EgressProxyOptions,
  EgressRequest,
  EgressResponse,
  UpstreamTransport,
} from "./types.js";

const GENERIC_PLACEHOLDER_RE = /ds_ph_[a-zA-Z0-9_-]+/g;
const REDACTED_MARKER = "[REDACTED_BY_EGRESS_PROXY]";

function safeDecode(text: string): string {
  let current = text;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    out[key] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function hostMatches(targetHostname: string, targetHostHeader: string, allowedHosts: string[]): boolean {
  const hostname = targetHostname.toLowerCase();
  const hostWithPort = targetHostHeader.toLowerCase();
  for (const patternRaw of allowedHosts) {
    const pattern = patternRaw.toLowerCase();
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".domain.com"
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return true;
      }
    } else if (hostname === pattern || hostWithPort === pattern) {
      return true;
    }
  }
  return false;
}

function pathAllowed(rawPathname: string, allowedPathPrefixes: string[]): boolean {
  if (rawPathname.includes("..") || safeDecode(rawPathname).includes("..")) {
    return false;
  }
  const normalized = posix.normalize(rawPathname || "/");
  for (const rawPrefix of allowedPathPrefixes) {
    const prefix = posix.normalize(rawPrefix || "/");
    if (prefix === "/") {
      if (normalized.startsWith("/")) return true;
    } else {
      const prefixNoSlash = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
      if (normalized === prefixNoSlash || normalized.startsWith(`${prefixNoSlash}/`)) {
        return true;
      }
    }
  }
  return false;
}

function placeholderVariants(ph: string): string[] {
  const b64 = Buffer.from(ph, "utf8").toString("base64");
  const b64url = Buffer.from(ph, "utf8").toString("base64url");
  return b64 === b64url ? [b64] : [b64, b64url];
}

function collectGenericPlaceholders(views: string[]): string[] {
  const found = new Set<string>();
  for (const v of views) {
    for (const m of v.matchAll(GENERIC_PLACEHOLDER_RE)) {
      found.add(m[0]);
    }
  }
  return [...found];
}

function scrubSecretText(input: string, secrets: string[]): string {
  let text = input;
  for (const secret of secrets) {
    if (!secret) continue;
    const forms = new Set<string>([
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret, "utf8").toString("base64"),
      Buffer.from(secret, "utf8").toString("base64url"),
    ]);
    for (const form of forms) {
      if (form && text.includes(form)) {
        text = text.replace(new RegExp(escapeRegExp(form), "g"), REDACTED_MARKER);
      }
    }
  }
  return text;
}

export class EgressPolicyEngine {
  private readonly vault: CredentialVault;
  private readonly bindings: EgressCredentialBinding[];
  private readonly bindingMap = new Map<string, EgressCredentialBinding>();
  private readonly auditLog: EgressAuditEvent[] = [];
  private readonly onAudit?: (event: EgressAuditEvent) => void;
  private readonly blockOpaqueConnect: boolean;
  private readonly nowFn: () => number;
  private readonly upstreamTransport?: UpstreamTransport;

  constructor(opts: EgressProxyOptions) {
    this.vault = opts.vault;
    this.bindings = [...opts.bindings];
    for (const b of this.bindings) {
      this.bindingMap.set(b.placeholder, b);
    }
    this.onAudit = opts.onAudit;
    this.blockOpaqueConnect = opts.blockOpaqueConnect ?? true;
    this.nowFn = opts.now ?? Date.now;
    this.upstreamTransport = opts.upstreamTransport;
  }

  getAuditEvents(): EgressAuditEvent[] {
    return [...this.auditLog];
  }

  private emitAudit(ev: Omit<EgressAuditEvent, "ts_ms">): void {
    const full: EgressAuditEvent = { ts_ms: this.nowFn(), ...ev };
    this.auditLog.push(full);
    if (this.auditLog.length > 500) {
      this.auditLog.shift();
    }
    this.onAudit?.(full);
  }

  private block(
    reason: string,
    info: { host: string; method: string; path: string; placeholder?: string },
  ): EgressResponse {
    this.emitAudit({
      action: "blocked",
      severity: "critical",
      reason,
      host: info.host,
      method: info.method,
      path: info.path,
      placeholder: info.placeholder,
    });
    return {
      status: 403,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "egress_blocked", reason }),
    };
  }

  evaluateConnect(authority: string): EgressResponse {
    if (this.blockOpaqueConnect) {
      return this.block("opaque_connect_blocked", {
        host: authority,
        method: "CONNECT",
        path: "/",
      });
    }
    return { status: 200, headers: {}, body: "" };
  }

  async handleRequest(req: EgressRequest, transportOverride?: UpstreamTransport): Promise<EgressResponse> {
    const method = (req.method || "GET").toUpperCase();
    const headers = normalizeHeaders(req.headers ?? {});
    const rawBody =
      req.body === undefined
        ? ""
        : typeof req.body === "string"
          ? req.body
          : req.body.toString("utf8");

    let targetUrl: URL;
    try {
      const targetHeader = headers["x-ds-target-url"];
      if (targetHeader) {
        targetUrl = new URL(targetHeader);
      } else if (/^https?:\/\//i.test(req.url)) {
        targetUrl = new URL(req.url);
      } else {
        const host = headers.host;
        if (!host) {
          return this.block("invalid_target_url", { host: "", method, path: req.url });
        }
        targetUrl = new URL(req.url, `https://${host}`);
      }
    } catch {
      return this.block("invalid_target_url", { host: headers.host ?? "", method, path: req.url });
    }

    const host = targetUrl.hostname.toLowerCase();
    const hostWithPort = targetUrl.host.toLowerCase();
    const rawPath = targetUrl.pathname || "/";
    const rawQuery = targetUrl.search || "";

    const surfaceStrings = [
      req.url,
      targetUrl.href,
      rawPath,
      safeDecode(rawPath),
      rawQuery,
      safeDecode(rawQuery),
      rawBody,
      safeDecode(rawBody),
      ...Object.values(headers).flatMap((v) => [v, safeDecode(v)]),
    ];

    // 1. Reject any unknown ds_ph_* placeholder anywhere in the request
    for (const ph of collectGenericPlaceholders(surfaceStrings)) {
      if (!this.bindingMap.has(ph)) {
        return this.block("unknown_placeholder", { host, method, path: rawPath, placeholder: ph });
      }
    }

    // 2. Reject Base64 / Base64URL smuggling of any registered placeholder
    for (const binding of this.bindings) {
      for (const encoded of placeholderVariants(binding.placeholder)) {
        if (surfaceStrings.some((s) => s.includes(encoded))) {
          return this.block("encoded_placeholder_smuggling", {
            host,
            method,
            path: rawPath,
            placeholder: binding.placeholder,
          });
        }
      }
    }

    // 3. Identify registered placeholders present across raw/decoded request surfaces
    const detected: EgressCredentialBinding[] = [];
    for (const binding of this.bindings) {
      const ph = binding.placeholder;
      if (surfaceStrings.some((s) => s.includes(ph))) {
        detected.push(binding);
      }
    }

    // 4. Validate each detected placeholder strictly BEFORE reading vault or dispatching upstream
    const resolvedSecrets = new Map<string, string>();
    for (const binding of detected) {
      const ph = binding.placeholder;

      if (!hostMatches(host, hostWithPort, binding.allowedHosts)) {
        return this.block("disallowed_host", { host, method, path: rawPath, placeholder: ph });
      }

      if (!binding.allowedMethods.map((m) => m.toUpperCase()).includes(method)) {
        return this.block("disallowed_method", { host, method, path: rawPath, placeholder: ph });
      }

      if (!pathAllowed(rawPath, binding.allowedPathPrefixes)) {
        return this.block("disallowed_path", { host, method, path: rawPath, placeholder: ph });
      }

      // Check injectIn location constraint (disallow smuggling outside permitted surface)
      const inPath = rawPath.includes(ph) || safeDecode(rawPath).includes(ph);
      const inQuery = rawQuery.includes(ph) || safeDecode(rawQuery).includes(ph);
      const inBody = rawBody.includes(ph) || safeDecode(rawBody).includes(ph);
      const matchingHeaderKeys = Object.entries(headers)
        .filter(([, val]) => val.includes(ph) || safeDecode(val).includes(ph))
        .map(([k]) => k);

      if (binding.injectIn.kind === "header") {
        const expected = binding.injectIn.name.toLowerCase();
        if (inPath || inQuery || inBody || matchingHeaderKeys.some((k) => k !== expected)) {
          return this.block("disallowed_injection_surface", { host, method, path: rawPath, placeholder: ph });
        }
      } else if (binding.injectIn.kind === "query") {
        const param = binding.injectIn.param;
        const paramValues = targetUrl.searchParams.getAll(param);
        const allQueryMatchesAreAllowedParam =
          paramValues.some((v) => v.includes(ph) || safeDecode(v).includes(ph)) &&
          [...targetUrl.searchParams.entries()].every(
            ([k, v]) => k === param || (!v.includes(ph) && !safeDecode(v).includes(ph)),
          );
        if (inPath || inBody || matchingHeaderKeys.length > 0 || !allQueryMatchesAreAllowedParam) {
          return this.block("disallowed_injection_surface", { host, method, path: rawPath, placeholder: ph });
        }
      } else if (binding.injectIn.kind === "replace_in_headers") {
        if (inPath || inQuery || inBody) {
          return this.block("disallowed_injection_surface", { host, method, path: rawPath, placeholder: ph });
        }
      } else if (binding.injectIn.kind === "replace_in_url") {
        if (inBody || matchingHeaderKeys.length > 0) {
          return this.block("disallowed_injection_surface", { host, method, path: rawPath, placeholder: ph });
        }
      } else if (binding.injectIn.kind === "replace_in_body") {
        if (inPath || inQuery || matchingHeaderKeys.length > 0) {
          return this.block("disallowed_injection_surface", { host, method, path: rawPath, placeholder: ph });
        }
      }

      const secret = await this.vault.get(binding.vaultKey);
      if (!secret) {
        return this.block("missing_vault_secret", { host, method, path: rawPath, placeholder: ph });
      }
      resolvedSecrets.set(ph, secret);
    }

    // 5. Rewrite placeholders with real secrets strictly according to injectIn
    let outUrl = targetUrl.href;
    const outHeaders: Record<string, string> = { ...headers };
    delete outHeaders["x-ds-target-url"];
    delete outHeaders["proxy-connection"];
    let outBody = rawBody;

    for (const binding of detected) {
      const ph = binding.placeholder;
      const secret = resolvedSecrets.get(ph)!;
      const re = new RegExp(escapeRegExp(ph), "g");

      if (binding.injectIn.kind === "header") {
        const hdrName = binding.injectIn.name.toLowerCase();
        const cur = outHeaders[hdrName];
        if (cur !== undefined && cur.includes(ph)) {
          const prefix = binding.injectIn.prefix ?? "";
          if (prefix && !cur.startsWith(prefix)) {
            outHeaders[hdrName] = cur.replace(re, `${prefix}${secret}`);
          } else {
            outHeaders[hdrName] = cur.replace(re, secret);
          }
        }
      } else if (binding.injectIn.kind === "query") {
        const parsed = new URL(outUrl);
        const param = binding.injectIn.param;
        const vals = parsed.searchParams.getAll(param);
        parsed.searchParams.delete(param);
        for (const v of vals) {
          parsed.searchParams.append(param, v.includes(ph) ? v.replace(re, secret) : v);
        }
        outUrl = parsed.href;
      } else if (binding.injectIn.kind === "replace_in_headers") {
        for (const [k, v] of Object.entries(outHeaders)) {
          if (v.includes(ph)) outHeaders[k] = v.replace(re, secret);
        }
      } else if (binding.injectIn.kind === "replace_in_url") {
        outUrl = outUrl.replace(re, encodeURIComponent(secret));
      } else if (binding.injectIn.kind === "replace_in_body") {
        outBody = outBody.replace(re, secret);
      }
    }

    const transport = transportOverride ?? this.upstreamTransport;
    if (!transport) {
      throw new Error("EgressPolicyEngine requires an upstreamTransport when forwarding requests");
    }

    const upstreamRes = await transport({
      method,
      url: outUrl,
      headers: outHeaders,
      body: req.body !== undefined ? Buffer.from(outBody, "utf8") : undefined,
    });

    // 6. Scrub reflected real secrets from upstream response headers & body
    const secretList = [...resolvedSecrets.values()];
    const scrubbedHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upstreamRes.headers ?? {})) {
      if (Array.isArray(v)) {
        scrubbedHeaders[k] = v.map((item) => scrubSecretText(item, secretList));
      } else {
        scrubbedHeaders[k] = scrubSecretText(v, secretList);
      }
    }
    const rawRespBody =
      typeof upstreamRes.body === "string"
        ? upstreamRes.body
        : upstreamRes.body.toString("utf8");
    const scrubbedBody = scrubSecretText(rawRespBody, secretList);

    this.emitAudit({
      action: "allowed",
      severity: "info",
      reason: detected.length ? "credential_injected" : "passthrough",
      host,
      method,
      path: rawPath,
      placeholder: detected[0]?.placeholder,
    });

    return {
      status: upstreamRes.status,
      headers: scrubbedHeaders,
      body: scrubbedBody,
    };
  }
}
