import { test } from "node:test";
import assert from "node:assert/strict";
import { readTools } from "../src/tools/read.mjs";

test("non-recursive tree requests walk only the requested directory", async () => {
  const calls = [];
  const trees = {
    root: [{ path: "src", type: "tree", sha: "child" }, { path: "file.txt", type: "blob", size: 8 }],
    child: [{ path: "index.js", type: "blob", size: 12 }],
  };
  const gh = { get: async (url, options) => {
    calls.push({ url, query: options.query });
    return { tree: trees[url.split("/").at(-1)] ?? [], truncated: false };
  } };
  const tools = readTools({ gh, target: async () => ({ base: "/repos/example/project" }), resolve: async () => ({ tree: "root", sha: "a".repeat(40), ref: "main" }) });
  const getTree = tools.find((tool) => tool.name === "get_tree");
  const result = await getTree.run({ owner: "example", repo: "project", path: "src" }, {});
  assert.match(result, /src\/index\.js/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => !call.query?.recursive));
  await assert.rejects(() => getTree.run({ owner: "example", repo: "project", path: "file.txt" }, {}), /is a file/);
  await assert.rejects(() => getTree.run({ owner: "example", repo: "project", path: "missing" }, {}), /No directory/);
});
