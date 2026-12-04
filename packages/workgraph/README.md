# @deepstrike/workgraph

A declarative DAG scheduler for the DeepStrike TypeScript SDK ([`@deepstrike/sdk`](https://www.npmjs.com/package/@deepstrike/sdk)). You describe the work as nodes with dependencies. Each `agent` node is an agent run; each `reduce` node is a plain function over its dependencies' outputs and uses no tokens. The executor runs ready nodes in critical-path order and stores its progress in the agent store, so a graph survives restarts: finished nodes are not run again.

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

The version of this package follows `@deepstrike/sdk`: use the same `0.3.x` line for both.
