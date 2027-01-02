// Tests for the atomic ship_pull_request tool, using the fake GitHub API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const R = "/repos/alice/app";
const TIP = "a".repeat(40);
const TREE = "t".repeat(40);
const COMMIT = "c".repeat(40);
const MERGE_SHA = "9".repeat(40);
const json = (body, status = 200) => ({ status, body });
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

function base(extra = {}) {
  const heads = { main: TIP, "feature/x": TIP };
  return {
    [`GET ${R}`]: json({ full_name: "alice/app", default_branch: "main" }),
    [`GET ${R}/git/ref/heads/main`]: () => (heads.main ? json({ object: { sha: heads.main } }) : json({ message: "Not Found" }, 404)),
    [`GET ${R}/git/ref/heads/feature/x`]: () => (heads["feature/x"] ? json({ object: { sha: heads["feature/x"] } }) : json({ message: "Not Found" }, 404)),
    [`GET ${R}/git/ref/heads/feature/new`]: () => (heads["feature/new"] ? json({ object: { sha: heads["feature/new"] } }) : json({ message: "Not Found" }, 404)),
    [`GET ${R}/commits/main`]: json({ sha: TIP, commit: { tree: { sha: TREE } } }),
    [`GET ${R}/git/commits/${TIP}`]: json({ sha: TIP, tree: { sha: TREE } }),
    [`GET ${R}/git/trees/${TREE}`]: json({
      truncated: false,
      tree: [
        { path: "README.md", type: "blob", mode: "100644" },
        { path: "src/a.txt", type: "blob", mode: "100644" },
      ],
    }),
    [`POST ${R}/git/trees`]: json({ sha: "n".repeat(40) }, 201),
    [`POST ${R}/git/commits`]: json({ sha: COMMIT, html_url: `https://github.com/alice/app/commit/${COMMIT}` }, 201),
    [`PATCH ${R}/git/refs/heads/feature/x`]: (_u, init) => {
      heads["feature/x"] = JSON.parse(init.body).sha;
      return json({ object: { sha: heads["feature/x"] } });
    },
    [`PATCH ${R}/git/refs/heads/feature/new`]: (_u, init) => {
      heads["feature/new"] = JSON.parse(init.body).sha;
      return json({ object: { sha: heads["feature/new"] } });
    },
    [`POST ${R}/git/refs`]: (_u, init) => {
      const b = JSON.parse(init.body);
      heads[b.ref.replace(/^refs\/heads\//, "")] = b.sha;
      return json({ ref: b.ref, object: { sha: b.sha } }, 201);
    },
    [`GET ${R}/pulls`]: json([]),
    [`POST ${R}/pulls`]: json({ number: 15, draft: false, html_url: "https://github.com/alice/app/pull/15", title: "Ship it" }, 201),
    [`PUT ${R}/pulls/15/merge`]: json({ sha: MERGE_SHA, merged: true, message: "Pull Request successfully merged" }),
    [`GET ${R}/commits/${COMMIT}/check-runs`]: json({ total_count: 0, check_runs: [] }),
    [`GET ${R}/commits/${COMMIT}/status`]: json({ statuses: [] }),
    [`DELETE ${R}/git/refs/heads/feature/x`]: { status: 204 },
    ...extra,
  };
}

function setup(routes, extra) {
  const gh = fakeGitHub(routes);
  const { server } = createApp({ config: config(extra), fetch: gh.fetch });
  const call = async (args, opts) =>
    (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ship_pull_request", arguments: { owner: "alice", repo: "app", ...args } } }, opts)).result;
  const bodyOf = (key) => JSON.parse(gh.calls.find((c) => c.key === key).init.body);
  const writes = () => gh.calls.filter((c) => c.init.method && c.init.method !== "GET").map((c) => c.key);
  return { server, call, gh, bodyOf, writes };
}

test("ship_pull_request exposes expected annotations, delete_branch default warning, and is removed in READ_ONLY mode", async () => {
  const { server } = createApp({ config: config(), fetch: fakeGitHub({}).fetch });
  const { tools } = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result;
  const tool = tools.find((t) => t.name === "ship_pull_request");
  assert.ok(tool, "ship_pull_request must be listed");
  assert.deepEqual(tool.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.match(tool.description, /delete_branch defaults to true when merge_method is set/i);

  const ro = createApp({ config: config({ readOnly: true }), fetch: fakeGitHub({}).fetch }).server;
  const roTools = (await ro.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools;
  assert.equal(roTools.find((t) => t.name === "ship_pull_request"), undefined);
});

test("ship_pull_request commits files, opens PR, merges pinned to commit SHA with checksNote, and deletes branch", async () => {
  const { call, bodyOf, writes } = setup(
    base({
      [`DELETE ${R}/git/refs/heads/feature/new`]: { status: 204 },
      [`GET ${R}/commits/${COMMIT}/check-runs`]: json({
        total_count: 2,
        check_runs: [
          { name: "lint", status: "completed", conclusion: "failure" },
          { name: "e2e", status: "in_progress", conclusion: null },
        ],
      }),
    }),
  );

  const r = await call({
    branch: "feature/new",
    message: "feat: add greeting",
    files: [{ path: "src/hi.txt", content: "hello\n" }],
    title: "Add greeting",
    body: "Adds hi.txt",
    merge_method: "squash",
  });

  assert.equal(r.isError, false, r.content[0].text);
  const out = r.content[0].text;
  assert.match(out, /Committed ccccccc to feature\/new/);
  assert.match(out, /Opened pull request #15: feature\/new -> main/);
  assert.match(out, /https:\/\/github\.com\/alice\/app\/pull\/15/);
  assert.match(out, /Merged pull request #15 with squash/);
  assert.match(out, /Red checks on the merged head: lint\./);
  assert.match(out, /Still running: e2e\./);
  assert.match(out, /Deleted the branch feature\/new/);

  assert.deepEqual(bodyOf(`POST ${R}/git/refs`), { ref: "refs/heads/feature/new", sha: TIP });
  assert.deepEqual(bodyOf(`POST ${R}/pulls`), { title: "Add greeting", body: "Adds hi.txt", head: "feature/new", base: "main", draft: false });
  assert.deepEqual(bodyOf(`PUT ${R}/pulls/15/merge`), { merge_method: "squash", sha: COMMIT });
  assert.ok(writes().includes(`DELETE ${R}/git/refs/heads/feature/new`));
});

test("ship_pull_request patches files via verified GraphQL commit, merges pinned to OID, and deletes branch", async () => {
  let graphqlInput = null;
  let headSha = TIP;
  const { call, bodyOf, writes } = setup(
    base({
      [`GET ${R}/git/ref/heads/feature/x`]: () => json({ object: { sha: headSha } }),
      [`GET ${R}/contents/src/a.txt`]: json({ type: "file", encoding: "base64", content: b64("hello world\n") }),
      "POST /graphql": (_u, init) => {
        graphqlInput = JSON.parse(init.body).variables.input;
        headSha = COMMIT;
        return json({
          data: {
            createCommitOnBranch: {
              commit: {
                oid: COMMIT,
                url: `https://github.com/alice/app/commit/${COMMIT}`,
                signature: { isValid: true },
              },
            },
          },
        });
      },
    }),
    { verifyCommits: true },
  );

  const r = await call({
    branch: "feature/x",
    message: "fix: greet gemini",
    patches: [{ path: "src/a.txt", find: "world", replace: "gemini" }],
    title: "Greet gemini",
    merge_method: "merge",
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /\(verified\)/);
  assert.match(r.content[0].text, /Merged pull request #15 with merge/);
  assert.match(r.content[0].text, /Deleted the branch feature\/x/);
  assert.equal(graphqlInput.branch.branchName, "feature/x");
  assert.equal(graphqlInput.expectedHeadOid, TIP);
  assert.equal(Buffer.from(graphqlInput.fileChanges.additions[0].contents, "base64").toString("utf8"), "hello gemini\n");
  assert.deepEqual(bodyOf(`PUT ${R}/pulls/15/merge`), { merge_method: "merge", sha: COMMIT });
  assert.ok(writes().includes(`DELETE ${R}/git/refs/heads/feature/x`));
});

test("ship_pull_request combines files and patches into a single atomic commit", async () => {
  const { call, bodyOf } = setup(
    base({
      [`GET ${R}/contents/src/a.txt`]: json({ type: "file", encoding: "base64", content: b64("old line\n") }),
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "feat: combine edits",
    files: [{ path: "src/new.txt", content: "brand new\n" }],
    patches: [{ path: "src/a.txt", find: "old line", replace: "new line" }],
    title: "Combine edits",
  });

  assert.equal(r.isError, false, r.content[0].text);
  const tree = bodyOf(`POST ${R}/git/trees`).tree;
  assert.equal(tree.length, 2);
  assert.equal(tree.find((e) => e.path === "src/new.txt").content, "brand new\n");
  assert.equal(tree.find((e) => e.path === "src/a.txt").content, "new line\n");
});

test("ship_pull_request updates an existing open PR instead of opening a duplicate", async () => {
  const { call, bodyOf, writes } = setup(
    base({
      [`GET ${R}/pulls`]: json([{ number: 42, title: "Old title", draft: false, html_url: "https://github.com/alice/app/pull/42" }]),
      [`PATCH ${R}/pulls/42`]: json({ number: 42, state: "open", title: "New title", html_url: "https://github.com/alice/app/pull/42" }),
      [`PUT ${R}/pulls/42/merge`]: json({ sha: MERGE_SHA, merged: true, message: "ok" }),
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "chore: follow-up",
    files: [{ path: "README.md", content: "updated\n" }],
    title: "New title",
    body: "Updated body",
    merge_method: "rebase",
    delete_branch: false,
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Updated pull request #42/);
  assert.match(r.content[0].text, /Merged pull request #42 with rebase/);
  assert.doesNotMatch(r.content[0].text, /Deleted the branch/);
  assert.deepEqual(bodyOf(`PATCH ${R}/pulls/42`), { title: "New title", body: "Updated body" });
  assert.ok(!writes().includes(`POST ${R}/pulls`));
  assert.ok(!writes().includes(`DELETE ${R}/git/refs/heads/feature/x`));
});

test("ship_pull_request without merge_method opens PR and leaves branch intact", async () => {
  const { call, writes } = setup(base());

  const r = await call({
    branch: "feature/x",
    message: "feat: open only",
    files: [{ path: "README.md", content: "draft\n" }],
    draft: true,
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Opened pull request #15/);
  assert.ok(!writes().some((k) => k.includes("/merge")));
  assert.ok(!writes().some((k) => k.startsWith("DELETE ")));
});

test("ship_pull_request tolerates a branch already deleted by GitHub auto-delete after merge", async () => {
  const { call } = setup(
    base({
      [`DELETE ${R}/git/refs/heads/feature/x`]: json({ message: "Reference does not exist" }, 422),
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "feat: auto-delete",
    files: [{ path: "README.md", content: "done\n" }],
    title: "Auto delete",
    merge_method: "squash",
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Merged pull request #15 with squash/);
  assert.match(r.content[0].text, /already deleted/i);
});

test("ship_pull_request fails closed before any write on default branch, protected branch, bad scope, or invalid args", async () => {
  // 1. Default branch (even when protectDefaultBranch is false and scope is merge)
  const d = setup(base(), { protectDefaultBranch: false });
  const rDefault = await d.call({
    branch: "main",
    message: "direct",
    files: [{ path: "README.md", content: "nope" }],
    title: "Direct",
  });
  assert.equal(rDefault.isError, true);
  assert.match(rDefault.content[0].text, /default branch/i);
  assert.deepEqual(d.writes(), []);

  // 2. Protected branch
  const p = setup(base(), { protectedBranches: ["release/*"] });
  const rProt = await p.call({
    branch: "release/1.0",
    message: "direct",
    files: [{ path: "README.md", content: "nope" }],
    title: "Direct",
  });
  assert.equal(rProt.isError, true);
  assert.match(rProt.content[0].text, /protected branch/i);
  assert.equal(p.gh.calls.length, 0);

  // 3. merge_method under write scope
  const s = setup(base());
  const rScope = await s.call(
    {
      branch: "feature/x",
      message: "ship",
      files: [{ path: "README.md", content: "hi" }],
      title: "Ship",
      merge_method: "squash",
    },
    { scope: "write" },
  );
  assert.equal(rScope.isError, true);
  assert.match(rScope.content[0].text, /"merge"/);
  assert.equal(s.gh.calls.length, 0);

  // 4. Neither files nor patches
  const n = setup(base());
  const rEmpty = await n.call({ branch: "feature/x", message: "empty", title: "Empty" });
  assert.equal(rEmpty.isError, true);
  assert.equal(n.gh.calls.length, 0);

  // 5. Same path in both files and patches
  const dup = setup(base());
  const rDup = await dup.call({
    branch: "feature/x",
    message: "dup",
    files: [{ path: "src/a.txt", content: "x" }],
    patches: [{ path: "src/a.txt", find: "a", replace: "b" }],
  });
  assert.equal(rDup.isError, true);
  assert.equal(dup.gh.calls.length, 0);

  // 6. delete_branch: true without merge_method
  const del = setup(base());
  const rDel = await del.call({
    branch: "feature/x",
    message: "del",
    files: [{ path: "README.md", content: "x" }],
    delete_branch: true,
  });
  assert.equal(rDel.isError, true);
  assert.equal(del.gh.calls.length, 0);

  // 7. draft: true with merge_method
  const dr = setup(base());
  const rDraft = await dr.call({
    branch: "feature/x",
    message: "dr",
    files: [{ path: "README.md", content: "x" }],
    draft: true,
    merge_method: "squash",
  });
  assert.equal(rDraft.isError, true);
  assert.equal(dr.gh.calls.length, 0);

  // 8. Branch equal to base
  const same = setup(base());
  const rSame = await same.call({
    branch: "feature/x",
    base: "feature/x",
    message: "same",
    files: [{ path: "README.md", content: "x" }],
  });
  assert.equal(rSame.isError, true);
  assert.deepEqual(same.writes(), []);

  // 9. expected_head_sha mismatch
  const exp = setup(base());
  const rExp = await exp.call({
    branch: "feature/x",
    message: "exp",
    expected_head_sha: "d".repeat(40),
    files: [{ path: "README.md", content: "x" }],
  });
  assert.equal(rExp.isError, true);
  assert.match(rExp.content[0].text, /not at d+/);
  assert.deepEqual(exp.writes(), []);
});

test("ship_pull_request surfaces merge failure with commit and PR context without deleting branch", async () => {
  const { call, writes } = setup(
    base({
      [`PUT ${R}/pulls/15/merge`]: json({ message: "Pull Request is not mergeable" }, 405),
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "feat: conflict",
    files: [{ path: "README.md", content: "conflict\n" }],
    title: "Conflict",
    merge_method: "squash",
  });

  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /#15/);
  assert.match(r.content[0].text, /not mergeable/);
  assert.ok(!writes().some((k) => k.startsWith("DELETE ")));
});

test("ship_pull_request reports 422 rule violation on branch DELETE as still existing, not already deleted", async () => {
  const { call } = setup(
    base({
      [`DELETE ${R}/git/refs/heads/feature/x`]: json({ message: "Repository rule violations found: Cannot delete this branch" }, 422),
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "feat: ruleset blocks delete",
    files: [{ path: "README.md", content: "done\n" }],
    title: "Ruleset",
    merge_method: "squash",
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Merged pull request #15 with squash/);
  assert.doesNotMatch(r.content[0].text, /already deleted/i);
  assert.match(r.content[0].text, /Repository rule violations found/i);
  assert.match(r.content[0].text, /still exists/i);
});

test("ship_pull_request skips branch DELETE when head moved after commit", async () => {
  let getCount = 0;
  const { call, writes } = setup(
    base({
      [`GET ${R}/git/ref/heads/feature/x`]: () => {
        getCount += 1;
        // First read is before commit (TIP); second read is before delete (moved to a newer SHA).
        return json({ object: { sha: getCount === 1 ? TIP : "d".repeat(40) } });
      },
    }),
  );

  const r = await call({
    branch: "feature/x",
    message: "feat: concurrent push",
    files: [{ path: "README.md", content: "done\n" }],
    title: "Concurrent push",
    merge_method: "squash",
  });

  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Merged pull request #15 with squash/);
  assert.match(r.content[0].text, /skipped deleting|not deleted/i);
  assert.match(r.content[0].text, /ddddddd/);
  assert.ok(!writes().includes(`DELETE ${R}/git/refs/heads/feature/x`));
});

test("ship_pull_request preserves commit SHA, branch, and PR URL on post-commit failures", async () => {
  // 1. POST /pulls 422
  const p422 = setup(
    base({
      [`POST ${R}/pulls`]: json({ message: "Validation Failed: No commits between main and feature/x" }, 422),
    }),
  );
  const rPr = await p422.call({
    branch: "feature/x",
    message: "feat: pr fails",
    files: [{ path: "README.md", content: "x\n" }],
    title: "PR fails",
  });
  assert.equal(rPr.isError, true);
  assert.match(rPr.content[0].text, new RegExp(COMMIT));
  assert.match(rPr.content[0].text, /feature\/x/);
  assert.match(rPr.content[0].text, /Validation Failed/);

  // 2. GET /pulls 500
  const p500 = setup(
    base({
      [`GET ${R}/pulls`]: json({ message: "Internal Server Error" }, 500),
    }),
  );
  const rList = await p500.call({
    branch: "feature/x",
    message: "feat: list fails",
    files: [{ path: "README.md", content: "x\n" }],
    title: "List fails",
  });
  assert.equal(rList.isError, true);
  assert.match(rList.content[0].text, new RegExp(COMMIT));
  assert.match(rList.content[0].text, /feature\/x/);

  // 3. PUT /merge 403
  const m403 = setup(
    base({
      [`PUT ${R}/pulls/15/merge`]: json({ message: "Resource not accessible by integration" }, 403),
    }),
  );
  const rMerge = await m403.call({
    branch: "feature/x",
    message: "feat: merge 403",
    files: [{ path: "README.md", content: "x\n" }],
    title: "Merge 403",
    merge_method: "squash",
  });
  assert.equal(rMerge.isError, true);
  assert.match(rMerge.content[0].text, new RegExp(COMMIT));
  assert.match(rMerge.content[0].text, /feature\/x/);
  assert.match(rMerge.content[0].text, /https:\/\/github\.com\/alice\/app\/pull\/15/);
  assert.match(rMerge.content[0].text, /Resource not accessible/);
});

test("ship_pull_request refuses a non-existent base branch before committing", async () => {
  const { call, writes } = setup(base());

  const r = await call({
    branch: "feature/x",
    base: "does-not-exist",
    message: "feat: bad base",
    files: [{ path: "README.md", content: "x\n" }],
    title: "Bad base",
  });

  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /does-not-exist/);
  assert.deepEqual(writes(), []);
});
