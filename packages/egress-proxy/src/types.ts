export type CredentialInjectLocation =
  | { kind: "header"; name: string; prefix?: string }
  | { kind: "query"; param: string }
  | { kind: "replace_in_headers" }
  | { kind: "replace_in_url" }
  | { kind: "replace_in_body" };

export interface EgressCredentialBinding {
  placeholder: string;
  vaultKey: string;
  allowedHosts: string[];
  allowedMethods: string[];
  allowedPathPrefixes: string[];
  injectIn: CredentialInjectLocation;
}

export interface EgressAuditEvent {
  ts_ms: number;
  action: "allowed" | "blocked";
  severity: "info" | "critical";
  reason: string;
  host: string;
  method: string;
  path: string;
  placeholder?: string;
}

export interface EgressRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body?: string | Buffer;
}

export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string | Buffer;
}

export type UpstreamTransport = (req: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer;
}) => Promise<EgressResponse>;

export interface CredentialVault {
  get(vaultKey: string): Promise<string | undefined> | string | undefined;
}

export interface EgressProxyOptions {
  vault: CredentialVault;
  bindings: EgressCredentialBinding[];
  upstreamTransport?: UpstreamTransport;
  onAudit?: (event: EgressAuditEvent) => void;
  blockOpaqueConnect?: boolean;
  now?: () => number;
}
