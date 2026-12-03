import type { PreparedRequest, TurnMessage } from "../../../sdks/typescript/dist/index.js";

export interface ProtocolConfounderReport {
  clean: boolean;
  duplicate_tool_call_ids: number;
  text_tool_call_leaks: number;
  missing_tool_results: number;
  details: string[];
}

const TEXT_TOOL_LEAK_RE = /<(?:tool_call|function_call|invoke)\b|\[TOOL_CALL\]/i;

/** Check recorded provider requests / transcript turns for DEC-13 protocol confounders. */
export function checkProtocolConfounders(
  turnsList: TurnMessage[][],
  requests: PreparedRequest[] = [],
): ProtocolConfounderReport {
  let dupIds = 0;
  let textLeaks = 0;
  let missingResults = 0;
  const details: string[] = [];

  const sequences: TurnMessage[][] = [
    ...turnsList,
    ...requests.map((r) => r.turns),
  ];

  for (let seqIdx = 0; seqIdx < sequences.length; seqIdx++) {
    const turns = sequences[seqIdx];
    const seenCallIds = new Set<string>();
    const expectedToolCallIds = new Set<string>();
    const answeredCallIds = new Set<string>();

    for (const msg of turns) {
      if (msg.role === "assistant") {
        if (msg.content && TEXT_TOOL_LEAK_RE.test(msg.content)) {
          textLeaks += 1;
          details.push(`seq[${seqIdx}]: leaked tool call markup in assistant text`);
        }
        for (const tc of msg.tool_calls ?? []) {
          if (seenCallIds.has(tc.id)) {
            dupIds += 1;
            details.push(`seq[${seqIdx}]: duplicate tool_call_id '${tc.id}'`);
          }
          seenCallIds.add(tc.id);
          expectedToolCallIds.add(tc.id);
        }
      } else if (msg.role === "tool") {
        answeredCallIds.add(msg.call_id);
      }
    }

    for (const cid of expectedToolCallIds) {
      if (!answeredCallIds.has(cid)) {
        missingResults += 1;
        details.push(`seq[${seqIdx}]: missing tool result for call_id '${cid}'`);
      }
    }
  }

  return {
    clean: dupIds === 0 && textLeaks === 0 && missingResults === 0,
    duplicate_tool_call_ids: dupIds,
    text_tool_call_leaks: textLeaks,
    missing_tool_results: missingResults,
    details,
  };
}
