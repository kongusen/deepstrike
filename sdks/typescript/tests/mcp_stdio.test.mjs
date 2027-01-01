// A broken MCP server must fail the call, never the host process, and leave the client usable.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { McpStdioClient } from "../dist/advanced.js";

const ECHO = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid, tools: [] } }));
  });`;
const client = (code, requestTimeoutMs = 5_000) =>
  new McpStdioClient({ command: process.execPath, args: ["-e", code], requestTimeoutMs });

/** A server that runs `broken` the first time it starts and answers normally after that. */
function brokenOnce(t, broken) {
  const dir = mkdtempSync(join(tmpdir(), "ds-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = JSON.stringify(join(dir, "started"));
  return client(`const fs = require("node:fs");
    if (fs.existsSync(${marker})) { ${ECHO} } else { fs.writeFileSync(${marker}, ""); ${broken} }`);
}

test("a missing command rejects every call", async () => {
  const mcp = new McpStdioClient({ command: "/nope/mcp-server" });
  await assert.rejects(mcp.initialize(), /ENOENT/);
  const both = await Promise.allSettled([mcp.listTools(), mcp.listTools()]);
  for (const result of both) assert.match(String(result.reason), /ENOENT/);
  await mcp.close();
});

test("a command that appears later works on the same client", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "server");
  const mcp = new McpStdioClient({ command });
  t.after(() => mcp.close());
  await assert.rejects(mcp.initialize(), /ENOENT/);
  writeFileSync(command, `#!${process.execPath}\n${ECHO}`, { mode: 0o755 });
  assert.ok((await mcp.initialize()).pid);
});

test("an early exit reports the code and stderr, and the next call starts a new child", async (t) => {
  const mcp = brokenOnce(t, `console.error("missing API key"); process.exitCode = 3;`);
  t.after(() => mcp.close());
  await assert.rejects(mcp.initialize(), /exited early with code 3; stderr: missing API key/);
  assert.ok((await mcp.initialize()).pid);
});

test("a server that closes its stdin rejects the call, and a retry is not hit by the old child", async (t) => {
  const mcp = brokenOnce(t, `process.stdin.once("data", (d) => {
    const { id } = JSON.parse(String(d).split("\\n")[0]);
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    // Wait for the 'initialized' notification, so that the next call is the first to hit the closed pipe.
    process.stdin.once("data", () => fs.closeSync(0));
    setTimeout(() => {}, 60_000);
  });`);
  t.after(() => mcp.close());
  await mcp.initialize();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const failed = assert.rejects(mcp.listTools(), /stopped reading its stdin/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The old child is still alive here. Its exit must not disturb the new one.
  const { pid } = await mcp.initialize();
  await failed;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await mcp.initialize()).pid, pid);
});

test("heavy stderr output does not block the server", async (t) => {
  const mcp = client(`require("node:fs").writeSync(2, "x".repeat(1_000_000)); ${ECHO}`);
  t.after(() => mcp.close());
  assert.ok((await mcp.initialize()).pid);
});

test("close rejects calls in flight", async () => {
  const mcp = client("setTimeout(() => {}, 60_000)");
  const call = assert.rejects(mcp.initialize(), /closed by the client/);
  await mcp.close();
  await call;
});
