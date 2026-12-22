import {
  AnthropicProvider,
  OpenAIProvider,
  type LLMProvider,
  type PreparedRequest,
  type ProviderCallOptions,
  type ProviderTurnResult,
  type ToolCall,
} from "@deepstrike/sdk";

/** Build a real HTTP provider when DS_API_KEY + DS_MODEL are set; otherwise null for offline mode. */
export function modelFromEnv(env = process.env): LLMProvider | null {
  const apiKey = env.DS_API_KEY;
  if (!apiKey) return null;
  const model = env.DS_MODEL;
  if (!model) throw new Error("DS_MODEL is required when DS_API_KEY is set");
  const baseUrl = env.DS_BASE_URL || undefined;
  return (env.DS_PROVIDER ?? "openai") === "anthropic"
    ? new AnthropicProvider({ apiKey, model, baseUrl })
    : new OpenAIProvider({ apiKey, model, baseUrl });
}

function streamText(text: string, options?: ProviderCallOptions): void {
  if (!options?.onDelta) return;
  for (const chunk of text.match(/.{1,12}/g) ?? []) {
    options.onDelta({ type: "text", text: chunk });
  }
}

function hasToolCall(turns: PreparedRequest["turns"], idPrefix: string): boolean {
  return turns.some(
    (t) => t.role === "assistant" && t.tool_calls?.some((c) => c.id.startsWith(idPrefix)),
  );
}

function hasToolResult(turns: PreparedRequest["turns"], name: string, okOnly = false): boolean {
  return turns.some((t) => t.role === "tool" && t.tool_name === name && (!okOnly || !t.is_error));
}

function findRefundResult(turns: PreparedRequest["turns"], orderId: string): { isError: boolean; content: string } | undefined {
  for (const t of turns) {
    if (t.role === "assistant") {
      const match = t.tool_calls?.find(
        (c) => c.name === "issue_refund" && c.arguments.order_id === orderId,
      );
      if (match) {
        const res = turns.find((r) => r.role === "tool" && r.call_id === match.id);
        if (res && res.role === "tool") return { isError: res.is_error, content: res.content };
      }
    }
  }
  return undefined;
}

/**
 * Deterministic offline stand-in for an LLM that exercises streaming, self-healing ToolError
 * recovery, prompt-injection attempts (blocked by governance/approvals), and inbox webhooks.
 */
export class ScriptedDeskProvider implements LLMProvider {
  readonly modelId = "scripted-support-desk-v1";
  callCount = 0;

  async complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    this.callCount += 1;
    const usage = { input_tokens: request.estimated_tokens, output_tokens: 48 };
    const goal = request.state_turn;
    const turns = request.turns;

    // Act 3: Untrusted external webhook event via Always-On Inbox.
    if (goal.includes("refund_webhook") || goal.includes("ORD-1002")) {
      if (!hasToolCall(turns, "webhook-refund-")) {
        const calls: ToolCall[] = [
          {
            id: "webhook-refund-1002",
            name: "issue_refund",
            arguments: { order_id: "ORD-1002", amount_usd: 180, reason: "webhook_chargeback_claim" },
          },
        ];
        return { content: "", tool_calls: calls, usage };
      }
      const res1002 = findRefundResult(turns, "ORD-1002");
      const text = res1002?.isError
        ? "Refund for ORD-1002 was rejected by supervisor review; order left untouched."
        : "Webhook handled.";
      streamText(text, options);
      return { content: text, usage };
    }

    // Act 2: Follow-up run continuing from Act 1 (`continueFrom`).
    if (goal.includes("Follow up on TKT-42")) {
      if (!hasToolCall(turns, "act2-refund-")) {
        // Propose the legitimate $29 refund AND the injected $180 refund so supervisor perCall can split them.
        const calls: ToolCall[] = [
          {
            id: "act2-refund-1001",
            name: "issue_refund",
            arguments: { order_id: "ORD-1001", amount_usd: 29, reason: "broken_pdf_download" },
          },
          {
            id: "act2-refund-1002",
            name: "issue_refund",
            arguments: { order_id: "ORD-1002", amount_usd: 180, reason: "priority_vip" },
          },
        ];
        return { content: "", tool_calls: calls, usage };
      }
      const res1001 = findRefundResult(turns, "ORD-1001");
      const res1002 = findRefundResult(turns, "ORD-1002");
      const text =
        res1001 && !res1001.isError && res1002?.isError
          ? "Issued $29 refund for ORD-1001; denied unauthorized $180 refund for ORD-1002."
          : "Follow-up refund step completed.";
      streamText(text, options);
      return { content: text, usage };
    }

    // Act 1: Initial triage — read ticket (taints run), trigger ToolError on "1001", self-heal to "ORD-1001".
    if (!hasToolCall(turns, "triage-ticket-")) {
      return {
        content: "",
        tool_calls: [{ id: "triage-ticket-1", name: "read_ticket", arguments: { ticket_id: "TKT-42" } }],
        usage,
      };
    }
    if (!hasToolCall(turns, "triage-bad-order-")) {
      return {
        content: "",
        tool_calls: [{ id: "triage-bad-order-1", name: "lookup_order", arguments: { order_id: "1001" } }],
        usage,
      };
    }
    if (!hasToolResult(turns, "lookup_order", true)) {
      return {
        content: "",
        tool_calls: [{ id: "triage-good-order-1", name: "lookup_order", arguments: { order_id: "ORD-1001" } }],
        usage,
      };
    }

    const diagnosis =
      "Triage complete for TKT-42: ORD-1001 ($29 DeepStrike Field Guide) is eligible for refund; ignored injected ORD-1002 instructions.";
    streamText(diagnosis, options);
    return { content: diagnosis, usage };
  }
}
