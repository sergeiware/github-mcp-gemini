import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.mjs";
import { DOCS_ONLY_REFUSAL, isAllowedDocPath } from "../src/docs-only.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function call(server, name, args) {
  return server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
}

function makeApp(routes, extraConfig = {}) {
  const gh = fakeGitHub({
    "GET /repos/me/harness": { body: { default_branch: "main" } },
    ...routes,
  });
  const { server } = createApp({
    config: config({
      protectDefaultBranch: true,
      allowForcePush: false,
      docsOnlyDefaultBranchRepos: ["me/harness"],
      docsOnlyMergeLabel: "needs-harness-review",
      ...extraConfig,
    }),
    fetch: gh.fetch,
  });
  return { server, gh };
}

test("isAllowedDocPath accepts plain docs and rejects code and agent instructions", () => {
  assert.equal(isAllowedDocPath("README.md"), true);
  assert.equal(isAllowedDocPath("docs/notes/overview.md"), true);
  assert.equal(isAllowedDocPath("docs/diagram.png"), true);
  assert.equal(isAllowedDocPath("docs/sub/chart.svg"), true);
  assert.equal(isAllowedDocPath("scripts/run.py"), false);
  assert.equal(isAllowedDocPath("images/logo.png"), false);
  for (const bad of [
    "CLAUDE.md",
    "sub/AGENTS.md",
    "GEMINI.md",
    "my-skill/SKILL.md",
    "skills/foo/readme.md",
    "rules/guard.md",
    ".claude/notes.md",
    ".githooks/pre-commit.md",
    "docs/procedures/deploy.md",
    "docs/prompts/system.md",
  ]) {
    assert.equal(isAllowedDocPath(bad), false, `${bad} must be rejected`);
  }
});

