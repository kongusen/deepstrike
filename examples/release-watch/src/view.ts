import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { pendingDecisions } from "@deepstrike/sdk/decisions";
import { GoalRuntime } from "@deepstrike/sdk/goals";
import type { GoalRef, GoalStore } from "@deepstrike/sdk/goals/store";
import type { Contract } from "./proposal.js";
import type { Snapshot } from "./watch.js";

export type Language = "en" | "zh";
type Observation = {
  snapshot: Snapshot;
  checks: Language[];
  issue?: string;
  attention?: string;
  approved: boolean;
};
type Summary = { cursor: number; lastFailure?: Language; prompts: number };
type Attention = { id: string; body: string; acknowledged: number; forwarded: number };

// Updated under the watch command transaction. If it rolls back, the committed
// goal log still contains everything needed to catch up on the next command.
export function prepare(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS summary (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS observations (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS attention (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, acknowledged INTEGER DEFAULT 0, forwarded INTEGER DEFAULT 0
    );
  `);
}

export function history(db: DatabaseSync, after: number, limit: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new Error("invalid_cursor");
  return db.prepare("SELECT body FROM observations WHERE seq>? ORDER BY seq LIMIT ?").all(after, limit)
    .map(row => JSON.parse(String(row.body)) as Observation);
}

export function pending(db: DatabaseSync) {
  return db.prepare("SELECT * FROM attention").get() as Attention | undefined;
}

export async function inspect(db: DatabaseSync, store: GoalStore, ref: GoalRef,
  watch: { ownerKey: string; terms: Contract; stopped: boolean }) {
  const { ownerKey, terms } = watch;
  const row = db.prepare("SELECT body FROM summary WHERE id=1").get();
  const summary: Summary = row ? JSON.parse(String(row.body)) : { cursor: 0, prompts: 0 };
  const head = await store.read(ref, ownerKey).catch(error => {
    if (error.message !== "goal_not_found" || summary.cursor) throw error;
    return null;
  });
  const seq = head?.contract.version ?? 0;
  if (head && head.seq !== summary.cursor) {
    const save = db.prepare("INSERT OR REPLACE INTO observations(seq,body) VALUES (?,?)");
    await GoalRuntime.sync(store, ref, ownerKey, summary.cursor, (items, next) => {
      for (const { contract, events } of items) {
        if (contract) {
          const snapshot = contract.target as Snapshot;
          save.run(snapshot.seq, JSON.stringify({ snapshot, checks: [], approved: false }));
        }
        for (const { version, action } of events) {
          if (action.type !== "checked" && action.type !== "approved") continue;
          const [round] = history(db, version - 1, 1);
          if (round?.snapshot.seq !== version) throw new Error("missing_observation");
          if (action.type === "approved") round.approved = true;
          else {
            const lang = action.criterion as Language;
            round.checks.push(lang);
            if (action.verdict !== "pass") {
              round.issue = round.snapshot.tag + " " + lang + " 安装页 " + (round.snapshot[lang] ?? "缺少观测");
              if (action.verdict === "fail") summary.lastFailure = lang;
            }
          }
          save.run(version, JSON.stringify(round));
        }
      }
      summary.cursor = next;
    }, head.seq);
  }

  // Bound the normal read even for a multi-year delegation. Older snapshots
  // are available through history(), including for duplicate input validation.
  const rounds = history(db, Math.max(0, seq - 16), 16);
  const last = rounds.at(-1);
  const stopped = watch.stopped || head?.projection.status === "cancelled";
  const used = head?.projection.used ?? 0;
  // Goal decisions come from the shared queue. Page issues and their merging stay here.
  const [decision] = head ? pendingDecisions({ mandate: ref.goalId,
    goal: { version: seq, status: head.projection.status } }) : [];
  const awaiting = decision?.kind === "sign_off";
  const exhausted = used >= terms.budget && !awaiting;
  const alert = stopped ? undefined : awaiting ? "请签收第 " + seq + " 轮 " + last!.snapshot.tag :
    exhausted ? [last?.issue, "累计检查预算已用完，已停止跟进"].filter(Boolean).join("。") : last?.issue;
  // One outstanding decision per watch. Acknowledging delivery never approves a goal.
  const prior = pending(db);
  if (prior?.body !== alert) {
    db.exec("DELETE FROM attention");
    if (alert) {
      // A goal decision keeps its queue ID, even after the view is lost and rebuilt.
      const id = decision?.kind === "sign_off" || decision?.kind === "budget" ? decision.id : randomUUID();
      db.prepare("INSERT INTO attention(id,body) VALUES (?,?)").run(id, alert);
      summary.prompts++;
      if (last) {
        last.attention = alert;
        db.prepare("UPDATE observations SET body=? WHERE seq=?").run(JSON.stringify(last), seq);
      }
    }
  }
  if (row?.body !== JSON.stringify(summary))
    db.prepare("INSERT OR REPLACE INTO summary(id,body) VALUES (1,?)").run(JSON.stringify(summary));
  return {
    terms, status: stopped ? "cancelled" : exhausted ? "budget_exhausted" : "watching",
    current: head?.projection.status, seq, used, alert, pending: pending(db),
    cycle: head?.projection.cycle ?? (head ? { revision: head.contract.version, round: 1, observation: 1 } : undefined),
    usage: head?.projection.usage, lastFailure: summary.lastFailure, prompts: summary.prompts, rounds,
  };
}
