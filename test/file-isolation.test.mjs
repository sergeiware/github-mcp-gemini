import { test } from "node:test";
import assert from "node:assert/strict";
import { readTools } from "../src/tools/read.mjs";

test("file reads isolate transport failures and limit concurrency", async () => {
  let active = 0;
  let high = 0;
  const gh = { request: async (_method, path) => {
    active++;
    high = Math.max(high, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (path.endsWith("/bad")) throw new TypeError("fetch failed");
    return { data: Buffer.from("file content"), headers: new Headers({ "content-type": "text/plain" }) };
  } };
  const tools = readTools({ gh, target: async () => ({ base: "/repos/example/project" }) });
  const read = tools.find((tool) => tool.name === "read_files");
  const result = await read.run({ owner: "example", repo: "project", paths: ["bad", ...Array.from({ length: 8 }, (_, i) => `file${i}`)] }, {});
  assert.match(result, /bad:.*transport/i);
  assert.match(result, /file content/);
  assert.ok(high <= 5);
});

test("file reads propagate cancellation", async () => {
  const controller = new AbortController();
  const gh = { request: async () => { controller.abort(); throw new TypeError("fetch failed"); } };
  const tools = readTools({ gh, target: async () => ({ base: "/repos/example/project" }) });
  const read = tools.find((tool) => tool.name === "read_files");
  await assert.rejects(() => read.run({ owner: "example", repo: "project", paths: ["file"] }, { signal: controller.signal }));
});
