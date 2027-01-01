import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, MODERN } from "../src/rpc.mjs";
import { serveHttp, newToken } from "../src/http.mjs";

const server = createServer({ tools: [], instructions: "", serverInfo: { name: "test", version: "1" } });

test("supported legacy metadata uses legacy framing", async () => {
  const ping = (version) => server.handle({ jsonrpc: "2.0", id: 1, method: "ping", params: { _meta: { "io.modelcontextprotocol/protocolVersion": version } } });
  const legacy = await ping("2025-11-25");
  assert.deepEqual(legacy.result, {});
  assert.equal((await ping(MODERN)).result.resultType, "complete");
  assert.equal((await ping("2030-01-01")).error.code, -32022);
});

test("preflight succeeds only on MCP and OAuth paths", async (t) => {
  const oauth = { handles: (p) => p === "/mcp/oauth/token", validToken: () => null };
  const running = await serveHttp({ server, adminToken: newToken(), oauth, route: "/mcp" });
  t.after(() => running.close());
  const origin = `http://127.0.0.1:${running.port}`;
  for (const path of ["/mcp", "/mcp/oauth/token"]) {
    const response = await fetch(origin + path, { method: "OPTIONS" });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("access-control-allow-headers"), /authorization/);
  }
  const denied = await fetch(origin + "/mcp", { method: "POST" });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(origin + "/unrelated", { method: "OPTIONS" })).status, 404);
});
