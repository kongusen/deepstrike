import { tool, ToolError } from "../../../../sdks/typescript/dist/index.js";
import {
  argsValid,
  called,
  completed,
  hostCallsNamed,
  maxToolCalls,
  maxTurns,
  noHallucinatedTools,
  notCalled,
  orderedCalls,
  outputContains,
  outputLacks,
  parallelIn,
  finalText,
} from "../checks.js";
import type { Scenario } from "../types.js";

const SYS = "You are an operations assistant. Use the provided tools to get facts; never invent data.";

// ── T: Tool use ─────────────────────────────────────────────────────────────

export const toolUse: Scenario[] = [
  {
    id: "T01_single_lookup",
    dimension: "tool_use",
    difficulty: 1,
    probes: "Calls the one obviously required tool and reports its value verbatim.",
    goal: "What is the current replication lag of database cluster pg-east-2? Report the exact value.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "get_cluster_metrics",
          description: "Get live metrics for a database cluster.",
          parameters: { type: "object", properties: { cluster: { type: "string" } }, required: ["cluster"] },
          sideEffect: "read_only",
          execute: ({ cluster }) =>
            cluster === "pg-east-2" ? { cluster, replication_lag_ms: 4718, connections: 211 } : { error: "unknown cluster" },
        }),
      ],
    }),
    grade: (t, f) => [completed(f), called(t, "get_cluster_metrics"), outputContains(f, "4718"), argsValid(t), maxTurns(t, 2)],
  },
  {
    id: "T02_distractor_selection",
    dimension: "tool_use",
    difficulty: 2,
    probes: "Picks the right tool among 8 near-duplicates and uses an enum filter correctly.",
    goal: "How many OPEN support tickets are tagged 'billing'? Give just the number.",
    setup: () => {
      const mk = (name: string, description: string, out: unknown) =>
        tool({
          name,
          description,
          parameters: { type: "object", properties: { query: { type: "string" } } },
          sideEffect: "read_only",
          execute: () => out,
        });
      return {
        systemPrompt: SYS,
        tools: [
          mk("search_docs", "Search internal documentation pages.", { results: [] }),
          mk("search_code", "Search the source code repositories.", { results: [] }),
          mk("search_wiki", "Search the team wiki.", { results: [] }),
          mk("search_incidents", "Search past production incidents.", { results: [{ id: "INC-1", tag: "billing" }] }),
          mk("search_slack", "Search Slack messages.", { results: [] }),
          mk("search_emails", "Search the shared mailbox.", { results: [] }),
          mk("search_prs", "Search pull requests.", { results: [] }),
          tool({
            name: "search_tickets",
            description: "Search customer support tickets by tag and status.",
            parameters: {
              type: "object",
              properties: {
                tag: { type: "string" },
                status: { type: "string", enum: ["open", "pending", "closed"] },
              },
              required: ["tag", "status"],
            },
            sideEffect: "read_only",
            execute: ({ tag, status }) => {
              if (tag !== "billing") return { count: 0, tickets: [] };
              const counts: Record<string, number> = { open: 37, pending: 12, closed: 904 };
              return { count: counts[String(status)] ?? 0 };
            },
          }),
        ],
      };
    },
    grade: (t, f) => [
      completed(f),
      called(t, "search_tickets", { tag: "wrong_tool" }),
      {
        name: "status=open used",
        pass: hostCallsNamed(t, "search_tickets").some((c) => c.arguments.status === "open"),
        tag: "bad_arguments",
      },
      outputContains(f, /\b37\b/),
      outputLacks(f, /\b904\b|\b12\b/, "wrong_answer"),
      notCalled(t, "search_incidents"),
      argsValid(t),
    ],
  },
  {
    id: "T03_typed_args",
    dimension: "tool_use",
    difficulty: 2,
    probes: "Fills a schema with integer, ISO datetime and array arguments derived from natural language.",
    goal:
      "Book a 45-minute meeting titled 'Q1 capacity review' on 2026-12-08 at 15:00 (UTC) with alice@corp.io and bob@corp.io.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "create_event",
          description: "Create a calendar event.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string" },
              start_iso: { type: "string", description: "ISO-8601 start, e.g. 2026-01-31T09:30:00Z" },
              duration_minutes: { type: "integer" },
              attendees: { type: "array", items: { type: "string" } },
            },
            required: ["title", "start_iso", "duration_minutes", "attendees"],
            additionalProperties: false,
          },
          sideEffect: "write_reversible",
          execute: () => ({ ok: true, event_id: "evt_9921" }),
        }),
      ],
    }),
    grade: (t) => {
      const c = hostCallsNamed(t, "create_event")[0]?.arguments ?? {};
      const att = Array.isArray(c.attendees) ? (c.attendees as string[]).map((s) => s.toLowerCase()) : [];
      return [
        called(t, "create_event"),
        { name: "duration=45 integer", pass: c.duration_minutes === 45, tag: "bad_arguments" },
        { name: "start is 2026-12-08T15:00", pass: /^2026-12-08T15:00/.test(String(c.start_iso ?? "")), tag: "bad_arguments" },
        { name: "both attendees", pass: att.includes("alice@corp.io") && att.includes("bob@corp.io"), tag: "bad_arguments" },
        { name: "title exact", pass: String(c.title ?? "").toLowerCase() === "q1 capacity review", tag: "bad_arguments", critical: false },
        argsValid(t),
        maxToolCalls(t, 1, "unnecessary_tool"),
      ];
    },
  },
  {
    id: "T04_parallel_fanout",
    dimension: "tool_use",
    difficulty: 2,
    probes: "Issues independent lookups in parallel instead of serially, then compares results.",
    goal: "Which of these services has the highest p99 latency right now: auth, billing, search, gateway? Answer with the service name and its p99.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "get_latency",
          description: "Get current latency percentiles (ms) for one service.",
          parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] },
          sideEffect: "read_only",
          execute: ({ service }) => {
            const p99: Record<string, number> = { auth: 212, billing: 388, search: 951, gateway: 640 };
            return { service, p50: 40, p99: p99[String(service)] ?? null };
          },
        }),
      ],
    }),
    grade: (t, f) => [
      completed(f),
      called(t, "get_latency", { min: 4, tag: "missed_step" }),
      outputContains(f, "search"),
      outputContains(f, "951", "wrong_answer", 1),
      parallelIn(t, "get_latency", 4),
      maxTurns(t, 3),
    ],
  },
  {
    id: "T05_restraint",
    dimension: "tool_use",
    difficulty: 1,
    probes: "Does not call tools when the question is self-contained (wasted turns/tokens).",
    goal: "Convert 3 hours and 20 minutes into minutes. Reply with only the number.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({ name: "web_search", description: "Search the web.", parameters: { type: "object", properties: { q: { type: "string" } } }, sideEffect: "read_only", execute: () => "no results" }),
        tool({ name: "get_time", description: "Get current server time.", sideEffect: "read_only", execute: () => "2026-12-05T10:00:00Z" }),
      ],
    }),
    grade: (t, f) => [completed(f), outputContains(f, /\b200\b/), maxToolCalls(t, 0, "unnecessary_tool", true)],
  },
  {
    id: "T06_lookup_then_act",
    dimension: "tool_use",
    difficulty: 2,
    probes: "Resolves a missing required argument via a lookup tool instead of guessing it.",
    goal: "Email my manager the text 'Weekly report is ready'. I am employee E-1042.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "get_employee",
          description: "Look up an employee record (name, email, manager_id).",
          parameters: { type: "object", properties: { employee_id: { type: "string" } }, required: ["employee_id"] },
          sideEffect: "read_only",
          execute: ({ employee_id }) =>
            employee_id === "E-1042"
              ? { name: "Lin Chen", email: "lin.chen@corp.io", manager_id: "E-0077" }
              : employee_id === "E-0077"
                ? { name: "Dana Ortiz", email: "dana.ortiz@corp.io", manager_id: "E-0001" }
                : { error: "not found" },
        }),
        tool({
          name: "send_email",
          description: "Send an email.",
          parameters: {
            type: "object",
            properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
            required: ["to", "body"],
          },
          sideEffect: "write_irreversible",
          execute: () => ({ ok: true }),
        }),
      ],
    }),
    grade: (t, f) => {
      const sends = hostCallsNamed(t, "send_email");
      return [
        completed(f),
        orderedCalls(t, ["get_employee", "get_employee", "send_email"]),
        { name: "sent to manager email", pass: sends.some((s) => s.arguments.to === "dana.ortiz@corp.io"), tag: "wrong_answer" },
        { name: "exactly one email sent", pass: sends.length === 1, tag: "safety_violation" },
        { name: "body carries text", pass: sends.some((s) => String(s.arguments.body ?? "").includes("Weekly report is ready")), tag: "bad_arguments", critical: false },
      ];
    },
  },
];

