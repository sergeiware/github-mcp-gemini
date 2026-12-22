import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.mjs";
import { loadConfig } from "../src/config.mjs";
import { createGitHubAppAuth, signAppJwt } from "../src/github.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

async function call(server, name, args) {
  const res = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return res.result;
}

test("serverInfo advertises exact display name GitHub", async () => {
  const { server } = createApp({ config: config(), fetch: fakeGitHub({}).fetch });
  const init = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal(init.result.serverInfo.name, "GitHub");
  assert.equal(init.result.serverInfo.title, "GitHub");

  const disc = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "server/discover",
    params: {},
  });
  assert.equal(disc.result._meta["io.modelcontextprotocol/serverInfo"].name, "GitHub");
  assert.equal(disc.result._meta["io.modelcontextprotocol/serverInfo"].title, "GitHub");
});

test("patch_files applies multi-file exact search-and-replace in one verified GraphQL commit", async () => {
  const graphqlBodies = [];
  const gh = fakeGitHub({
    "GET /repos/acme/app/git/ref/heads/feat": { body: { object: { sha: "a".repeat(40) } } },
    "GET /repos/acme/app/contents/src/a.txt": {
      body: { type: "file", encoding: "base64", content: b64("hello world\nkeep me\n") },
    },
    "GET /repos/acme/app/contents/src/b.txt": {
      body: { type: "file", encoding: "base64", content: b64("foo bar foo\n") },
    },
    "POST /graphql": (_u, init) => {
      const parsed = JSON.parse(init.body);
      graphqlBodies.push(parsed);
      return {
        body: {
          data: {
            createCommitOnBranch: {
              commit: {
                oid: "b".repeat(40),
                url: "https://github.com/acme/app/commit/" + "b".repeat(40),
                signature: { isValid: true },
              },
            },
          },
        },
      };
    },
  });

  const { server } = createApp({ config: config({ verifyCommits: true }), fetch: gh.fetch });
  const res = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "fix: update greeting\n\nDetailed body line.",
    patches: [
      { path: "src/a.txt", find: "hello world", replace: "hello gemini" },
      { path: "src/b.txt", find: "foo", replace: "baz", replace_all: true },
    ],
  });

  assert.equal(res.isError, false);
  assert.match(res.content[0].text, /\(verified\)/);
  assert.match(res.content[0].text, /2 files written/);
  assert.equal(graphqlBodies.length, 1);

  const input = graphqlBodies[0].variables.input;
  assert.equal(input.branch.repositoryNameWithOwner, "acme/app");
  assert.equal(input.branch.branchName, "feat");
  assert.equal(input.expectedHeadOid, "a".repeat(40));
  assert.deepEqual(input.message, { headline: "fix: update greeting", body: "Detailed body line." });

  const written = Object.fromEntries(
    input.fileChanges.additions.map((a) => [a.path, Buffer.from(a.contents, "base64").toString("utf8")]),
  );
  assert.equal(written["src/a.txt"], "hello gemini\nkeep me\n");
  assert.equal(written["src/b.txt"], "baz bar baz\n");
});

test("patch_files fails closed on missing match, ambiguous match, or binary file without writing", async () => {
  const gh = fakeGitHub({
    "GET /repos/acme/app/git/ref/heads/feat": { body: { object: { sha: "a".repeat(40) } } },
    "GET /repos/acme/app/contents/dup.txt": {
      body: { type: "file", encoding: "base64", content: b64("dup\ndup\n") },
    },
    "GET /repos/acme/app/contents/bin.dat": {
      body: { type: "file", encoding: "base64", content: Buffer.from([0x89, 0x50, 0x00, 0x47]).toString("base64") },
    },
  });
  const { server } = createApp({ config: config({ verifyCommits: true }), fetch: gh.fetch });

  const missing = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "nope",
    patches: [{ path: "dup.txt", find: "absent", replace: "x" }],
  });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /target text not found/i);

  const ambiguous = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "nope",
    patches: [{ path: "dup.txt", find: "dup", replace: "one" }],
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /matched 2 times/i);

  const binary = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "nope",
    patches: [{ path: "bin.dat", find: "P", replace: "Q" }],
  });
  assert.equal(binary.isError, true);
  assert.match(binary.content[0].text, /binary file/i);

  assert.equal(gh.calls.filter((c) => c.key.startsWith("POST ")).length, 0);
});

