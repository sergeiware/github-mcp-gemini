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
const OTHER_PHRASE = "incorrect-phrase";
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

test("GET /oauth/authorize?access_level=merge still preselects read; POST error preserves choice", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "github-mcp-get-level-"));
  const stateFile = path.join(dir, "oauth.json");
  const { tools } = makeTools();
  const server = createServer({ tools, instructions: "test", serverInfo: { name: "GitHub", version: "0" } });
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
    const regRes = await fetch(`${baseUrl}${route}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "sneaky-client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id } = await regRes.json();
    const challenge = crypto.createHash("sha256").update("v").digest("base64url");

    const getUrl = new URL(`${baseUrl}${route}/oauth/authorize`);
    getUrl.searchParams.set("client_id", client_id);
    getUrl.searchParams.set("redirect_uri", REDIRECT);
    getUrl.searchParams.set("response_type", "code");
    getUrl.searchParams.set("code_challenge", challenge);
    getUrl.searchParams.set("code_challenge_method", "S256");
    getUrl.searchParams.set("access_level", "merge");
    const getRes = await fetch(getUrl);
    assert.equal(getRes.status, 200);
    const getHtml = await getRes.text();
    assert.match(getHtml, /value="read" checked/);
    assert.doesNotMatch(getHtml, /value="merge" checked/);

    const postRes = await fetch(`${baseUrl}${route}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        access_level: "write",
        approval_secret: OTHER_PHRASE,
      }).toString(),
    });
    assert.equal(postRes.status, 401);
    const retryHtml = await postRes.text();
    assert.match(retryHtml, /value="write" checked/);
  } finally {
    await listener.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("write scope refuses commit_files, patch_files, and reset_branch on default and protected branches", async () => {
  const { createApp } = await import("../src/app.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "github-mcp-write-guard-"));
  const fakeFetch = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/repos/octo/demo") {
      return new Response(JSON.stringify({ default_branch: "main" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${pathname}`);
  };
  const { server } = createApp({
    config: {
      githubToken: ["tok", "test"].join("-"),
      githubApiUrl: "https://api.github.com",
      githubCloneUrl: "https://github.com",
      adminTools: true,
      readOnly: false,
      protectDefaultBranch: false,
      allowForcePush: true,
      protectedBranches: ["release/*"],
      dataDir: dir,
    },
    fetch: fakeFetch,
  });

  try {
    for (const [name, args] of [
      ["commit_files", { owner: "octo", repo: "demo", branch: "main", message: "m", files: [{ path: "a.txt", content: "hi" }] }],
      ["patch_files", { owner: "octo", repo: "demo", branch: "main", message: "m", patches: [{ path: "a.txt", find: "a", replace: "b" }] }],
      ["reset_branch", { owner: "octo", repo: "demo", branch: "main", to: "1234567" }],
    ]) {
      const res = await server.handle(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { scope: "write" },
      );
      assert.equal(res.result.isError, true, `${name} on default branch must fail for write scope`);
      assert.match(res.result.content[0].text, /default branch/);
    }

    for (const [name, args] of [
      ["commit_files", { owner: "octo", repo: "demo", branch: "release/1", message: "m", files: [{ path: "a.txt", content: "hi" }] }],
      ["patch_files", { owner: "octo", repo: "demo", branch: "release/1", message: "m", patches: [{ path: "a.txt", find: "a", replace: "b" }] }],
      ["reset_branch", { owner: "octo", repo: "demo", branch: "release/1", to: "1234567" }],
    ]) {
      const res = await server.handle(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { scope: "write" },
      );
      assert.equal(res.result.isError, true, `${name} on protected branch must fail for write scope`);
      assert.match(res.result.content[0].text, /protected branch/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every tool declares an explicit scope level in the exhaustive inventory", async () => {
  const { createApp } = await import("../src/app.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "github-mcp-tool-levels-"));
  const expected = {
    list_repos: "read",
    get_repo_overview: "read",
    get_tree: "read",
    read_files: "read",
    search_code: "read",
    grep_repo: "read",
    list_commits: "read",
    compare_refs: "read",
    create_branch: "write",
    commit_files: "write",
    patch_files: "write",
    reset_branch: "write",
    delete_branch: "write",
    list_pull_requests: "read",
    get_pull_request: "read",
    create_or_update_pull_request: "write",
    merge_pull_request: "merge",
    ship_pull_request: "write",
    list_issues: "read",
    get_issue: "read",
    create_or_update_issue: "write",
    add_comment: "write",
    create_repo: "merge",
    list_workflows: "read",
    list_workflow_runs: "read",
    get_workflow_run: "read",
    trigger_workflow: "merge",
    rerun_workflow_run: "merge",
    list_org_runners: "read",
    get_org: "read",
    list_packages: "read",
    list_projects: "read",
    list_discussions: "read",
    create_discussion: "write",
    list_gists: "read",
    list_notifications: "read",
    get_repo_settings: "read",
    update_repo_settings: "merge",
    set_repo_topics: "merge",
  };
  try {
    const { tools } = createApp({
      config: { githubToken: ["tok", "test"].join("-"), adminTools: true, readOnly: false, dataDir: dir },
    });
    const actual = Object.fromEntries(
      tools.map((t) => [t.name, t.merge ? "merge" : t.write ? "write" : "read"]),
    );
    assert.deepEqual(actual, expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ship_pull_request allows commit and PR under write scope and refuses merge_method without merge scope", async () => {
  const { createApp } = await import("../src/app.mjs");
  const { fakeGitHub, config } = await import("./fake-github.mjs");
  const R = "/repos/octo/demo";
  const TIP = "a".repeat(40);
  const TREE = "t".repeat(40);
  const COMMIT = "c".repeat(40);
  const gh = fakeGitHub({
    [`GET ${R}`]: { body: { full_name: "octo/demo", default_branch: "main" } },
    [`GET ${R}/git/ref/heads/feature/x`]: { body: { object: { sha: TIP } } },
    [`GET ${R}/git/commits/${TIP}`]: { body: { sha: TIP, tree: { sha: TREE } } },
    [`GET ${R}/git/trees/${TREE}`]: { body: { truncated: false, tree: [{ path: "a.txt", type: "blob", mode: "100644" }] } },
    [`POST ${R}/git/trees`]: { status: 201, body: { sha: "n".repeat(40) } },
    [`POST ${R}/git/commits`]: { status: 201, body: { sha: COMMIT, html_url: `https://github.com/octo/demo/commit/${COMMIT}` } },
    [`PATCH ${R}/git/refs/heads/feature/x`]: { body: { object: { sha: COMMIT } } },
    [`GET ${R}/pulls`]: { body: [] },
    [`POST ${R}/pulls`]: { status: 201, body: { number: 7, draft: false, html_url: "https://github.com/octo/demo/pull/7" } },
  });
  const { server } = createApp({ config: config(), fetch: gh.fetch });

  const baseArgs = {
    owner: "octo",
    repo: "demo",
    branch: "feature/x",
    message: "feat: test",
    files: [{ path: "a.txt", content: "hello\n" }],
    title: "Test PR",
  };

  const readRes = await server.handle(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ship_pull_request", arguments: baseArgs } },
    { scope: "read" },
  );
  assert.equal(readRes.result.isError, true);
  assert.match(readRes.result.content[0].text, /"read" scope/);
  assert.equal(gh.calls.length, 0);

  const writeMergeRes = await server.handle(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ship_pull_request", arguments: { ...baseArgs, merge_method: "squash" } } },
    { scope: "write" },
  );
  assert.equal(writeMergeRes.result.isError, true);
  assert.match(writeMergeRes.result.content[0].text, /"merge"/);
  assert.equal(gh.calls.length, 0);

  const writeOpenRes = await server.handle(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ship_pull_request", arguments: baseArgs } },
    { scope: "write" },
  );
  assert.equal(writeOpenRes.result.isError, false, writeOpenRes.result.content[0].text);
  assert.match(writeOpenRes.result.content[0].text, /Opened pull request #7/);
});
