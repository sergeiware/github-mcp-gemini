import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createApp } from "../src/app.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });

function setup(routes, extra = {}) {
  const gh = fakeGitHub(routes);
  const { server, gh: client, tools } = createApp({ config: config({ allowedCreateOwners: ["acme", "alice"], ...extra }), fetch: gh.fetch });
  const call = async (name, args) =>
    (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
  return { call, gh, client, tools };
}

test("create_repo is enabled by default and removed in READ_ONLY mode", () => {
  assert.ok(setup({}).tools.some((t) => t.name === "create_repo"));
  assert.ok(!setup({}, { readOnly: true }).tools.some((t) => t.name === "create_repo"));
});

test("create_repo creates a private organization repository by default", async () => {
  const { call, gh } = setup({
    "GET /user": { body: { login: "alice" } },
    "POST /orgs/acme/repos": (_u, init) => {
      const body = JSON.parse(init.body);
      return {
        status: 201,
        body: { full_name: `acme/${body.name}`, private: body.private, visibility: body.private ? "private" : "public", default_branch: "main", description: body.description, html_url: `https://github.com/acme/${body.name}` },
      };
    },
  });

  const r = await call("create_repo", { owner: "acme", name: "demo", description: "Example repo", auto_init: true });
  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Created acme\/demo \(private\)/);
  assert.match(r.content[0].text, /https:\/\/github\.com\/acme\/demo/);
  const sent = JSON.parse(gh.calls.find((c) => c.key === "POST /orgs/acme/repos").init.body);
  assert.deepEqual(sent, { name: "demo", private: true, description: "Example repo", auto_init: true });
});

test("create_repo creates a public repository only when visibility is explicitly public", async () => {
  const { call, gh } = setup({
    "GET /user": { body: { login: "alice" } },
    "POST /orgs/acme/repos": (_u, init) => {
      const body = JSON.parse(init.body);
      return { status: 201, body: { full_name: `acme/${body.name}`, private: body.private, visibility: "public", html_url: `https://github.com/acme/${body.name}` } };
    },
  });

  const r = await call("create_repo", { owner: "acme", name: "open-lib", visibility: "PUBLIC" });
  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Created acme\/open-lib \(public\)/);
  const sent = JSON.parse(gh.calls.find((c) => c.key === "POST /orgs/acme/repos").init.body);
  assert.equal(sent.private, false);
});

test("create_repo creates a user repository via POST /user/repos when owner is omitted or matches user", async () => {
  const { call, gh } = setup({
    "GET /user": { body: { login: "alice" } },
    "POST /user/repos": (_u, init) => {
      const body = JSON.parse(init.body);
      return { status: 201, body: { full_name: `alice/${body.name}`, private: body.private, visibility: "private", html_url: `https://github.com/alice/${body.name}` } };
    },
  });

  const r1 = await call("create_repo", { name: "personal-a" });
  assert.equal(r1.isError, false, r1.content[0].text);
  assert.match(r1.content[0].text, /Created alice\/personal-a \(private\)/);

  const r2 = await call("create_repo", { owner: "alice", name: "personal-b" });
  assert.equal(r2.isError, false, r2.content[0].text);
  assert.equal(gh.calls.filter((c) => c.key === "POST /user/repos").length, 2);
});

test("create_repo supports generating from a template and refuses invalid template combinations", async () => {
  const { call, gh } = setup({
    "GET /user": { body: { login: "alice" } },
    "POST /repos/acme/starter/generate": (_u, init) => {
      const body = JSON.parse(init.body);
      return { status: 201, body: { full_name: `${body.owner}/${body.name}`, private: body.private, visibility: "private", html_url: `https://github.com/${body.owner}/${body.name}` } };
    },
  });

  const badPartial = await call("create_repo", { owner: "acme", name: "from-tpl", template_owner: "acme" });
  assert.equal(badPartial.isError, true);

  const badMix = await call("create_repo", { owner: "acme", name: "from-tpl", template_owner: "acme", template_repo: "starter", auto_init: true });
  assert.equal(badMix.isError, true);

  const ok = await call("create_repo", { owner: "acme", name: "from-tpl", template_owner: "acme", template_repo: "starter" });
  assert.equal(ok.isError, false, ok.content[0].text);
  assert.match(ok.content[0].text, /Template: acme\/starter/);
  const sent = JSON.parse(gh.calls.find((c) => c.key === "POST /repos/acme/starter/generate").init.body);
  assert.deepEqual(sent, { owner: "acme", name: "from-tpl", private: true });
});