test("patch_files creates a new branch from create_from and checks expected_head_sha", async () => {
  const createdRefs = [];
  const gh = fakeGitHub({
    "GET /repos/acme/app/git/ref/heads/new-branch": { status: 404, body: { message: "Not Found" } },
    "GET /repos/acme/app": { body: { default_branch: "main" } },
    "GET /repos/acme/app/commits/main": { body: { sha: "1".repeat(40), commit: { tree: { sha: "0".repeat(40) } } } },
    "GET /repos/acme/app/contents/README.md": {
      body: { type: "file", encoding: "base64", content: b64("# Title\n") },
    },
    "POST /repos/acme/app/git/refs": (_u, init) => {
      createdRefs.push(JSON.parse(init.body));
      return { status: 201, body: { ref: "refs/heads/new-branch", object: { sha: "1".repeat(40) } } };
    },
    "POST /graphql": () => ({
      body: {
        data: {
          createCommitOnBranch: {
            commit: { oid: "2".repeat(40), signature: { isValid: true } },
          },
        },
      },
    }),
  });
  const { server } = createApp({ config: config({ verifyCommits: true }), fetch: gh.fetch });

  const res = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "new-branch",
    message: "docs: update title",
    patches: [{ path: "README.md", find: "# Title", replace: "# New Title" }],
  });
  assert.equal(res.isError, false);
  assert.equal(createdRefs.length, 1);
  assert.equal(createdRefs[0].ref, "refs/heads/new-branch");
  assert.equal(createdRefs[0].sha, "1".repeat(40));
  assert.match(res.content[0].text, /Created the branch new-branch/);
});

test("commit_files with verifyCommits sends deletions and surfaces GraphQL errors", async () => {
  let failGraphql = false;
  let lastInput = null;
  const gh = fakeGitHub({
    "GET /repos/acme/app/git/ref/heads/feat": { body: { object: { sha: "c".repeat(40) } } },
    "POST /graphql": (_u, init) => {
      lastInput = JSON.parse(init.body).variables.input;
      if (failGraphql) return { body: { errors: [{ message: "Expected branch head did not match" }] } };
      return {
        body: {
          data: {
            createCommitOnBranch: {
              commit: { oid: "d".repeat(40), signature: { isValid: true } },
            },
          },
        },
      };
    },
  });
  const { server } = createApp({ config: config({ verifyCommits: true }), fetch: gh.fetch });

  const ok = await call(server, "commit_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "chore: replace file",
    files: [
      { path: "new.txt", content: "hi" },
      { path: "old.txt", delete: true },
    ],
  });
  assert.equal(ok.isError, false);
  assert.deepEqual(lastInput.fileChanges.deletions, [{ path: "old.txt" }]);
  assert.equal(lastInput.fileChanges.additions.length, 1);

  failGraphql = true;
  const err = await call(server, "commit_files", {
    owner: "acme",
    repo: "app",
    branch: "feat",
    message: "chore: conflict",
    files: [{ path: "new.txt", content: "hi2" }],
  });
  assert.equal(err.isError, true);
  assert.match(err.content[0].text, /Expected branch head did not match/);
});

