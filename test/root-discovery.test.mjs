import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createOAuth } from "../src/oauth.mjs";

test("root discovery routes and the resource challenge use the origin", async () => {
  const auth = createOAuth({ approvalSecret: ["test", "approval", "passphrase"].join(" "), publicUrl: "https://example.test/mcp", route: "/mcp", file: path.join(os.tmpdir(), `oauth-discovery-${process.pid}-missing`) });
  assert.equal(auth.resourceMetadataUrl, "https://example.test/.well-known/oauth-protected-resource/mcp");
  for (const endpoint of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    assert.equal(auth.handles(endpoint), true);
    let response;
    await auth.handle({ method: "GET" }, endpoint, "", { send: (status, body) => { response = { status, body }; } });
    assert.equal(response.status, 200);
    assert.ok(response.body.resource || response.body.issuer);
  }
});
