import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createServer } from "../src/rpc.mjs";
import { createOAuth } from "../src/oauth.mjs";
import { serveHttp } from "../src/http.mjs";

const APPROVAL_PHRASE = "test-fixture-phrase-1234";
const REDIRECT = "https://oauth-redirect.googleusercontent.com/r/scope-test";

function makeTools() {
  const called = [];
  const tools = [
    {
      name: "list_repos",
      title: "List repos",
      description: "Read-only tool",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      async run() {
        called.push("list_repos");
        return "repo-a";
      },
    },
    {
      name: "commit_files",
      title: "Commit files",
      description: "Write tool",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false },
      write: true,
      async run() {
        called.push("commit_files");
        return "committed";
      },
    },
    {
      name: "merge_pull_request",
      title: "Merge PR",
      description: "Merge tool",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false, destructiveHint: true },
      write: true,
      merge: true,
      async run() {
        called.push("merge_pull_request");
        return "merged";
      },
    },
  ];
  return { tools, called };
}

async function signIn(baseUrl, route, accessLevel) {
  const regRes = await fetch(`${baseUrl}${route}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: `client-${accessLevel ?? "default"}`,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(regRes.status, 201);
  const { client_id } = await regRes.json();

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  const getUrl = new URL(`${baseUrl}${route}/oauth/authorize`);
  getUrl.searchParams.set("client_id", client_id);
  getUrl.searchParams.set("redirect_uri", REDIRECT);
  getUrl.searchParams.set("response_type", "code");
  getUrl.searchParams.set("code_challenge", challenge);
  getUrl.searchParams.set("code_challenge_method", "S256");
  const pageRes = await fetch(getUrl);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /name="access_level" value="read"/);
  assert.match(pageHtml, /name="access_level" value="write"/);
  assert.match(pageHtml, /name="access_level" value="merge"/);

  const form = new URLSearchParams({
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    approval_secret: APPROVAL_PHRASE,
  });
  if (accessLevel !== undefined) form.set("access_level", accessLevel);
  const postRes = await fetch(`${baseUrl}${route}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert.equal(postRes.status, 302);
  const code = new URL(postRes.headers.get("location")).searchParams.get("code");
  assert.ok(code);

  const tokRes = await fetch(`${baseUrl}${route}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  return { client_id, ...(await tokRes.json()) };
}

async function rpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

test("read, write, and merge OAuth scopes filter tools/list and tools/call, and legacy clients keep merge", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "github-mcp-scopes-"));
  const stateFile = path.join(dir, "oauth.json");
  const { tools, called } = makeTools();
  const server = createServer({
    tools,
    instructions: "test",
    serverInfo: { name: "GitHub", version: "0" },
  });
  const route = "/mcp";
  const oauth = createOAuth({
    approvalSecret: APPROVAL_PHRASE,
    publicUrl: "http://127.0.0.1:0" + route,
    route,
    file: stateFile,
  });
  const listener = await serveHttp({ server, oauth, route });
  const baseUrl = `http://127.0.0.1:${listener.port}`;

  try {
    const readTok = await signIn(baseUrl, route, "read");
    assert.equal(readTok.scope, "read");
    const readList = await rpc(listener.url, readTok.access_token, "tools/list");
    assert.deepEqual(
      readList.result.tools.map((t) => t.name),
      ["list_repos"],
    );
    const readCallWrite = await rpc(listener.url, readTok.access_token, "tools/call", {
      name: "commit_files",
      arguments: {},
    });
    assert.equal(readCallWrite.result.isError, true);
    assert.match(readCallWrite.result.content[0].text, /"read" scope/);
    const readCallMerge = await rpc(listener.url, readTok.access_token, "tools/call", {
      name: "merge_pull_request",
      arguments: {},
    });
    assert.equal(readCallMerge.result.isError, true);
    assert.deepEqual(called, []);

    const writeTok = await signIn(baseUrl, route, "write");
    assert.equal(writeTok.scope, "write");
    const writeList = await rpc(listener.url, writeTok.access_token, "tools/list");
    assert.deepEqual(
      writeList.result.tools.map((t) => t.name),
      ["list_repos", "commit_files"],
    );
    const writeCallWrite = await rpc(listener.url, writeTok.access_token, "tools/call", {
      name: "commit_files",
      arguments: {},
    });
    assert.equal(writeCallWrite.result.isError, false);
    const writeCallMerge = await rpc(listener.url, writeTok.access_token, "tools/call", {
      name: "merge_pull_request",
      arguments: {},
    });
    assert.equal(writeCallMerge.result.isError, true);
    assert.match(writeCallMerge.result.content[0].text, /requires "merge"/);
    assert.deepEqual(called, ["commit_files"]);

    const mergeTok = await signIn(baseUrl, route, "merge");
    assert.equal(mergeTok.scope, "merge");
    const mergeList = await rpc(listener.url, mergeTok.access_token, "tools/list");
    assert.deepEqual(
      mergeList.result.tools.map((t) => t.name),
      ["list_repos", "commit_files", "merge_pull_request"],
    );
    const mergeCall = await rpc(listener.url, mergeTok.access_token, "tools/call", {
      name: "merge_pull_request",
      arguments: {},
    });
    assert.equal(mergeCall.result.isError, false);
    assert.deepEqual(called, ["commit_files", "merge_pull_request"]);

    // Legacy approved client stored with no scope field keeps merge so Gemini does not break.
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    delete raw.clients[mergeTok.client_id].scope;
    fs.writeFileSync(stateFile, JSON.stringify(raw));
    const legacyList = await rpc(listener.url, mergeTok.access_token, "tools/list");
    assert.deepEqual(
      legacyList.result.tools.map((t) => t.name),
      ["list_repos", "commit_files", "merge_pull_request"],
    );
  } finally {
    await listener.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