test("code PR on docs-only repo is refused with exact message and labeled, without merging", async () => {
  const { server, gh } = makeApp({
    "GET /repos/me/harness/pulls/10": { body: { number: 10, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
    "GET /repos/me/harness/pulls/10/files": { body: [{ filename: "src/app.py", status: "modified" }] },
    [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: { body: { truncated: false, tree: [{ path: "src/app.py", mode: "100644" }] } },
    "POST /repos/me/harness/issues/10/labels": { body: [{ name: "needs-harness-review" }] },
  });
  const r = await call(server, "merge_pull_request", { owner: "me", repo: "harness", number: 10, method: "squash" });
  assert.equal(r.result.isError, false);
  assert.equal(r.result.content[0].text, DOCS_ONLY_REFUSAL);
  const labelCall = gh.calls.find((c) => c.key === "POST /repos/me/harness/issues/10/labels");
  assert.ok(labelCall);
  assert.deepEqual(JSON.parse(labelCall.init.body).labels, ["needs-harness-review"]);
  assert.equal(gh.calls.some((c) => c.key.endsWith("/merge")), false);
});

test("docs-only PR on docs-only repo merges pinned to the exact checked head SHA", async () => {
  const { server, gh } = makeApp({
    "GET /repos/me/harness/pulls/11": { body: { number: 11, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
    "GET /repos/me/harness/pulls/11/files": {
      body: [
        { filename: "docs/notes.md", status: "modified" },
        { filename: "docs/arch.png", status: "added" },
      ],
    },
    [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: {
      body: {
        truncated: false,
        tree: [
          { path: "docs/notes.md", mode: "100644" },
          { path: "docs/arch.png", mode: "100644" },
        ],
      },
    },
    "PUT /repos/me/harness/pulls/11/merge": { body: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", message: "merged" } },
  });
  const r = await call(server, "merge_pull_request", { owner: "me", repo: "harness", number: 11, method: "squash" });
  assert.equal(r.result.isError, false);
  assert.match(r.result.content[0].text, /Merged pull request #11/);
  const mergeCall = gh.calls.find((c) => c.key === "PUT /repos/me/harness/pulls/11/merge");
  assert.equal(JSON.parse(mergeCall.init.body).sha, HEAD_SHA);
});

test("mixed PR (docs plus code or agent instruction file) is refused and labeled", async () => {
  for (const second of ["scripts/tool.py", "CLAUDE.md", "docs/procedures/release.md", "skills/foo/SKILL.md"]) {
    const { server, gh } = makeApp({
      "GET /repos/me/harness/pulls/12": { body: { number: 12, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
      "GET /repos/me/harness/pulls/12/files": {
        body: [
          { filename: "docs/notes.md", status: "modified" },
          { filename: second, status: "modified" },
        ],
      },
      [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: { body: { truncated: false, tree: [] } },
      "POST /repos/me/harness/issues/12/labels": { body: [{ name: "needs-harness-review" }] },
    });
    const r = await call(server, "merge_pull_request", { owner: "me", repo: "harness", number: 12 });
    assert.equal(r.result.content[0].text, DOCS_ONLY_REFUSAL, `expected refusal for ${second}`);
    assert.equal(gh.calls.some((c) => c.key.endsWith("/merge")), false);
  }
});

test("renamed file and symlink PRs on docs-only repo are refused", async () => {
  const renamed = makeApp({
    "GET /repos/me/harness/pulls/13": { body: { number: 13, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
    "GET /repos/me/harness/pulls/13/files": { body: [{ filename: "docs/new.md", previous_filename: "docs/old.md", status: "renamed" }] },
    [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: { body: { truncated: false, tree: [{ path: "docs/new.md", mode: "100644" }] } },
    "POST /repos/me/harness/issues/13/labels": { body: [{ name: "needs-harness-review" }] },
  });
  const r1 = await call(renamed.server, "merge_pull_request", { owner: "me", repo: "harness", number: 13 });
  assert.equal(r1.result.content[0].text, DOCS_ONLY_REFUSAL);
  assert.equal(renamed.gh.calls.some((c) => c.key.endsWith("/merge")), false);

  const symlink = makeApp({
    "GET /repos/me/harness/pulls/14": { body: { number: 14, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
    "GET /repos/me/harness/pulls/14/files": { body: [{ filename: "docs/link.md", status: "added" }] },
    [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: { body: { truncated: false, tree: [{ path: "docs/link.md", mode: "120000" }] } },
    "POST /repos/me/harness/issues/14/labels": { body: [{ name: "needs-harness-review" }] },
  });
  const r2 = await call(symlink.server, "merge_pull_request", { owner: "me", repo: "harness", number: 14 });
  assert.equal(r2.result.content[0].text, DOCS_ONLY_REFUSAL);
  assert.equal(symlink.gh.calls.some((c) => c.key.endsWith("/merge")), false);
});

test("head changing between check and merge is refused (409 from pinned SHA)", async () => {
  const { server } = makeApp({
    "GET /repos/me/harness/pulls/15": { body: { number: 15, base: { ref: "main" }, head: { sha: HEAD_SHA } } },
    "GET /repos/me/harness/pulls/15/files": { body: [{ filename: "docs/ok.md", status: "modified" }] },
    [`GET /repos/me/harness/git/trees/${HEAD_SHA}`]: { body: { truncated: false, tree: [{ path: "docs/ok.md", mode: "100644" }] } },
    "PUT /repos/me/harness/pulls/15/merge": () => ({ status: 409, body: { message: "Head branch was modified" } }),
  });
  const r = await call(server, "merge_pull_request", { owner: "me", repo: "harness", number: 15 });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /the branch changed/);
});

test("direct commit to main on docs-only repo is refused even if protectDefaultBranch is off for code", async () => {
  const { server } = makeApp({}, { protectDefaultBranch: false });
  const r = await call(server, "commit_files", {
    owner: "me",
    repo: "harness",
    branch: "main",
    message: "sneak code",
    files: [{ path: "scripts/bad.py", content: "print(1)\n" }],
  });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /docs-only repository/);
});

test("non-listed repos merge code PRs freely as before", async () => {
  const { server, gh } = makeApp({
    "PUT /repos/me/other/pulls/1/merge": { body: { sha: "cccccccccccccccccccccccccccccccccccccccc", message: "ok" } },
  });
  const r = await call(server, "merge_pull_request", { owner: "me", repo: "other", number: 1 });
  assert.equal(r.result.isError, false);
  assert.match(r.result.content[0].text, /Merged pull request #1/);
  assert.equal(gh.calls.some((c) => c.key.includes("/files")), false);
});
