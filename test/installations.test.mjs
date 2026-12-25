// Tests for a server that uses one GitHub App on each of several accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createApp } from "../src/app.mjs";
import { loadConfig } from "../src/config.mjs";
import { fakeGitHub } from "./fake-github.mjs";

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const SHA = "a".repeat(40);
const json = (body, status = 200) => ({ status, body });
const env = {
  PUBLIC_URL: "https://mcp.test/mcp",
  APPROVAL_SECRET: "test",
  GITHUB_API_URL: "https://api.github.test",
  GITHUB_APP_ID: "1",
  GITHUB_APP_INSTALLATION_ID: "10",
  GITHUB_APP_PRIVATE_KEY: privateKey,
  GITHUB_APP_2_ID: "2",
  GITHUB_APP_2_INSTALLATION_ID: "20",
  GITHUB_APP_2_PRIVATE_KEY: privateKey,
};

// Each token sees only the repositories of its own account.
function setup(extra = {}) {
  const only = (token, answer) => (u, init) =>
    init.headers.authorization === `Bearer ${token}` ? (typeof answer === "function" ? answer(u, init) : answer) : json({ message: "Not Found" }, 404);
  const row = (full_name, pushed_at) => ({ full_name, private: true, default_branch: "main", pushed_at });
  const gh = fakeGitHub({
    "GET /app/installations/10": json({ account: { login: "acme-org" } }),
    "GET /app/installations/20": json({ account: { login: "Alice" } }),
    "POST /app/installations/10/access_tokens": json({ token: "org", expires_at: "2099-01-01T00:00:00Z" }, 201),
    "POST /app/installations/20/access_tokens": json({ token: "user", expires_at: "2099-01-01T00:00:00Z" }, 201),
    "GET /installation/repositories": (u, init) => json({ repositories: init.headers.authorization === "Bearer org" ? [row("acme-org/app", "2026-01-01T00:00:00Z")] : [row("alice/site", "2026-02-01T00:00:00Z")] }),
    "GET /repos/alice/site/pulls/3": only("user", json({ number: 3, head: { sha: SHA } })),
    "PUT /repos/alice/site/pulls/3/merge": only("user", json({ sha: SHA, message: "ok" })),
    "GET /repos/acme-org/app/pulls/4": only("org", json({ number: 4, head: { sha: SHA } })),
    "PUT /repos/acme-org/app/pulls/4/merge": only("org", json({ sha: SHA, message: "ok" })),
    // alice/moved now belongs to acme-org, and GitHub still answers the old name.
    "GET /repos/alice/moved/pulls/5": only("org", json({ number: 5, head: { sha: SHA } })),
    "PUT /repos/alice/moved/pulls/5/merge": only("org", json({ sha: SHA, message: "ok" })),
    "GET /search/code": (u, init) => json({ total_count: 1, items: [{ html_url: init.headers.authorization, path: "x.js", repository: { full_name: init.headers.authorization === "Bearer org" ? "acme-org/app" : "alice/site" } }] }),
    ...extra,
  });
  const { server } = createApp({ config: loadConfig(env), fetch: gh.fetch });
  const call = async (name, args = {}) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
  return { gh, call, text: async (name, args) => (await call(name, args)).content[0].text };
}

test("list_repos gives the repositories of every account, newest push first", async () => {
  const t = await setup().text("list_repos");
  assert.match(t, /^alice\/site .*\nacme-org\/app /);
});

test("list_repos still lists one account, and says so, when another cannot be read", async () => {
  const t = await setup({ "POST /app/installations/20/access_tokens": json({ message: "suspended" }, 403) }).text("list_repos");
  assert.match(t, /^acme-org\/app /);
  assert.match(t, /installation 20 could not be read: .*suspended/);
});

test("each call uses the installation of the repository's owner", async () => {
  const { text, gh } = setup();
  assert.match(await text("merge_pull_request", { owner: "alice", repo: "site", number: 3 }), /Merged pull request #3/);
  assert.match(await text("merge_pull_request", { owner: "acme-org", repo: "app", number: 4 }), /Merged pull request #4/);
  const first = gh.calls.find((c) => c.key === "GET /repos/alice/site/pulls/3");
  assert.equal(first.init.headers.authorization, "Bearer user");
});

test("a repository that moved to the other account still opens under its old name", async () => {
  assert.match(await setup().text("merge_pull_request", { owner: "alice", repo: "moved", number: 5 }), /Merged pull request #5/);
});

test("a search with no owner covers every account, and one with an owner covers that one", async () => {
  const { text } = setup();
  const all = await text("search_code", { query: "x" });
  assert.match(all, /acme-org\/app/);
  assert.match(all, /alice\/site/);
  assert.doesNotMatch(await text("search_code", { query: "x", owner: "alice" }), /acme-org\/app/);
});

test("a second app needs all three of its settings", () => {
  const { GITHUB_APP_2_PRIVATE_KEY, ...partial } = env;
  assert.throws(() => loadConfig(partial), /GITHUB_APP_2_PRIVATE_KEY/);
});