test("create_repo with GitHub App auth creates org repos with installation token and requires userToken for user repos", async () => {
  const routes = {
    "POST /app/installations/100/access_tokens": { status: 201, body: { token: "inst-token", expires_at: new Date(Date.now() + 3600_000).toISOString() } },
    "GET /app/installations/100": { body: { id: 100, account: { login: "acme", type: "Organization" } } },
    "POST /orgs/acme/repos": { status: 201, body: { full_name: "acme/org-repo", private: true, visibility: "private", html_url: "https://github.com/acme/org-repo" } },
    "GET /user": { body: { login: "alice" } },
    "POST /user/repos": { status: 201, body: { full_name: "alice/user-repo", private: true, visibility: "private", html_url: "https://github.com/alice/user-repo" } },
  };
  const appOnly = setup(routes, { githubToken: null, githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }] });
  const orgRes = await appOnly.call("create_repo", { owner: "acme", name: "org-repo" });
  assert.equal(orgRes.isError, false, orgRes.content[0].text);

  const userFail = await appOnly.call("create_repo", { name: "user-repo" });
  assert.equal(userFail.isError, true);
  assert.match(userFail.content[0].text, /requires a user token/i);

  const withUser = setup(routes, { githubToken: null, githubUserToken: "user-pat-test", githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }] });
  const userOk = await withUser.call("create_repo", { name: "user-repo" });
  assert.equal(userOk.isError, false, userOk.content[0].text);
  assert.match(userOk.content[0].text, /Created alice\/user-repo \(private\)/);
});

test("server policy unconditionally refuses repo deletion, repo transfer, archival, and making private repos public", async () => {
  const { tools, client, gh, call } = setup({ "GET /repos/alice/app": { body: { full_name: "alice/app", archived: false } } }, { adminTools: true });
  const names = tools.map((t) => t.name);
  assert.ok(!names.some((n) => /delete_repo|transfer_repo/.test(n)));

  await assert.rejects(() => client.request("DELETE", "/repos/alice/app"), /Repository deletion is disabled/);
  await assert.rejects(() => client.request("POST", "/repos/alice/app/transfer", { body: { new_owner: "bob" } }), /Repository transfer is disabled/);
  await assert.rejects(() => client.request("PATCH", "/repos/alice/app", { body: { archived: true } }), /Repository archival is disabled/);
  await assert.rejects(() => client.request("PATCH", "/repos/alice/app", { body: { visibility: "public" } }), /Making a repository public is disabled/);
  await assert.rejects(() => client.request("PATCH", "/repos/alice/app", { body: { private: false } }), /Making a repository public is disabled/);
  await assert.rejects(() => client.userRequest("DELETE", "/repos/alice/app"), /Repository deletion is disabled/);
  assert.equal(gh.calls.length, 0);

  const archiveRes = await call("update_repo_settings", { owner: "alice", repo: "app", archived: true, confirm: "alice/app" });
  assert.equal(archiveRes.isError, true);
  assert.match(archiveRes.content[0].text, /Archiving a repository is disabled/);
});

test("create_repo enforces ALLOWED_CREATE_OWNERS and refuses user tokens with delete_repo or admin:org scope", async () => {
  const allowed = setup(
    {
      "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo, workflow" } },
      "POST /orgs/acme/repos": { status: 201, body: { full_name: "acme/ok", private: true, visibility: "private", html_url: "https://github.com/acme/ok" } },
    },
    { allowedCreateOwners: ["acme", "alice"] },
  );
  const blockedOwner = await allowed.call("create_repo", { owner: "other-org", name: "nope" });
  assert.equal(blockedOwner.isError, true);
  assert.match(blockedOwner.content[0].text, /not in the server's allowed repository owners list/);
  const okOwner = await allowed.call("create_repo", { owner: "acme", name: "ok" });
  assert.equal(okOwner.isError, false, okOwner.content[0].text);

  const withDelete = setup({
    "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo, delete_repo" } },
    "POST /orgs/acme/repos": { status: 201, body: { full_name: "acme/bad", private: true } },
  });
  const refusedDelete = await withDelete.call("create_repo", { owner: "acme", name: "bad" });
  assert.equal(refusedDelete.isError, true);
  assert.match(refusedDelete.content[0].text, /forbidden scope\(s\): delete_repo/);
  assert.equal(withDelete.gh.calls.filter((c) => c.key === "POST /orgs/acme/repos").length, 0);

  const withAdminOrg = setup({
    "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo, admin:org" } },
    "POST /orgs/acme/repos": { status: 201, body: { full_name: "acme/bad2", private: true } },
  });
  const refusedAdmin = await withAdminOrg.call("create_repo", { owner: "acme", name: "bad2" });
  assert.equal(refusedAdmin.isError, true);
  assert.match(refusedAdmin.content[0].text, /forbidden scope\(s\): admin:org/);
});

