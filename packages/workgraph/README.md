# @deepstrike/workgraph

A declarative DAG scheduler for the DeepStrike TypeScript SDK ([`@deepstrike/sdk`](https://www.npmjs.com/package/@deepstrike/sdk)). You describe the work as nodes with dependencies. Each `agent` node is an agent run; each `reduce` node is a plain function over its dependencies' outputs and uses no tokens. The executor schedules ready nodes in critical-path order and saves progress in the agent store. It can reuse completed agent steps when the execution inputs match.

## Install

```sh
npm install @deepstrike/sdk @deepstrike/workgraph
```

## Use

```ts
import { openLocalStorage } from "@deepstrike/sdk";
import { WorkGraphExecutor } from "@deepstrike/workgraph";

const { store, blobStore } = openLocalStorage("./.deepstrike");
const executor = new WorkGraphExecutor({ store, blobStore, provider });

const result = await executor.run({
  graphId: "release-notes",
  maxConcurrent: 2,
  nodes: [
    { id: "backend", kind: "agent", deps: [], prompt: "List the backend changes." },
    { id: "frontend", kind: "agent", deps: [], prompt: "List the frontend changes." },
    { id: "notes", kind: "reduce", deps: ["backend", "frontend"], reducer: (o) => `${o.backend}\n\n${o.frontend}` },
  ],
});
// result.status: "completed" | "suspended" | "failed" | "cancelled"; result.outputs.notes
```

A node whose tool call needs approval suspends the graph (`result.suspendedNodes`). Continue it with `executor.resumeApproval(spec, suspensionId, { approved, responder })`, from the same process or after a restart. `renderMermaid` draws a graph's state, and `validateWorkGraph` checks a spec for missing dependencies and cycles.

## Recovery

A waiting approval retains its group permit. Independent reducers can still
run. The executor validates the original agent, run, pending calls and step
digest, then claims the snapshot revision before executing approved work.
Concurrent approval attempts cannot both claim the same revision. The
executor refuses model-authored snapshots and stops scheduling after group
cancellation.

If a process stops after claiming a revision, an operation may have taken
effect. Inspect the persisted graph and tool journal, reconcile external
effects and choose a fresh graph ID before retrying ambiguous work. Older
snapshots without a step or approval digest cannot automatically authorize
a resume. Keep custom provider model IDs stable and version the graph when
changing a tool implementation without changing its declared contract.

Use the same `0.3.x` version line for this package and `@deepstrike/sdk`.
