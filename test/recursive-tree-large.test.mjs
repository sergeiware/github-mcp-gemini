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
  await assert.rejects(() => checkouts.listTree({ owner: "example", repo: "project", ref, prefix: "missing" }), /No directory/);
  await assert.rejects(() => checkouts.listTree({ owner: "example", repo: "project", ref, prefix: "src/a.txt" }), /is a file/);
});