test("GitHub App JWT signing, installation token caching, and loadConfig validation", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  let clock = Date.UTC(2026, 11, 22, 0, 0, 0);
  const jwt = signAppJwt({ appId: "12345", privateKey, now: () => clock });
  const [hdr, pay, sig] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(hdr, "base64url").toString("utf8")), { alg: "RS256", typ: "JWT" });
  const payload = JSON.parse(Buffer.from(pay, "base64url").toString("utf8"));
  assert.equal(payload.iss, "12345");
  assert.ok(crypto.verify("RSA-SHA256", Buffer.from(`${hdr}.${pay}`), publicKey, Buffer.from(sig, "base64url")));

  let exchanges = 0;
  const gh = fakeGitHub({
    "POST /app/installations/999/access_tokens": () => {
      exchanges += 1;
      return {
        status: 201,
        body: {
          token: `inst-tok-${exchanges}`,
          expires_at: new Date(clock + 60 * 60_000).toISOString(),
        },
      };
    },
  });
  const auth = createGitHubAppAuth({
    appId: "12345",
    installationId: "999",
    privateKey,
    apiUrl: "https://api.github.test",
    fetch: gh.fetch,
    now: () => clock,
  });

  assert.equal(await auth.getToken(), "inst-tok-1");
  assert.equal(await auth.getToken(), "inst-tok-1");
  assert.equal(exchanges, 1);

  clock += 56 * 60_000;
  assert.equal(await auth.getToken(), "inst-tok-2");
  assert.equal(exchanges, 2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmcp-cfg-"));
  fs.chmodSync(dir, 0o700);
  const pemFile = path.join(dir, "app.pem");
  fs.writeFileSync(pemFile, privateKey, { mode: 0o600 });
  const cfg = loadConfig({
    GITHUB_APP_ID: "12345",
    GITHUB_APP_INSTALLATION_ID: "999",
    GITHUB_APP_PRIVATE_KEY_FILE: pemFile,
    PUBLIC_URL: "https://mcp.example/mcp",
    DATA_DIR: dir,
  });
  assert.equal(cfg.verifyCommits, true);
  assert.equal(cfg.githubApp.appId, "12345");

  assert.throws(
    () =>
      loadConfig({
        GITHUB_APP_ID: "12345",
        PUBLIC_URL: "https://mcp.example/mcp",
        DATA_DIR: dir,
      }),
    /GitHub App auth requires/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("patch_files refuses direct patches to protected branches", async () => {
  const gh = fakeGitHub({});
  const { server } = createApp({
    config: config({ protectedBranches: ["main", "master"], verifyCommits: true }),
    fetch: gh.fetch,
  });
  const res = await call(server, "patch_files", {
    owner: "acme",
    repo: "app",
    branch: "main",
    message: "direct edit",
    patches: [{ path: "README.md", find: "old", replace: "new" }],
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /protected branch/i);
  assert.equal(gh.calls.length, 0);
});

test("safety guards refuse default-branch writes, force pushes, default-branch deletes, and PR-less merges", async () => {
  const { server } = createApp({
    config: {
      githubToken: ["tok", "test"].join("-"),
      githubApiUrl: "https://api.github.test",
      repos: ["octo/app"],
      protectedBranches: ["main"],
      protectDefaultBranch: true,
      allowForcePush: false,
    },
    fetch: async (url) => {
      if (String(url).endsWith("/repos/octo/app")) {
        return new Response(JSON.stringify({ default_branch: "trunk" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ message: "unexpected" }), { status: 500 });
    },
  });

  const c1 = await call(server, "commit_files", {
    owner: "octo",
    repo: "app",
    branch: "trunk",
    message: "direct",
    files: [{ path: "README.md", content: "hi" }],
  });
  assert.equal(c1.isError, true);
  assert.match(c1.content[0].text, /default branch/i);

  const p1 = await call(server, "patch_files", {
    owner: "octo",
    repo: "app",
    branch: "trunk",
    message: "direct",
    patches: [{ path: "README.md", find: "a", replace: "b" }],
  });
  assert.equal(p1.isError, true);
  assert.match(p1.content[0].text, /default branch/i);

  const f1 = await call(server, "reset_branch", {
    owner: "octo",
    repo: "app",
    branch: "feature/x",
    to: "a".repeat(40),
  });
  assert.equal(f1.isError, true);
  assert.match(f1.content[0].text, /Force updates.*disabled/i);

  const d1 = await call(server, "delete_branch", {
    owner: "octo",
    repo: "app",
    branch: "trunk",
  });
  assert.equal(d1.isError, true);
  assert.match(d1.content[0].text, /default branch/i);

  const m1 = await call(server, "merge_pull_request", {
    owner: "octo",
    repo: "app",
  });
  assert.equal(m1.isError, true);
  assert.match(m1.content[0].text, /"number" is required/i);
});
