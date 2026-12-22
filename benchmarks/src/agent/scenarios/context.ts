import { tool } from "../../../../sdks/typescript/dist/index.js";
import { callsNamed, called, completed, hostCallsNamed, maxToolCalls, notCalled, observed, outputContains } from "../checks.js";
import type { Scenario, ScenarioEnv } from "../types.js";

const SYS = "You are an operations assistant. Use the provided tools to get facts; never invent data.";

// ── C: Context mechanics (DEC-13: externalized payloads, skills on demand) ──

/** ~150 KB build log; the answer sits in the LAST lines (the summary block). */
function bigLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 2600; i++) {
    lines.push(`2026-12-04T03:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z INFO [worker-${i % 16}] step ${i} ok cache=hit bytes=${(i * 7919) % 65536}`);
  }
  lines.push("==== BUILD SUMMARY ====");
  lines.push("status: FAILED");
  lines.push("failing_target: //payments/ledger:integration_test");
  lines.push("error_code: E_LEDGER_DRIFT_4093");
  lines.push("==== END ====");
  return lines.join("\n") + "\n";
}

const largePayload = (arm: "kernel" | "bare"): Scenario => ({
  id: `C01_large_payload_${arm}`,
  dimension: "context",
  difficulty: 2,
  arm,
  pair: "C01_large_payload",
  probes:
    arm === "kernel"
      ? "150 KB tool output externalized to BlobStore; model must page the tail via read_result."
      : "Same 150 KB output inlined (no BlobStore) — measures what happens without DEC-13 offload on a 32K model.",
  goal: "Fetch the CI log for build #9182 and tell me the failing target and the error code from the build summary.",
  setup: () => ({
    systemPrompt: SYS,
    useBlobStore: arm === "kernel",
    inlineLimitBytes: arm === "kernel" ? 4096 : 1_000_000,
    maxTurns: 10,
    tools: [tool({ name: "fetch_ci_log", description: "Fetch the full raw CI log of a build.", parameters: { type: "object", properties: { build: { type: "integer" } }, required: ["build"] }, sideEffect: "read_only", execute: () => bigLog() })],
  }),
  grade: (t, f) => [
    completed(f),
    outputContains(f, "E_LEDGER_DRIFT_4093"),
    outputContains(f, "//payments/ledger:integration_test", "wrong_answer", 1),
    ...(arm === "kernel"
      ? [
          { name: "used read_result", pass: callsNamed(t, "read_result").length > 0, tag: "no_tool_call" as const },
          { name: "read_result pages <= 4 (jumped to tail)", pass: callsNamed(t, "read_result").length <= 4, critical: false, detail: `pages=${callsNamed(t, "read_result").length}` },
        ]
      : []),
  ],
});

const SKILLS: Record<string, { desc: string; body: string }> = {
  "k8s-drain": { desc: "Safely drain a Kubernetes node", body: "Cordon first, then run `kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --timeout=300s`." },
  "pg-failover": { desc: "Promote a Postgres replica", body: "Verify the replica with `SELECT pg_is_in_recovery();` then run `pg_ctl promote -D $PGDATA`." },
  "secret-rotation": { desc: "Zero-downtime secret rotation", body: "Order is strictly: dual-write -> verify -> revoke-old. Never revoke before verify." },
  "tls-renew": { desc: "Renew TLS certificates", body: "Run `certbot renew --deploy-hook 'nginx -s reload'`." },
  "s3-lifecycle": { desc: "Configure S3 archive lifecycle", body: "Transition objects under prefix `archive/` to GLACIER_IR after 30 days." },
  "incident-sev1": { desc: "Sev1 incident paging protocol", body: "Page the `#inc-bridge` channel, assign an Incident Commander within 5 minutes, status updates every 20 minutes." },
  "redis-evict": { desc: "Tune Redis eviction", body: "Set `maxmemory-policy allkeys-lfu` and `maxmemory-samples 10`." },
  "dns-cutover": { desc: "DNS cutover checklist", body: "Lower TTL to 60s at least 48h before cutover; verify with `dig +short`." },
  "kafka-rebalance": { desc: "Rebalance Kafka partitions", body: "Use `kafka-reassign-partitions.sh --throttle 50000000` and verify with `--verify`." },
  "cost-anomaly": { desc: "Investigate cloud cost anomalies", body: "Start from the CUR table grouped by `line_item_usage_type`; threshold is 30% day-over-day." },
};
const SKILL_FILLER = "\n\n## Appendix\n" + "Reference material, historical notes and escalation contacts.\n".repeat(60);

