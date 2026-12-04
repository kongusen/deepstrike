// Release smoke test for the packed @deepstrike/store-postgres and @deepstrike/workgraph: copy it
// into a directory where they are installed next to the packed SDK and one platform package, and
// run it there. It checks that each package resolves @deepstrike/sdk by name and ships its files.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalStorage, ReplayProvider } from "@deepstrike/sdk";
import { getPgInitSql, MemoryS3Client, S3BlobStore } from "@deepstrike/store-postgres";
import { WorkGraphExecutor } from "@deepstrike/workgraph";

// store-postgres: the schema file ships with the package, and the S3 blob store round-trips.
if (!/create table/i.test(getPgInitSql())) throw new Error("schema/001_init.sql is missing or empty");
const blobs = new S3BlobStore({ client: new MemoryS3Client(), bucket: "smoke" });
const put = await blobs.put("smoke", Buffer.from("hello blob"));
const page = await blobs.readRange(put.blob_ref, 0, 64);
if (page.content.toString() !== "hello blob") throw new Error("S3BlobStore did not round-trip");

// workgraph: a two-node graph runs through the SDK's driver on a file-backed store.
const { store, blobStore } = openLocalStorage(mkdtempSync(join(tmpdir(), "ds-smoke-pkgs-")));
const provider = new ReplayProvider([{ content: "PLAN", tool_calls: [] }]);
const result = await new WorkGraphExecutor({ store, blobStore, provider }).run({
  graphId: "smoke",
  nodes: [
    { id: "plan", kind: "agent", deps: [], prompt: "Plan." },
    { id: "done", kind: "reduce", deps: ["plan"], reducer: (outs) => `DONE(${outs.plan})` },
  ],
});
if (result.status !== "completed" || result.outputs.done !== "DONE(PLAN)") {
  throw new Error(`unexpected workgraph result: ${JSON.stringify(result.outputs)} (${result.status})`);
}
console.log("@deepstrike/store-postgres and @deepstrike/workgraph smoke test passed");
