// The connector shows the GitHub mark: in serverInfo and as the host favicon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.mjs";
import { serveHttp } from "../src/http.mjs";
import { createWebHandler } from "../src/web.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const { server } = createApp({ config: config(), fetch: fakeGitHub({}).fetch });

test("initialize names an icon", async () => {
  const answer = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  assert.match(answer.result.serverInfo.icons[0].src, /^data:image\/png;base64,/);
});

test("the HTTP server gives the favicon with no token, and nothing else", async () => {
  const listener = await serveHttp({ server, adminToken: "x".repeat(40), route: "/mcp" });
  const origin = new URL(listener.url).origin;
  try {
    const r = await fetch(`${origin}/favicon.ico`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.equal((await r.arrayBuffer()).byteLength > 100, true);
    assert.equal((await fetch(listener.url)).status, 401);
  } finally {
    await listener.close();
  }
});

test("the serverless handler gives the favicon, also through the rewrite", async () => {
  const handle = createWebHandler({ server, verifyToken: async () => null, resource: "https://gh.example.app/api/mcp", authServer: "https://auth.example.app", scope: "github" });
  for (const u of ["https://gh.example.app/favicon.ico", "https://gh.example.app/api/mcp?op=favicon"]) {
    const r = await handle(new Request(u));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/png");
  }
});