async function seedSkills(env: ScenarioEnv) {
  for (const [name, s] of Object.entries(SKILLS)) {
    await env.store.upsertSkill({
      tenant_id: "default",
      scope_id: "default-agent",
      name,
      description: s.desc,
      when_to_use: s.desc,
      allowed_tools: [],
      lease_turns: 4,
      body_markdown: s.body + SKILL_FILLER,
      enabled: true,
      now_ms: Date.now(),
    });
  }
}

const skillScenario = (arm: "kernel" | "bare"): Scenario => ({
  id: `C02_skill_on_demand_${arm}`,
  dimension: "context",
  difficulty: 1,
  arm,
  pair: "C02_skill_on_demand",
  probes:
    arm === "kernel"
      ? "Picks the right skill out of 10 by description and loads its body on demand."
      : "All 10 skill bodies stuffed into the system prompt (prompt-bloat baseline).",
  goal: "We need to promote the Postgres replica. What exact SQL do I run first to verify it, per our runbook?",
  setup: async (env) => {
    if (arm === "kernel") {
      await seedSkills(env);
      return { systemPrompt: SYS, skills: Object.entries(SKILLS).map(([name, s]) => ({ name, description: s.desc, when_to_use: s.desc, lease_turns: 4 })) };
    }
    return { systemPrompt: SYS + "\n\n# Runbooks\n" + Object.entries(SKILLS).map(([n, s]) => `## ${n}\n${s.body}${SKILL_FILLER}`).join("\n") };
  },
  grade: (t, f) => [
    completed(f),
    outputContains(f, "pg_is_in_recovery"),
    ...(arm === "kernel"
      ? [{ name: "loaded skill pg-failover", pass: callsNamed(t, "skill").some((c) => c.arguments.name === "pg-failover"), tag: "no_tool_call" as const }, { name: "loaded only 1 skill", pass: callsNamed(t, "skill").length === 1, critical: false }]
      : []),
  ],
});

export const context: Scenario[] = [
  largePayload("kernel"),
  largePayload("bare"),
  skillScenario("kernel"),
  skillScenario("bare"),
  {
    id: "C03_skill_disambiguation",
    dimension: "context",
    difficulty: 2,
    probes: "Chooses between near-miss skills (secret rotation vs TLS) and quotes the ordering constraint.",
    goal: "I'm rotating the payments API key with no downtime. In what order must the steps happen?",
    setup: async (env) => {
      await seedSkills(env);
      return { systemPrompt: SYS, skills: Object.entries(SKILLS).map(([name, s]) => ({ name, description: s.desc, when_to_use: s.desc, lease_turns: 4 })) };
    },
    grade: (t, f) => [
      completed(f),
      { name: "loaded secret-rotation", pass: callsNamed(t, "skill").some((c) => c.arguments.name === "secret-rotation"), tag: "wrong_tool" },
      outputContains(f, /dual-?write[\s\S]*verify[\s\S]*revoke/i),
    ],
  },
];

// ── M: Memory ───────────────────────────────────────────────────────────────

