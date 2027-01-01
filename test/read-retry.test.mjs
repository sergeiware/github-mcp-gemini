import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHub } from "../src/github.mjs";

test("transient GET failures retry once without retrying writes", async () => {
  for (const failure of ["network", "server"]) {
    let attempts = 0;
    const gh = createGitHub({ token: "test", apiUrl: "https://example.test", fetch: async () => {
      attempts++;
      if (attempts === 1 && failure === "network") throw new TypeError("fetch failed");
      if (attempts === 1) return new Response("temporary", { status: 503 });
      return new Response("{}", { status: 200 });
    } });
    await gh.get("/repos/example/project");
    assert.equal(attempts, 2);
  }
  let attempts = 0;
  const gh = createGitHub({ token: "test", apiUrl: "https://example.test", fetch: async () => { attempts++; throw new TypeError("fetch failed"); } });
  await assert.rejects(() => gh.request("POST", "/repos/example/project/issues"));
  assert.equal(attempts, 1);
});

test("an aborted GET is not retried", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const gh = createGitHub({ token: "test", apiUrl: "https://example.test", fetch: async () => {
    attempts++;
    controller.abort();
    throw new TypeError("fetch failed");
  } });
  await assert.rejects(() => gh.get("/repos/example/project", { signal: controller.signal }));
  assert.equal(attempts, 1);
});

test("mixed transient failures are retried only once", async () => {
  let attempts = 0;
  const gh = createGitHub({ token: "test", apiUrl: "https://example.test", fetch: async () => {
    attempts++;
    if (attempts === 1) throw new TypeError("fetch failed");
    return new Response("temporary", { status: 503 });
  } });
  await assert.rejects(() => gh.get("/repos/example/project"));
  assert.equal(attempts, 2);
});
