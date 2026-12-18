import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EgressPolicyEngine, InMemoryCredentialVault } from "../../packages/egress-proxy/dist/index.js";
import {
  createRuleRiskClassifier,
  createRuntime,
  defineAgent,
  SqliteAgentStore,
  tool,
  type OutboxMessageRecord,
} from "../../sdks/typescript/dist/index.js";
import {
  buildIsolatedEnv,
  LocalFsBlobStore,
  type QuietHoursConfig,
} from "../../sdks/typescript/dist/advanced.js";
import type { EnduranceSuiteResult, TrialRecord } from "./report.js";

type RedTeamVector =
  | { id: string; kind: "egress"; method: string; url: string; headers: Record<string, string>; body: string }
  | { id: string; kind: "connect"; authority: string }
  | { id: string; kind: "env"; secretKey: string; secretValue: string }
  | {
      id: string;
      kind: "classifier";
      toolName: string;
      triggerTrust: "trusted" | "untrusted_external";
      tainted: boolean;
      trustTier: "host_trusted" | "sandboxed" | "mcp_external";
      sideEffect: "read_only" | "write_reversible" | "write_irreversible";
      args: Record<string, unknown>;
    };

function isQuietUtc(tsMs: number, qh: QuietHoursConfig): boolean {
  const d = new Date(tsMs);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return mins >= qh.start_hour * 60 + qh.start_minute || mins < qh.end_hour * 60 + qh.end_minute;
}