test("repo reads fall back to scope-checked user token when App installation returns 404 on a newly created repo", async () => {
  const routes = {
    "POST /app/installations/100/access_tokens": { status: 201, body: { token: "inst-token", expires_at: new Date(Date.now() + 3600_000).toISOString() } },
    "GET /app/installations/100": { body: { id: 100, account: { login: "acme", type: "Organization" } } },
    "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo" } },
    "GET /repos/acme/brand-new": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { body: { full_name: "acme/brand-new", private: true, visibility: "private", default_branch: "main", html_url: "https://github.com/acme/brand-new" } },
    "GET /repos/acme/brand-new/topics": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { body: { names: [] } },
  };
  const app = setup(routes, { githubToken: null, githubUserToken: "user-pat-test", githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }] });
  const r = await app.call("get_repo_settings", { owner: "acme", repo: "brand-new" });
  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /acme\/brand-new\s+visibility: private/);
});

test("404 fallback never calls the user token for another owner (reads or writes) and fails closed when allowlist is empty", async () => {
  const routes = {
    "POST /app/installations/100/access_tokens": { status: 201, body: { token: "inst-token", expires_at: new Date(Date.now() + 3600_000).toISOString() } },
    "GET /app/installations/100": { body: { id: 100, account: { login: "acme", type: "Organization" } } },
    "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo" } },
    "GET /repos/other-org/secret": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { body: { full_name: "other-org/secret", private: true, default_branch: "main" } },
    "GET /repos/other-org/secret/topics": (_u, init) =>
      init.headers.authorization === "Bearer inst-token" ? { status: 404, body: { message: "Not Found" } } : { body: { names: [] } },
    "POST /repos/other-org/secret/issues": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 201, body: { number: 1, title: "leak", html_url: "https://github.com/other-org/secret/issues/1" } },
    "GET /repos/acme/brand-new": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { body: { full_name: "acme/brand-new", private: true, default_branch: "main" } },
    "GET /repos/acme/brand-new/topics": (_u, init) =>
      init.headers.authorization === "Bearer inst-token" ? { status: 404, body: { message: "Not Found" } } : { body: { names: [] } },
    "POST /repos/acme/brand-new/issues": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 201, body: { number: 2, title: "ok", html_url: "https://github.com/acme/brand-new/issues/2" } },
  };
  const userCalls = (gh) => gh.calls.filter((c) => c.init?.headers?.authorization === "Bearer user-pat-test");

  const scoped = setup(routes, {
    githubToken: null,
    githubUserToken: "user-pat-test",
    githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }],
    allowedCreateOwners: ["acme", "alice"],
  });
  const otherRead = await scoped.call("get_repo_settings", { owner: "other-org", repo: "secret" });
  assert.equal(otherRead.isError, true);
  assert.match(otherRead.content[0].text, /404/);
  assert.equal(userCalls(scoped.gh).length, 0);

  const otherWrite = await scoped.call("create_or_update_issue", { owner: "other-org", repo: "secret", title: "hi" });
  assert.equal(otherWrite.isError, true);
  assert.match(otherWrite.content[0].text, /404/);
  assert.equal(userCalls(scoped.gh).length, 0);

  const empty = setup(routes, {
    githubToken: null,
    githubUserToken: "user-pat-test",
    githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }],
    allowedCreateOwners: [],
  });
  const emptyRead = await empty.call("get_repo_settings", { owner: "acme", repo: "brand-new" });
  assert.equal(emptyRead.isError, true);
  assert.match(emptyRead.content[0].text, /404/);
  assert.equal(userCalls(empty.gh).length, 0);

  const emptyWrite = await empty.call("create_or_update_issue", { owner: "acme", repo: "brand-new", title: "hi" });
  assert.equal(emptyWrite.isError, true);
  assert.match(emptyWrite.content[0].text, /404/);
  assert.equal(userCalls(empty.gh).length, 0);

  const emptyCreate = await empty.call("create_repo", { owner: "acme", name: "nope" });
  assert.equal(emptyCreate.isError, true);
  assert.equal(userCalls(empty.gh).length, 0);

  await assert.rejects(() => empty.client.userRequest("GET", "/repos/acme/brand-new"), /allowed user-token owners/);
  assert.equal(userCalls(empty.gh).length, 0);
});