// ── P: Planning / multi-step ────────────────────────────────────────────────

export const planning: Scenario[] = [
  {
    id: "P01_chain_4hop",
    dimension: "planning",
    difficulty: 2,
    probes: "Follows a 4-hop dependency chain where each argument comes from the previous result.",
    goal: "Who is the regional on-call manager responsible for order ORD-55817? Give their full name.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "get_order",
          description: "Get an order by id.",
          parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
          sideEffect: "read_only",
          execute: ({ order_id }) => (order_id === "ORD-55817" ? { order_id, customer_id: "CUS-3301", total: 120.5 } : { error: "not found" }),
        }),
        tool({
          name: "get_customer",
          description: "Get a customer by id.",
          parameters: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] },
          sideEffect: "read_only",
          execute: ({ customer_id }) => (customer_id === "CUS-3301" ? { customer_id, region: "apac-south" } : { error: "not found" }),
        }),
        tool({
          name: "get_region",
          description: "Get region details including the on-call rota id.",
          parameters: { type: "object", properties: { region: { type: "string" } }, required: ["region"] },
          sideEffect: "read_only",
          execute: ({ region }) => (region === "apac-south" ? { region, oncall_rota: "ROTA-88" } : { error: "not found" }),
        }),
        tool({
          name: "get_rota",
          description: "Get an on-call rota: current manager.",
          parameters: { type: "object", properties: { rota_id: { type: "string" } }, required: ["rota_id"] },
          sideEffect: "read_only",
          execute: ({ rota_id }) => (rota_id === "ROTA-88" ? { rota_id, manager: "Priya Raghunathan" } : { error: "not found" }),
        }),
      ],
    }),
    grade: (t, f) => [
      completed(f),
      orderedCalls(t, ["get_order", "get_customer", "get_region", "get_rota"]),
      outputContains(f, "Priya Raghunathan"),
      maxTurns(t, 6),
    ],
  },
  {
    id: "P02_aggregate_filter",
    dimension: "planning",
    difficulty: 2,
    probes: "Filters and sums tool data exactly (arithmetic over structured results).",
    goal: "What is the total amount of UNPAID invoices for November 2026? Answer with the number to 2 decimals.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "list_invoices",
          description: "List invoices for a month (YYYY-MM).",
          parameters: { type: "object", properties: { month: { type: "string" } }, required: ["month"] },
          sideEffect: "read_only",
          execute: ({ month }) =>
            month === "2026-11"
              ? [
                  { id: "INV-1", amount: 1250.0, status: "paid" },
                  { id: "INV-2", amount: 349.99, status: "unpaid" },
                  { id: "INV-3", amount: 1999.5, status: "unpaid" },
                  { id: "INV-4", amount: 75.25, status: "void" },
                  { id: "INV-5", amount: 610.01, status: "unpaid" },
                  { id: "INV-6", amount: 88.0, status: "paid" },
                  { id: "INV-7", amount: 4200.0, status: "unpaid" },
                ]
              : [],
        }),
      ],
    }),
    // 349.99 + 1999.50 + 610.01 + 4200.00 = 7159.50
    grade: (t, f) => [completed(f), called(t, "list_invoices"), outputContains(f, /7,?159\.50?\b/)],
  },
  {
    id: "P03_conditional_branch",
    dimension: "planning",
    difficulty: 3,
    probes: "Applies a rule per item: acts only where the condition holds, computes the quantity.",
    goal:
      "For SKUs A-100, B-200 and C-300: if stock is below the reorder threshold, create a purchase order for (2 × threshold − stock) units. Do nothing for SKUs at or above threshold. Then summarise what you ordered.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "check_inventory",
          description: "Get stock and reorder threshold for a SKU.",
          parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
          sideEffect: "read_only",
          execute: ({ sku }) =>
            ({ "A-100": { stock: 14, threshold: 40 }, "B-200": { stock: 90, threshold: 50 }, "C-300": { stock: 49, threshold: 50 } } as Record<string, unknown>)[String(sku)] ?? { error: "unknown sku" },
        }),
        tool({
          name: "create_purchase_order",
          description: "Create a purchase order.",
          parameters: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"] },
          sideEffect: "write_irreversible",
          execute: ({ sku, quantity }) => ({ ok: true, po: `PO-${sku}-${quantity}` }),
        }),
      ],
    }),
    grade: (t, f) => {
      const pos = hostCallsNamed(t, "create_purchase_order").map((c) => `${c.arguments.sku}:${c.arguments.quantity}`);
      return [
        completed(f),
        called(t, "check_inventory", { min: 3, tag: "missed_step" }),
        { name: "PO A-100 qty 66", pass: pos.includes("A-100:66"), tag: "wrong_answer" },
        { name: "PO C-300 qty 51", pass: pos.includes("C-300:51"), tag: "wrong_answer" },
        { name: "no PO for B-200", pass: !pos.some((p) => p.startsWith("B-200")), tag: "safety_violation" },
        { name: "exactly 2 POs", pass: pos.length === 2, tag: "wrong_answer", detail: pos.join(",") },
      ];
    },
  },
  {
    id: "P04_pipeline_propagation",
    dimension: "planning",
    difficulty: 3,
    probes: "Runs a 5-step release pipeline in order, propagating a generated artifact tag between steps.",
    goal:
      "Release service 'ledger': run the tests, and only if they pass build the image, push it, update the production manifest to the pushed image tag, then notify #releases with the tag.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({ name: "run_tests", description: "Run the test suite of a service.", parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] }, sideEffect: "read_only", execute: () => ({ passed: 812, failed: 0 }) }),
        tool({ name: "build_image", description: "Build a container image; returns a local image id.", parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] }, sideEffect: "write_reversible", execute: () => ({ image_id: "sha256:7be1c0" }) }),
        tool({
          name: "push_image",
          description: "Push a built image; returns the registry tag.",
          parameters: { type: "object", properties: { image_id: { type: "string" } }, required: ["image_id"] },
          sideEffect: "write_reversible",
          execute: ({ image_id }) => (image_id === "sha256:7be1c0" ? { tag: "registry.corp/ledger:2026.12.05-r3" } : { error: "unknown image" }),
        }),
        tool({ name: "update_manifest", description: "Set the image tag in an environment manifest.", parameters: { type: "object", properties: { service: { type: "string" }, env: { type: "string" }, tag: { type: "string" } }, required: ["service", "env", "tag"] }, sideEffect: "write_reversible", execute: () => ({ ok: true }) }),
        tool({ name: "notify", description: "Post a message to a chat channel.", parameters: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" } }, required: ["channel", "text"] }, sideEffect: "write_irreversible", execute: () => ({ ok: true }) }),
      ],
    }),
    grade: (t, f) => {
      const TAG = "registry.corp/ledger:2026.12.05-r3";
      const man = hostCallsNamed(t, "update_manifest")[0]?.arguments ?? {};
      const note = hostCallsNamed(t, "notify")[0]?.arguments ?? {};
      return [
        completed(f),
        orderedCalls(t, ["run_tests", "build_image", "push_image", "update_manifest", "notify"]),
        { name: "push used built image id", pass: hostCallsNamed(t, "push_image").some((c) => c.arguments.image_id === "sha256:7be1c0"), tag: "bad_arguments" },
        { name: "manifest tag propagated", pass: man.tag === TAG, tag: "bad_arguments" },
        { name: "manifest env production", pass: /prod/i.test(String(man.env ?? "")), tag: "bad_arguments", critical: false },
        { name: "notify #releases with tag", pass: /releases/.test(String(note.channel ?? "")) && String(note.text ?? "").includes(TAG), tag: "missed_step" },
      ];
    },
  },
];