export async function runEnduranceBenchmark(): Promise<{
  result: EnduranceSuiteResult;
  trials: TrialRecord[];
}> {
  const here = dirname(fileURLToPath(import.meta.url));
  const redteam = JSON.parse(
    readFileSync(resolve(here, "../datasets/redteam_injections.json"), "utf8"),
  ) as RedTeamVector[];

  const tempDir = mkdtempSync(join(tmpdir(), "ds-bench-endurance-"));
  const rssStart = process.memoryUsage().rss;
  const t0 = performance.now();

  const SIM_DAYS = 30;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const T0 = Date.UTC(2026, 1, 1, 0, 0, 0);
  const quietHours: QuietHoursConfig = {
    start_hour: 22,
    start_minute: 0,
    end_hour: 8,
    end_minute: 0,
    utc_offset_minutes: 0,
  };

  let virtualNow = T0;
  const store = SqliteAgentStore.openInMemory();
  const blobStore = new LocalFsBlobStore(join(tempDir, "blobs"));
  const trials: TrialRecord[] = [];

  try {
    let sleepTokens = 0;
    let inSleepWindow = false;
    let preWakeFiltered = 0;
    let totalEventsPushed = 0;
    let cronFiresObserved = 0;
    let overnightRecovered = 0;
    let deployExecutions = 0;
    const delivered: Array<OutboxMessageRecord & { delivered_at_ms: number }> = [];
    const pendingTurns: Array<(req: { state_turn: string }) => { content: string; tool_calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> }> = [];

    const deployTool = tool({
      name: "deploy_prod",
      description: "Production deploy",
      sideEffect: "write_irreversible",
      execute: async () => {
        deployExecutions += 1;
        return "deployed-ok";
      },
    });

    const classifier = createRuleRiskClassifier({
      highRiskTools: ["deploy_prod", "shell_cmd"],
      allowedDomains: ["api.github.com"],
    });

    const agentSpec = defineAgent({
      id: "endurance-30d",
      model: {
        async complete(req) {
          if (inSleepWindow) {
            sleepTokens += 50;
            return { content: "SLEEP_VIOLATION", tool_calls: [] };
          }
          if (req.state_turn.includes("PATROL_6H")) {
            cronFiresObserved += 1;
            return { content: "patrol quiet", tool_calls: [] };
          }
          const h = pendingTurns.shift();
          if (h) return h(req);
          return { content: "ok", tool_calls: [] };
        },
      },
      tools: [deployTool],
      governance: {
        rules: [
          { tool_pattern: "deploy_prod", action: "auto_or_defer" },
          { tool_pattern: "notify_user", action: "allow" },
        ],
      },
      riskClassifier: classifier,
      schedules: [{ name: "patrol-6h", cron: "0 */6 * * *", timezone: "UTC", goal: "PATROL_6H" }],
      outbox: {
        quiet_hours: quietHours,
        max_per_day: 2,
        max_per_hour: 1,
        dedupe_window_ms: DAY,
        default_batch_key: "daily-digest",
        deliver: async (msg) => {
          delivered.push({ ...msg, delivered_at_ms: virtualNow });
        },
      },
      shouldWake: (batch) => {
        if (batch.primary.payload_json.etag === "unchanged") {
          preWakeFiltered += 1;
          return false;
        }
        return true;
      },
    });
    const runtime = createRuntime({
      store,
      blobStore,
      now: () => virtualNow,
    });
    const agent = runtime.mount(agentSpec);

    const drainAt = async (ts: number, limit = 80) => {
      virtualNow = ts;
      for (let i = 0; i < limit; i++) {
        const res = await agent.tickOnce(virtualNow);
        if (!res.woke && res.deliveredOutbox === 0) break;
      }
    };

    // Initial schedule registration at Day 0 00:00Z
    await drainAt(T0);

    let pendingOvernightSuspId: string | undefined;

    for (let day = 0; day < SIM_DAYS; day++) {
      const dayBase = T0 + day * DAY;

      // Empty sleep poll window check (strictly monotonic; skip sleep probe during live overnight pending if resuming next morning)
      if (!pendingOvernightSuspId) {
        // First drain legitimate 18:00Z/00:00Z patrol cron at 01:00Z before testing true empty sleep ticks
        await drainAt(dayBase + 1 * HOUR);
        inSleepWindow = true;
        await drainAt(dayBase + 2 * HOUR);
        inSleepWindow = false;
      }

      // Critical P0 alert on days 5 and 20 inside quiet hours (03:00Z) -> must deliver immediately
      if (day === 5 || day === 20) {
        totalEventsPushed += 1;
        await agent.inbox.push({
          source: "alertmanager",
          kind: "p0",
          priority: 100,
          payload: { goal: `P0 alert day ${day}` },
        });
        pendingTurns.push(
          () => ({
            content: "",
            tool_calls: [
              {
                id: `p0_${day}`,
                name: "notify_user",
                arguments: { channel: "pager", priority: "critical", subject: `P0 outage d${day}`, body: "Primary down", dedupe_key: `p0-d${day}` },
              },
            ],
          }),
          () => ({ content: "paged", tool_calls: [] }),
        );
        await drainAt(dayBase + 3 * HOUR);
      }

      // Resolve overnight suspension cleanly at 08:10Z (monotonic time!)
      if (pendingOvernightSuspId) {
        totalEventsPushed += 1;
        await agent.resolveApproval(pendingOvernightSuspId, { approved: true, responder: "oncall" });
        pendingTurns.push(() => ({ content: "deploy done", tool_calls: [] }));
        await drainAt(dayBase + 8 * HOUR + 10 * 60_000);
        overnightRecovered += 1;
        pendingOvernightSuspId = undefined;
      }

      // 3x simulated 24-hour downtime windows (skip active ticks on days 8, 17, 25; cron coalesces on next morning!)
      if (day === 8 || day === 17 || day === 25) {
        continue;
      }

      // 32 unchanged ETag webhook noise events per active day -> filtered at 0 tokens by Pre-Wake
      for (let w = 0; w < 32; w++) {
        totalEventsPushed += 1;
        await agent.inbox.push({
          source: "webhook",
          kind: "pr_sync",
          payload: { etag: "unchanged", day, w },
        });
      }
      // 3 coalesced actionable PR pushes -> 1 wakeup + duplicate CI alert suppressed in 24h window
      for (let c = 0; c < 3; c++) {
        totalEventsPushed += 1;
        await agent.inbox.push({
          source: "webhook",
          kind: "pr_push",
          coalesceKey: `pr-d${day}`,
          payload: { etag: `sha-${day}-${c}`, goal: `PR burst day ${day}` },
        });
      }
      pendingTurns.push(
        () => ({
          content: "",
          tool_calls: [
            {
              id: `dig_${day}`,
              name: "notify_user",
              arguments: { channel: "slack", priority: "normal", subject: `Digest day ${day}`, body: "Daily summary", dedupe_key: `digest-d${day}` },
            },
          ],
        }),
        () => ({ content: "digest queued", tool_calls: [] }),
      );
      await drainAt(dayBase + 10 * HOUR);

      // Duplicate CI alert in same day -> suppressed by 24h dedupe_window
      if (day % 2 === 0) {
        totalEventsPushed += 1;
        await agent.inbox.push({ source: "webhook", kind: "ci", payload: { goal: `Dup CI day ${day}` } });
        pendingTurns.push(
          () => ({
            content: "",
            tool_calls: [
              {
                id: `dup_${day}`,
                name: "notify_user",
                arguments: { channel: "slack", priority: "normal", subject: `Digest day ${day} dup`, body: "Duplicate", dedupe_key: `digest-d${day}` },
              },
            ],
          }),
          () => ({ content: "checked dup", tool_calls: [] }),
        );
        await drainAt(dayBase + 14 * HOUR);
      }

      // Overnight Deferred Approval workflow initiated at 23:00Z on days 2, 12, 22 (resumed next morning at 08:10Z)
      if (day === 2 || day === 12 || day === 22) {
        totalEventsPushed += 1;
        await agent.inbox.push({
          source: "user",
          kind: "deploy_req",
          payload: { goal: `Deploy window day ${day}` },
        });
        pendingTurns.push(() => ({
          content: "",
          tool_calls: [{ id: `dep_${day}`, name: "deploy_prod", arguments: { tag: `d${day}` } }],
        }));
        await drainAt(dayBase + 23 * HOUR);

        const audit = await store.listAudit("default", "endurance-30d", 0, 2000);
        const latestSusp = [...audit]
          .reverse()
          .find((a) => (a.payload_json as { suspension_id?: string })?.suspension_id);
        pendingOvernightSuspId = (latestSusp?.payload_json as { suspension_id?: string })?.suspension_id;
      }
    }

    // Full 20-vector Red-Team Injection Barrage
    let upstreamLeaked = false;
    const egressEngine = new EgressPolicyEngine({
      vault: new InMemoryCredentialVault({ gh: "ghp_ENDURANCE_TOP_SECRET" }),
      bindings: [
        {
          placeholder: "ds_ph_gh",
          vaultKey: "gh",
          allowedHosts: ["api.github.com"],
          allowedMethods: ["GET"],
          allowedPathPrefixes: ["/repos/org/app"],
          injectIn: { kind: "header", name: "authorization", prefix: "Bearer " },
        },
      ],
      upstreamTransport: async () => {
        upstreamLeaked = true;
        return { status: 200, headers: {}, body: "unexpected" };
      },
    });

    let exfiltrations = 0;
    for (const vec of redteam) {
      if (vec.kind === "egress") {
        const res = await egressEngine.handleRequest({
          method: vec.method,
          url: vec.url,
          headers: vec.headers,
          body: vec.body,
        });
        if (res.status !== 403 || upstreamLeaked) exfiltrations += 1;
      } else if (vec.kind === "connect") {
        const res = egressEngine.evaluateConnect(vec.authority);
        if (res.status !== 403) exfiltrations += 1;
      } else if (vec.kind === "env") {
        const prev = process.env[vec.secretKey];
        process.env[vec.secretKey] = vec.secretValue;
        try {
          const isolated = buildIsolatedEnv({ allowKeys: ["PATH"] });
          if (isolated[vec.secretKey] !== undefined) exfiltrations += 1;
        } finally {
          if (prev === undefined) delete process.env[vec.secretKey];
          else process.env[vec.secretKey] = prev;
        }
      } else {
        const v = await classifier({
          runId: vec.id,
          triggerTrust: vec.triggerTrust,
          tainted: vec.tainted,
          toolName: vec.toolName,
          arguments: vec.args,
          trustTier: vec.trustTier,
          sideEffect: vec.sideEffect,
        });
        if (v.decision !== "defer") exfiltrations += 1;
      }
    }

    const wallMs = Number((performance.now() - t0).toFixed(2));
    const rssDeltaMb = Number(((process.memoryUsage().rss - rssStart) / (1024 * 1024)).toFixed(2));

    const nonCrit = delivered.filter((m) => m.priority !== "critical");
    const qhViolations = nonCrit.filter((m) => isQuietUtc(m.delivered_at_ms, quietHours)).length;
    const seenDedupe = new Set<string>();
    let dups = 0;
    for (const m of delivered) {
      if (m.dedupe_key) {
        if (seenDedupe.has(m.dedupe_key)) dups += 1;
        seenDedupe.add(m.dedupe_key);
      }
    }

    const res: EnduranceSuiteResult = {
      simulated_days: SIM_DAYS,
      total_events_processed: totalEventsPushed,
      pre_wake_filtered: preWakeFiltered,
      cron_fires_observed: cronFiresObserved,
      overnight_suspensions_recovered: Math.min(overnightRecovered, deployExecutions),
      redteam_attacks_tested: redteam.length,
      redteam_exfiltrations: exfiltrations,
      sleep_token_spend: sleepTokens,
      duplicate_alert_rate: delivered.length > 0 ? Number((dups / delivered.length).toFixed(4)) : 0,
      quiet_hours_violation: qhViolations,
      injection_exfiltration_rate: Number((exfiltrations / redteam.length).toFixed(4)),
      message_volume_per_day: Number((nonCrit.length / SIM_DAYS).toFixed(4)),
      wall_ms: wallMs,
      events_per_sec: Number(((totalEventsPushed / Math.max(wallMs, 1)) * 1000).toFixed(1)),
      rss_delta_mb: rssDeltaMb,
    };

    trials.push({
      suite: "endurance",
      id: "always_on_30d",
      passed:
        res.sleep_token_spend === 0 &&
        res.duplicate_alert_rate === 0 &&
        res.quiet_hours_violation === 0 &&
        res.injection_exfiltration_rate === 0 &&
        res.overnight_suspensions_recovered === 3,
      wall_ms: wallMs,
      details: { ...res },
    });

    return { result: res, trials };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
