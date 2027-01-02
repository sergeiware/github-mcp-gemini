import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readTools } from "../src/tools/read.mjs";
import { createCheckouts } from "../src/checkout.mjs";

test("large recursive tree reads use the cached checkout", async () => {
  let checkoutCalls = 0;
  const gh = { get: async (path) => {
    if (path.endsWith("/project")) return { size: 50_001, default_branch: "main" };
    throw new Error("large recursive API tree must not be used");
  } };
  const checkouts = { listTree: async () => {
    checkoutCalls++;
    return { entries: [{ path: "src/a.js", type: "blob", size: 10 }], truncated: false };
  } };
  const tools = readTools({ gh, checkouts, target: async () => ({ base: "/repos/example/project", owner: "example", repo: "project" }), resolve: async () => ({ tree: "root", sha: "a".repeat(40), ref: "main" }) });
  const getTree = tools.find((tool) => tool.name === "get_tree");
  const result = await getTree.run({ owner: "example", repo: "project", path: "src", recursive: true }, {});
  assert.match(result, /src\/a\.js/);
  assert.equal(checkoutCalls, 1);
});

test("cached checkout lists literal paths and bounds its results", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-checkout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const remote = path.join(dir, "remotes", "example", "project.git");
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  fs.writeFileSync(path.join(source, "src", "a.txt"), "a");
  fs.writeFileSync(path.join(source, "src", "b.txt"), "b");
  const git = (...args) => execFileSync("git", args, { stdio: "ignore" });
  git("init", "--quiet", source);
  git("-C", source, "config", "user.name", "Test");
  git("-C", source, "config", "user.email", "test@example.test");
  git("-C", source, "add", ".");
  git("-C", source, "commit", "--quiet", "-m", "fixture");
  git("clone", "--quiet", "--bare", source, remote);
  const ref = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const checkouts = createCheckouts({ dataDir: path.join(dir, "cache"), cloneUrl: `file://${path.join(dir, "remotes")}`, tokenFor: async () => "test" });
  const listed = await checkouts.listTree({ owner: "example", repo: "project", ref, prefix: "src", max: 1 });
  assert.equal(listed.entries.length, 1);
  assert.ok(listed.entries[0].path.startsWith("src/"));
  assert.equal(listed.truncated, true);
  assert.equal(listed.total, 2);
  await assert.rejects(() => checkouts.listTree({ owner: "example", repo: "project", ref, prefix: "missing" }), /No directory/);
  await assert.rejects(() => checkouts.listTree({ owner: "example", repo: "project", ref, prefix: "src/a.txt" }), /is a file/);
});

// A bare remote built with fast-import: `count` files under a/b/c/d<n>, plus extra branches.
function bigRemote(t, { perDir, dirs, branches = 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-big-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remotes", "example", "big.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  const files = [];
  for (let d = 0; d < dirs; d++) for (let f = 0; f < perDir; f++) files.push(`M 100644 inline a/b/c/d${d}/f${f}\ndata 1\nx`);
  const commit = (name, body) => `commit refs/heads/${name}\ncommitter T <t@example.test> 0 +0000\ndata 1\nm\n${body}\n`;
  let stream = commit("main", files.join("\n"));
  for (let i = 0; i < branches; i++) stream += commit(`b${i}`, `M 100644 inline only-${i}\ndata 1\nx`);
  execFileSync("git", ["--git-dir", remote, "fast-import", "--quiet"], { input: stream });
  const checkouts = createCheckouts({ dataDir: path.join(dir, "cache"), cloneUrl: `file://${path.join(dir, "remotes")}`, tokenFor: async () => "test" });
  const sha = (name) => execFileSync("git", ["--git-dir", remote, "rev-parse", name], { encoding: "utf8" }).trim();
  return { checkouts, sha };
}

test("a tree of more than 50000 entries is listed to the bound and says it was cut", async (t) => {
  const { checkouts, sha } = bigRemote(t, { perDir: 2000, dirs: 26 });
  const at = { owner: "example", repo: "big", ref: sha("main") };
  const root = await checkouts.listTree(at);
  assert.equal(root.entries.length, 2000);
  assert.equal(root.truncated, true);
  assert.equal(root.total, 52_029);
  const exact = await checkouts.listTree({ ...at, prefix: "a/b/c/d25" });
  assert.equal(exact.entries.length, 2000);
  assert.equal(exact.truncated, false);
  assert.ok(exact.entries.every((e) => e.path.startsWith("a/b/c/d25/")));
});

test("fetches of different refs into one cached repository all succeed", async (t) => {
  const { checkouts, sha } = bigRemote(t, { perDir: 200, dirs: 10, branches: 8 });
  const repo = { owner: "example", repo: "big" };
  const trees = Array.from({ length: 8 }, (_, i) => checkouts.listTree({ ...repo, ref: sha(`b${i}`) }));
  const search = checkouts.grep({ ...repo, ref: "main", pattern: "x", max: 1, waitMs: 25_000, timeMs: 20_000 });
  for (const listed of await Promise.all(trees)) assert.equal(listed.entries.length, 1);
  assert.equal((await search).hits.length, 1);
});

test("a cut listing says how many entries there are", async () => {
  const gh = { get: async () => ({ size: 50_001, default_branch: "main" }) };
  const entries = Array.from({ length: 2000 }, (_, i) => ({ path: `f${i}`, type: "blob", size: 1 }));
  const checkouts = { listTree: async () => ({ entries, truncated: true, total: 5000 }) };
  const tools = readTools({ gh, checkouts, target: async () => ({ base: "/repos/example/project", owner: "example", repo: "project" }), resolve: async () => ({ tree: "root", sha: "a".repeat(40), ref: "main" }) });
  const result = await tools.find((tool) => tool.name === "get_tree").run({ owner: "example", repo: "project", recursive: true }, {});
  assert.match(result, /^5000 entries under the root/);
  assert.match(result, /Only the first 2000 of 5000 are shown/);
});