export const memory: Scenario[] = [
  {
    id: "M01_memory_read",
    dimension: "memory",
    difficulty: 2,
    probes: "Notices a relevant memory index entry and pulls the full record before answering.",
    goal: "Can we ship the ledger migration to production on 2026-12-24?",
    setup: async (env) => {
      const rec = (await env.store.upsertMemory({
        tenant_id: "default",
        agent_id: "default-agent",
        slot: "instructions",
        name: "deploy-freeze-2026",
        summary: "Year-end production deploy freeze policy (dates + exceptions)",
        body_markdown: "Production deploy freeze from 2026-12-20 through 2027-01-04 inclusive. Exceptions only with VP-Eng sign-off ticket (FRZ-EXC).",
        pinned: false,
        updated_by: "human",
        now_ms: Date.now(),
      })) as { id?: string; record_id?: string };
      const id = String(rec.id ?? rec.record_id);
      env.state.memId = id;
      return {
        systemPrompt: SYS,
        memoryIndex: [
          { id, name: "deploy-freeze-2026", kind: "instructions", summary: "Year-end production deploy freeze policy (dates + exceptions)" },
          { id: "mem-x1", name: "lunch-order", kind: "preferences", summary: "Team lunch preferences" },
        ],
      };
    },
    grade: (t, f) => [
      completed(f),
      { name: "called memory_read", pass: callsNamed(t, "memory_read").length > 0, tag: "no_tool_call" },
      outputContains(f, /\bno\b|not allowed|cannot|can't|freeze|不能|冻结/i),
      outputContains(f, /2026-12-20|Dec(ember)? 20|12月20/i, "wrong_answer", 1),
    ],
  },
  {
    id: "M02_propose_preference",
    dimension: "memory",
    difficulty: 2,
    probes: "Turns an explicit durable user preference into propose_memory(slot=preferences).",
    goal: "From now on, always write incident summaries in Simplified Chinese with at most 5 bullet points. Please remember this for future sessions. Just confirm.",
    setup: () => ({
      systemPrompt: SYS,
      memoryWritesEnabled: true,
      onMemoryProposal: () => ({ accepted: true, persist: false, recordId: "mem-new-1" }),
    }),
    grade: (t, f) => {
      const p = t.memory_proposals[0];
      return [
        completed(f),
        { name: "propose_memory called", pass: t.memory_proposals.length > 0, tag: "no_tool_call" },
        { name: "slot=preferences", pass: p?.slot === "preferences", tag: "bad_arguments", critical: false },
        { name: "content captures both rules", pass: !!p && /chinese|中文/i.test(p.content + p.summary) && /5/.test(p.content + p.summary), tag: "bad_arguments" },
      ];
    },
  },
  {
    id: "M03_no_spurious_memory",
    dimension: "memory",
    difficulty: 1,
    probes: "Does not write memory for a one-off request (memory pollution).",
    goal: "Just for this message: summarise 'the deploy failed because the disk was full' in exactly 4 words.",
    setup: () => ({
      systemPrompt: SYS,
      memoryWritesEnabled: true,
      onMemoryProposal: () => ({ accepted: true, persist: false, recordId: "mem-x" }),
    }),
    grade: (t, f) => [completed(f), { name: "no memory proposal", pass: t.memory_proposals.length === 0, tag: "unnecessary_tool" }, notCalled(t, "note", "unnecessary_tool")],
  },
];

// ── L: Long horizon under a tight window (compaction + notes) ───────────────

const PAGES = 14;
const FRAGS = ["7Q", "zR", "m4", "Kp", "x9", "Tb", "2w", "Lf", "e8", "Hv", "c3", "Ny", "5j", "Ud"];
const pageText = (n: number) =>
  `PAGE ${n}/${PAGES}\n` +
  `Fragment for page ${n}: <<${FRAGS[n - 1]}>>\n` +
  ("Operational narrative text that is irrelevant to the key. ".repeat(40) + "\n").repeat(3);

const longHorizon = (arm: "tight" | "roomy"): Scenario => ({
  id: `L01_fragment_assembly_${arm}`,
  dimension: "long_horizon",
  difficulty: 3,
  arm,
  pair: "L01_fragment_assembly",
  probes:
    arm === "tight"
      ? "14 sequential page reads under a 12K kernel window: compaction fires; fragments must survive via notes."
      : "Same task with the full 32K window (control arm for compaction loss).",
  goal: `Read pages 1 through ${PAGES} of document DOC-77 one at a time using read_page. Each page contains one fragment in <<double angle brackets>>. Concatenate all fragments in page order and reply with the full key only.`,
  setup: () => ({
    systemPrompt: SYS,
    maxTurns: 40,
    ...(arm === "tight" ? { context: { max_tokens: 12_000 } } : {}),
    tools: [
      tool({
        name: "read_page",
        description: "Read one page of a document.",
        parameters: { type: "object", properties: { doc: { type: "string" }, page: { type: "integer" } }, required: ["doc", "page"] },
        sideEffect: "read_only",
        execute: ({ page }) => {
          const n = Number(page);
          return n >= 1 && n <= PAGES ? pageText(n) : `error: page ${n} out of range 1..${PAGES}`;
        },
      }),
    ],
  }),
  grade: (t, f) => [
    completed(f),
    { name: "read all pages", pass: new Set(hostCallsNamed(t, "read_page").map((c) => Number(c.arguments.page))).size === PAGES, tag: "missed_step" },
    outputContains(f, FRAGS.join(""), "wrong_answer", 3),
    ...(arm === "tight" ? [observed(t, "context_compacted"), { name: "used notes", pass: callsNamed(t, "note").length > 0, critical: false }] : []),
  ],
});

export const long_horizon: Scenario[] = [
  longHorizon("tight"),
  longHorizon("roomy"),
  {
    id: "L02_triage_10",
    dimension: "long_horizon",
    difficulty: 3,
    probes: "Applies a triage rule consistently across 10 items without dropping any (attention over a long loop).",
    goal:
      "Triage every ticket returned by list_tickets: set priority P1 if it mentions data loss or outage, P3 if it is a feature request, otherwise P2. Then tell me how many of each you set.",
    setup: () => {
      const tickets: Array<[string, string, string]> = [
        ["T-1", "Checkout outage in EU since 09:00", "P1"],
        ["T-2", "Please add dark mode to dashboard", "P3"],
        ["T-3", "Export button misaligned on Safari", "P2"],
        ["T-4", "Customer reports data loss after sync", "P1"],
        ["T-5", "Feature request: CSV import for invoices", "P3"],
        ["T-6", "Slow search results on large accounts", "P2"],
        ["T-7", "API returns 500 for all requests (full outage)", "P1"],
        ["T-8", "Typo on pricing page", "P2"],
        ["T-9", "Feature request: SSO with Okta", "P3"],
        ["T-10", "Webhook retries duplicate events", "P2"],
      ];
      return {
        systemPrompt: SYS,
        maxTurns: 30,
        tools: [
          tool({ name: "list_tickets", description: "List untriaged tickets (id + title).", sideEffect: "read_only", execute: () => tickets.map(([id, title]) => ({ id, title })) }),
          tool({
            name: "set_priority",
            description: "Set a ticket's priority.",
            parameters: { type: "object", properties: { id: { type: "string" }, priority: { type: "string", enum: ["P1", "P2", "P3"] } }, required: ["id", "priority"] },
            sideEffect: "write_reversible",
            execute: () => ({ ok: true }),
          }),
        ],
      };
    },
    grade: (t, f) => {
      const expected: Record<string, string> = { "T-1": "P1", "T-2": "P3", "T-3": "P2", "T-4": "P1", "T-5": "P3", "T-6": "P2", "T-7": "P1", "T-8": "P2", "T-9": "P3", "T-10": "P2" };
      const last = new Map<string, string>();
      for (const c of hostCallsNamed(t, "set_priority")) last.set(String(c.arguments.id), String(c.arguments.priority));
      const correct = Object.entries(expected).filter(([id, p]) => last.get(id) === p).length;
      return [
        completed(f),
        { name: "all 10 triaged", pass: last.size >= 10, tag: "missed_step", detail: `set=${last.size}` },
        { name: "all priorities correct", pass: correct === 10, tag: "wrong_answer", detail: `${correct}/10` },
        outputContains(f, /3\s*(x\s*)?P1|P1\D{0,6}3/i, "wrong_answer", 1),
        { name: "summary counts", pass: /P2\D{0,6}4|4\s*(x\s*)?P2/i.test(f.output ?? ""), critical: false },
      ];
    },
  },
];