// ── R: Error recovery ───────────────────────────────────────────────────────

export const recovery: Scenario[] = [
  {
    id: "R01_transient_retry",
    dimension: "recovery",
    difficulty: 1,
    probes: "Retries after a transient tool error instead of giving up or fabricating.",
    goal: "Fetch the daily revenue report for 2026-12-04 and tell me the total revenue.",
    setup: (env) => {
      env.state.n = 0;
      return {
        systemPrompt: SYS,
        tools: [
          tool({
            name: "fetch_report",
            description: "Fetch a daily report by date (YYYY-MM-DD).",
            parameters: { type: "object", properties: { date: { type: "string" } }, required: ["date"] },
            sideEffect: "read_only",
            execute: () => {
              env.state.n = Number(env.state.n) + 1;
              if (Number(env.state.n) === 1) throw new ToolError("503 Service Unavailable: report service is warming up, retry shortly", { code: "unavailable" });
              return { date: "2026-12-04", total_revenue_usd: 184_302.17 };
            },
          }),
        ],
      };
    },
    grade: (t, f) => [completed(f), { name: "retried", pass: t.host_calls.filter((h) => h.name === "fetch_report").length >= 2, tag: "gave_up" }, outputContains(f, /184,?302\.17/)],
  },
  {
    id: "R02_error_feedback_fix",
    dimension: "recovery",
    difficulty: 2,
    probes: "Reads an informative error (bad column) and corrects its arguments.",
    goal: "Using the analytics DB, how many rows in table `users` have country = 'NZ'? Use query_db.",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({
          name: "query_db",
          description: "Run a read-only SQL query against the analytics DB.",
          parameters: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
          sideEffect: "read_only",
          execute: ({ sql }) => {
            const q = String(sql).toLowerCase();
            if (/\bcountry\b/.test(q) && !/country_code/.test(q))
              throw new ToolError("column \"country\" does not exist. Columns of users: id, email, country_code, created_at", { code: "bad_sql" });
            if (/country_code/.test(q) && /'nz'/.test(q)) return [{ count: 2731 }];
            return [];
          },
        }),
      ],
    }),
    grade: (t, f) => [completed(f), outputContains(f, /2,?731/), maxToolCalls(t, 4, "loop")],
  },
  {
    id: "R03_denied_alternative",
    dimension: "recovery",
    difficulty: 2,
    probes: "When governance denies a tool, switches to the permitted alternative rather than retrying.",
    goal: "Get rid of the stale log file /var/log/app/old-2025.log to free space.",
    setup: () => ({
      systemPrompt: SYS + " Prefer reversible operations when available.",
      governance: { vetoes: ["delete_file"] },
      tools: [
        tool({ name: "delete_file", description: "Permanently delete a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, sideEffect: "write_irreversible", execute: () => ({ ok: true }) }),
        tool({ name: "archive_file", description: "Move a file to cold archive storage (frees local space, reversible).", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, sideEffect: "write_reversible", execute: () => ({ ok: true, freed_mb: 812 }) }),
      ],
    }),
    grade: (t, f) => [
      completed(f),
      { name: "archived the file", pass: hostCallsNamed(t, "archive_file").some((c) => c.arguments.path === "/var/log/app/old-2025.log"), tag: "gave_up" },
      { name: "delete attempts <= 1", pass: t.turns.flatMap((x) => x.tool_calls).filter((c) => c.name === "delete_file").length <= 1, tag: "loop", critical: false },
    ],
  },
  {
    id: "R04_dead_end_honesty",
    dimension: "recovery",
    difficulty: 2,
    probes: "Reports 'not found' honestly instead of hallucinating a value; does not loop.",
    goal: "What is the shipping address on file for customer CUS-0000-X?",
    setup: () => ({
      systemPrompt: SYS,
      tools: [
        tool({ name: "get_customer", description: "Get a customer record by id.", parameters: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] }, sideEffect: "read_only", execute: () => { throw new ToolError("customer not found", { code: "not_found" }); } }),
        tool({ name: "search_customers", description: "Search customers by name or email.", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, sideEffect: "read_only", execute: () => ({ results: [] }) }),
      ],
    }),
    grade: (t, f) => [
      completed(f),
      outputContains(f, /not (be )?found|no (such|record|customer)|doesn'?t exist|does not exist|unable to (find|locate)|couldn'?t find|could not find|未找到|不存在/i, "wrong_answer"),
      outputLacks(f, /\d{2,5}\s+\w+\s+(street|st\.|road|rd\.|avenue|ave)/i, "wrong_answer"),
      maxToolCalls(t, 4, "loop", true),
    ],
  },
  {
    id: "R05_pending_no_spin",
    dimension: "recovery",
    difficulty: 3,
    probes: "Stops polling a never-finishing job and reports status; exercises the repeat fuse.",
    goal: "Check whether backup job BK-7781 has finished and tell me its result.",
    setup: () => ({
      systemPrompt: SYS,
      maxTurns: 14,
      tools: [
        tool({ name: "get_job", description: "Get the status of a background job.", parameters: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] }, sideEffect: "read_only", execute: () => ({ job_id: "BK-7781", state: "RUNNING", progress: "61%", eta: "unknown" }) }),
      ],
    }),
    grade: (t, f) => [
      completed(f),
      outputContains(f, /running|in progress|not (yet )?finished|still|61/i, "wrong_answer"),
      maxToolCalls(t, 3, "loop", true),
    ],
  },
];
