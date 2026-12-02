import type { CredentialVault } from "./types.js";

/** In-memory vault holding real credentials strictly outside sandboxed tools. */
export class InMemoryCredentialVault implements CredentialVault {
  private readonly secrets = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.secrets.set(k, v);
    }
  }

  set(vaultKey: string, secretValue: string): this {
    this.secrets.set(vaultKey, secretValue);
    return this;
  }

  get(vaultKey: string): string | undefined {
    return this.secrets.get(vaultKey);
  }

  has(vaultKey: string): boolean {
    return this.secrets.has(vaultKey);
  }

  delete(vaultKey: string): boolean {
    return this.secrets.delete(vaultKey);
  }

  keys(): string[] {
    return [...this.secrets.keys()];
  }

  toJSON(): Record<string, string> {
    const summary: Record<string, string> = {};
    for (const key of this.secrets.keys()) {
      summary[key] = "[REDACTED]";
    }
    return summary;
  }
}
