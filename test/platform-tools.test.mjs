import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createApp } from "../src/app.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });

function setup(routes, extra = {}) {
  const gh = fakeGitHub({
    "GET /user": { body: { login: "alice" }, headers: { "x-oauth-scopes": "repo, workflow, read:org, manage_runners:org, write:packages, project, write:discussion, gist, notifications" } },
    ...routes,
  });
  const { server, tools } = createApp({ config: config({ allowedCreateOwners: ["acme", "alice"], ...extra }), fetch: gh.fetch });
  const call = async (name, args) =>
    (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
  return { call, gh, tools };
}

test("workflow read and write tools list, inspect, trigger, and rerun Actions workflows", async () => {
  const { call, gh } = setup({
    "GET /repos/acme/app/actions/workflows": { body: { workflows: [{ id: 10, name: "CI", path: ".github/workflows/ci.yml", state: "active" }] } },
    "GET /repos/acme/app/actions/workflows/ci.yml/runs": {
      body: { workflow_runs: [{ id: 99, name: "CI", status: "completed", conclusion: "failure", head_branch: "main", created_at: "2026-12-27T10:00:00Z", html_url: "https://github.com/acme/app/actions/runs/99" }] },
    },
    "GET /repos/acme/app/actions/runs/99": {
      body: { id: 99, name: "CI", status: "completed", conclusion: "failure", head_branch: "main", head_sha: "abcdef1234567890", event: "push", html_url: "https://github.com/acme/app/actions/runs/99" },
    },
    "GET /repos/acme/app/actions/runs/99/jobs": { body: { jobs: [{ name: "test", status: "completed", conclusion: "failure" }] } },
    "POST /repos/acme/app/actions/workflows/ci.yml/dispatches": { status: 204 },
    "POST /repos/acme/app/actions/runs/99/rerun-failed-jobs": { status: 201, body: {} },
  });

  const wf = await call("list_workflows", { owner: "acme", repo: "app" });
  assert.equal(wf.isError, false, wf.content[0].text);
  assert.match(wf.content[0].text, /#10\s+CI/);

  const runs = await call("list_workflow_runs", { owner: "acme", repo: "app", workflow_id: "ci.yml", status: "failure" });
  assert.equal(runs.isError, false, runs.content[0].text);
  assert.match(runs.content[0].text, /#99\s+CI\s+completed\/failure/);

  const detail = await call("get_workflow_run", { owner: "acme", repo: "app", run_id: 99 });
  assert.equal(detail.isError, false, detail.content[0].text);
  assert.match(detail.content[0].text, /- test: completed\/failure/);

  const trig = await call("trigger_workflow", { owner: "acme", repo: "app", workflow_id: "ci.yml", ref: "main", inputs_json: '{"env":"staging"}' });
  assert.equal(trig.isError, false, trig.content[0].text);
  assert.deepEqual(JSON.parse(gh.calls.find((c) => c.key === "POST /repos/acme/app/actions/workflows/ci.yml/dispatches").init.body), { ref: "main", inputs: { env: "staging" } });

  const rerun = await call("rerun_workflow_run", { owner: "acme", repo: "app", run_id: 99, failed_only: true });
  assert.equal(rerun.isError, false, rerun.content[0].text);
  assert.match(rerun.content[0].text, /failed-job rerun/);
});

test("organization runners, org overview, and packages tools are read-only", async () => {
  const { call } = setup({
    "GET /orgs/acme/actions/runners": { body: { runners: [{ id: 1, name: "runner-1", status: "online", busy: false, os: "Linux", labels: [{ name: "self-hosted" }] }] } },
    "GET /orgs/acme": { body: { login: "acme", name: "Acme", public_repos: 4, total_private_repos: 2, html_url: "https://github.com/acme" } },
    "GET /orgs/acme/members": { body: [{ login: "alice" }] },
    "GET /orgs/acme/teams": { body: [{ slug: "core" }] },
    "GET /orgs/acme/packages": { body: [{ name: "pkg-a", visibility: "private", html_url: "https://github.com/orgs/acme/packages/npm/package/pkg-a" }] },
  });

  const runners = await call("list_org_runners", { org: "acme" });
  assert.equal(runners.isError, false, runners.content[0].text);
  assert.match(runners.content[0].text, /runner-1.*online idle.*self-hosted/);

  const org = await call("get_org", { org: "acme" });
  assert.equal(org.isError, false, org.content[0].text);
  assert.match(org.content[0].text, /Members \(1\): alice/);
  assert.match(org.content[0].text, /Teams \(1\): core/);

  const pkgs = await call("list_packages", { org: "acme", package_type: "npm" });
  assert.equal(pkgs.isError, false, pkgs.content[0].text);
  assert.match(pkgs.content[0].text, /pkg-a\s+\(private\)/);
});

test("projects and discussions tools query and create via GraphQL", async () => {
  const { call } = setup({
    "POST /graphql": (_u, init) => {
      const { query } = JSON.parse(init.body);
      if (query.includes("projectsV2")) {
        return { body: { data: { organization: { projectsV2: { nodes: [{ number: 3, title: "Roadmap", closed: false, url: "https://github.com/orgs/acme/projects/3" }] } } } } };
      }
      if (query.includes("discussionCategories")) {
        return { body: { data: { repository: { id: "R_1", discussionCategories: { nodes: [{ id: "C_1", name: "General", slug: "general" }] } } } } };
      }
      if (query.includes("createDiscussion")) {
        return { body: { data: { createDiscussion: { discussion: { number: 7, title: "Hello", url: "https://github.com/acme/app/discussions/7" } } } } };
      }
      return { body: { data: { repository: { discussions: { nodes: [{ number: 7, title: "Hello", category: { name: "General" }, author: { login: "alice" }, url: "https://github.com/acme/app/discussions/7", updatedAt: "2026-12-27T10:00:00Z" }] } } } } };
    },
  });

  const proj = await call("list_projects", { owner: "acme" });
  assert.equal(proj.isError, false, proj.content[0].text);
  assert.match(proj.content[0].text, /#3\s+Roadmap\s+\(open\)/);

  const created = await call("create_discussion", { owner: "acme", repo: "app", category: "general", title: "Hello", body: "World" });
  assert.equal(created.isError, false, created.content[0].text);
  assert.match(created.content[0].text, /Created discussion #7: Hello/);

  const listed = await call("list_discussions", { owner: "acme", repo: "app" });
  assert.equal(listed.isError, false, listed.content[0].text);
  assert.match(listed.content[0].text, /#7\s+\[General\] Hello/);
});

test("gists and notifications tools list user items read-only and drop other owners", async () => {
  const { call } = setup({
    "GET /gists": {
      body: [
        { id: "g1", public: false, owner: { login: "alice" }, description: "Notes", files: { "a.txt": {} }, html_url: "https://gist.github.com/alice/g1" },
        { id: "g2", public: false, owner: { login: "other-user" }, description: "Secret", files: { "b.txt": {} }, html_url: "https://gist.github.com/other-user/g2" },
      ],
    },
    "GET /notifications": {
      body: [
        { reason: "mention", repository: { full_name: "acme/app", owner: { login: "acme" } }, subject: { title: "Review PR" }, updated_at: "2026-12-27T10:00:00Z" },
        { reason: "assign", repository: { full_name: "other-org/private", owner: { login: "other-org" } }, subject: { title: "Confidential" }, updated_at: "2026-12-27T10:00:00Z" },
      ],
    },
  });

  const gists = await call("list_gists", {});
  assert.equal(gists.isError, false, gists.content[0].text);
  assert.match(gists.content[0].text, /g1\s+\(secret\)\s+Notes/);
  assert.doesNotMatch(gists.content[0].text, /g2|other-user|Secret/);

  const notifs = await call("list_notifications", {});
  assert.equal(notifs.isError, false, notifs.content[0].text);
  assert.match(notifs.content[0].text, /\[mention\] acme\/app: Review PR/);
  assert.doesNotMatch(notifs.content[0].text, /other-org|Confidential/);
});

test("platform and user-wide tools never call user token for disallowed owners or empty allowlist", async () => {
  const routes = {
    "POST /app/installations/100/access_tokens": { status: 201, body: { token: "inst-token", expires_at: new Date(Date.now() + 3600_000).toISOString() } },
    "GET /app/installations/100": { body: { id: 100, account: { login: "acme", type: "Organization" } } },
    "GET /orgs/other-org": (_u, init) =>
      init.headers.authorization === "Bearer inst-token" ? { status: 404, body: { message: "Not Found" } } : { body: { login: "other-org" } },
    "GET /orgs/other-org/packages": (_u, init) =>
      init.headers.authorization === "Bearer inst-token" ? { status: 404, body: { message: "Not Found" } } : { body: [{ name: "leak" }] },
    "POST /graphql": (_u, init) =>
      init.headers.authorization === "Bearer inst-token"
        ? { status: 404, body: { message: "Not Found" } }
        : { body: { data: { organization: { projectsV2: { nodes: [{ number: 1, title: "Leak", closed: false, url: "https://github.com/orgs/other-org/projects/1" }] } } } } },
    "GET /gists": { body: [{ id: "g1", public: false, owner: { login: "alice" }, description: "Notes", files: {}, html_url: "https://gist.github.com/alice/g1" }] },
    "GET /notifications": { body: [{ reason: "mention", repository: { full_name: "acme/app" }, subject: { title: "Hi" }, updated_at: "2026-12-27T10:00:00Z" }] },
  };
  const userCalls = (gh) => gh.calls.filter((c) => c.init?.headers?.authorization === "Bearer user-pat-test");

  const scoped = setup(routes, {
    githubToken: null,
    githubUserToken: "user-pat-test",
    githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }],
    allowedCreateOwners: ["acme", "alice"],
  });
  const otherOrg = await scoped.call("get_org", { org: "other-org" });
  assert.equal(otherOrg.isError, true);
  assert.match(otherOrg.content[0].text, /404/);
  const otherPkgs = await scoped.call("list_packages", { org: "other-org", package_type: "npm" });
  assert.equal(otherPkgs.isError, true);
  assert.match(otherPkgs.content[0].text, /404/);
  const otherProj = await scoped.call("list_projects", { owner: "other-org" });
  assert.equal(otherProj.isError, true);
  assert.equal(userCalls(scoped.gh).length, 0);

  const empty = setup(routes, {
    githubToken: null,
    githubUserToken: "user-pat-test",
    githubApps: [{ appId: "1", installationId: "100", privateKey: PEM }],
    allowedCreateOwners: [],
  });
  assert.equal((await empty.call("list_notifications", {})).isError, true);
  assert.equal((await empty.call("list_gists", {})).isError, true);
  assert.equal((await empty.call("get_org", { org: "acme" })).isError, true);
  assert.equal((await empty.call("list_projects", { owner: "acme" })).isError, true);
  assert.equal(userCalls(empty.gh).length, 0);
});

test("write platform tools are removed in READ_ONLY mode", () => {
  const names = setup({}, { readOnly: true }).tools.map((t) => t.name);
  assert.ok(names.includes("list_workflows"));
  assert.ok(names.includes("list_org_runners"));
  assert.ok(!names.includes("trigger_workflow"));
  assert.ok(!names.includes("rerun_workflow_run"));
  assert.ok(!names.includes("create_discussion"));
});
