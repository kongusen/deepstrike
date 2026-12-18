import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SqliteAgentStore } from "@deepstrike/sdk";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";
import type { WorldModule } from "./world.js";

type OwnerFile = { key: string; world: string; terms: Mandate.MandateTerms; digest: string };
const ownerPath = (dir: string) => join(dir, "owner.json");
const refFor = (world: WorldModule) => ({ tenantId: "demo", goalId: "venture-" + world.id });

/** The owner confirms the digest of exactly these terms; only then is the mandate issued. */
export async function sign(dir: string, world: WorldModule, terms: Mandate.MandateTerms, digest: string) {
  const confirmed = Mandate.draft(terms);
  if (digest !== confirmed.digest) throw new Error("confirmation_required");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(ownerPath(dir))) throw new Error("already_signed");
  const owner: OwnerFile = { key: goalKey(), world: world.id, terms: confirmed.terms, digest };
  writeFileSync(ownerPath(dir), JSON.stringify(owner), { mode: 0o600 });
  chmodSync(ownerPath(dir), 0o600);
  using store = await SqliteGoalStore.open(join(dir, "goals.sqlite"));
  await Mandate.issue(store, { tenantId: "demo", mandateId: refFor(world).goalId, target: world.goal,
    terms: confirmed.terms, digest, ownerKey: owner.key });
}

/** Keep the owner key in this module. Each shift gets a fresh, revocable worker grant. */
export function openOwner(dir: string, world: WorldModule) {
  if (!existsSync(ownerPath(dir))) throw new Error("not_signed");
  const owner: OwnerFile = JSON.parse(readFileSync(ownerPath(dir), "utf8"));
  if (owner.world !== world.id) throw new Error("wrong_world");
  const ref = refFor(world);

  async function operator(store: SqliteGoalStore) {
    const { projection, contract, grants } = await store.read(ref, owner.key);
    if (projection.status !== "waiting") return { paused: projection.status };
    for (const g of grants) await store.revoke(ref, owner.key, contract.version, g.host, g.grantSeq);
    const workerKey = await store.grant(ref, owner.key, contract.version, "operator", [...contract.criteria]);
    return { workerKey, criterion: contract.criteria[0] };
  }

  type Run = ReturnType<typeof Mandate.openMandate>;
  async function withMandate<T>(fn: (mandate: Run, grant: () => ReturnType<typeof operator>) => Promise<T>) {
    using store = await SqliteGoalStore.open(join(dir, "goals.sqlite"));
    using agentStore = SqliteAgentStore.open(join(dir, "agents.sqlite"));
    const mandate = Mandate.openMandate({ store, agentStore, ref, ownerKey: owner.key });
    return await fn(mandate, () => operator(store));
  }

  return { agentId: ref.goalId, terms: owner.terms, withMandate };
}
