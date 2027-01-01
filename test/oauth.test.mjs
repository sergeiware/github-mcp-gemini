// Tests for OAuth and the HTTP door: discovery, registration with allowed
// redirect hosts, approval, PKCE, tokens, refresh reuse, revoke. The server
// listens on the loopback address and stops at the end.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createOAuth } from "../src/oauth.mjs";
import { serveHttp, newToken } from "../src/http.mjs";
import { createApp } from "../src/app.mjs";
import { loadConfig } from "../src/config.mjs";
import { fakeGitHub, config } from "./fake-github.mjs";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "github-mcp-oauth-"));
const FILE = path.join(DIR, "oauth.json");
const SECRET = ["approval", "for", "tests", "only"].join("-");
const ADMIN = newToken();
const ROUTE = "/r4nd0m-route";
const PUBLIC = `https://example.test${ROUTE}`;
const REDIRECT = "https://oauth-redirect.googleusercontent.com/r/test";
const logs = [];
const make = () => createOAuth({ approvalSecret: SECRET, publicUrl: PUBLIC, route: ROUTE, file: FILE, log: (l) => logs.push(l) });
const oauth = make();
const { server } = createApp({ config: config(), fetch: fakeGitHub({}).fetch });
const running = await serveHttp({ server, adminToken: ADMIN, oauth, route: ROUTE, log: (l) => logs.push(l) });
after(async () => {
  await running.close();
  fs.rmSync(DIR, { recursive: true, force: true });
});
const origin = `http://127.0.0.1:${running.port}`;
const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const form = (o) => new URLSearchParams(o).toString();
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } };
const callMcp = (token) => fetch(origin + ROUTE, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(init) });
const post = (p, body, type = "application/x-www-form-urlencoded") => fetch(origin + ROUTE + p, { method: "POST", redirect: "manual", headers: { "content-type": type }, body });

let client;
let tokens;

test("no token gives 401 with the discovery address, and the admin token works", async () => {
  const res = await callMcp(null);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`);
  assert.equal((await callMcp(ADMIN)).status, 200);
  assert.equal((await callMcp("made-up")).status, 401);
});

test("the approval secret is not a bearer token", async () => {
  assert.equal((await callMcp(SECRET)).status, 401);
});

test("the discovery documents answer at the route and at the root", async () => {
  for (const p of [`/.well-known/oauth-protected-resource${ROUTE}`, `${ROUTE}/.well-known/oauth-protected-resource`]) {
    assert.deepEqual((await (await fetch(origin + p)).json()).authorization_servers, [PUBLIC]);
  }
  for (const p of [`${ROUTE}/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server${ROUTE}`, `/.well-known/openid-configuration${ROUTE}`]) {
    const md = await (await fetch(origin + p)).json();
    assert.equal(md.registration_endpoint, `${PUBLIC}/oauth/register`);
  }
});

test("registration takes only allowed redirect hosts", async () => {
  const bad = await post("/oauth/register", JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }), "application/json");
  assert.equal(bad.status, 400);
  const plainHttp = await post("/oauth/register", JSON.stringify({ redirect_uris: ["http://oauth-redirect.googleusercontent.com/r"] }), "application/json");
  assert.equal(plainHttp.status, 400);
  const res = await post("/oauth/register", JSON.stringify({ client_name: "Google", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" }), "application/json");
  assert.equal(res.status, 201);
  client = await res.json();
  assert.ok(client.client_secret);
});

test("a client id such as constructor is unknown", async () => {
  const res = await fetch(`${origin}${ROUTE}/oauth/authorize?${form({ client_id: "constructor", redirect_uri: REDIRECT })}`);
  assert.equal(res.status, 400);
});

test("approval: a wrong secret fails, the right one gives a code, the code works one time", async () => {
  const q = { client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
  const page = await fetch(`${origin}${ROUTE}/oauth/authorize?${form({ ...q, response_type: "code" })}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<strong>Google<\/strong>/);
  assert.equal((await post("/oauth/authorize", form({ ...q, approval_secret: "wrong" }))).status, 401);
  const ok = await post("/oauth/authorize", form({ ...q, approval_secret: SECRET }));
  assert.equal(ok.status, 302);
  const back = new URL(ok.headers.get("location"));
  assert.equal(back.searchParams.get("state"), "s1");
  const code = back.searchParams.get("code");
  const trade = () => post("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier }));
  const res = await trade();
  assert.equal(res.status, 200);
  tokens = await res.json();
  assert.equal(tokens.expires_in, 3600);
  assert.equal((await trade()).status, 400);
  assert.equal((await callMcp(tokens.access_token)).status, 200);
});

test("a confidential client can reuse its refresh token", async () => {
  const refresh = (rt) => post("/oauth/token", form({ grant_type: "refresh_token", refresh_token: rt, client_id: client.client_id, client_secret: client.client_secret }));
  const first = await refresh(tokens.refresh_token);
  assert.equal(first.status, 200);
  const next = await first.json();
  assert.equal((await callMcp(next.access_token)).status, 200);
  assert.equal((await refresh(tokens.refresh_token)).status, 200);
  assert.equal((await callMcp(next.access_token)).status, 200);
  assert.equal((await refresh(next.refresh_token)).status, 200);
});

test("the file holds no token that works, and a revoke from the command line reaches the running server", async () => {
  const q = { client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" };
  const code = new URL((await post("/oauth/authorize", form({ ...q, approval_secret: SECRET }))).headers.get("location")).searchParams.get("code");
  const t = await (await post("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier }))).json();
  assert.equal((await callMcp(t.access_token)).status, 200);
  const text = fs.readFileSync(FILE, "utf8");
  assert.ok(!text.includes(t.access_token) && !text.includes(t.refresh_token) && !text.includes(SECRET));
  assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
  // A second object on the same file stands for the command `github-mcp revoke`.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(make().revoke(client.client_id), true);
  assert.equal((await callMcp(t.access_token)).status, 401);
});

test("the log holds no token and no secret", () => {
  const all = logs.join("\n");
  for (const s of [SECRET, ADMIN, tokens.access_token, tokens.refresh_token, client.client_secret]) assert.ok(!all.includes(s));
});

test("audit: prototype names, bad Basic encoding, no redirect before approval, big bodies", async () => {
  for (const id of ["__proto__", "toString", "constructor", "hasOwnProperty"]) {
    const res = await fetch(`${origin}${ROUTE}/oauth/authorize?${form({ client_id: id, redirect_uri: REDIRECT })}`);
    assert.equal(res.status, 400, id);
    const tok = await post("/oauth/token", form({ grant_type: "authorization_code", client_id: id, code: "x" }));
    assert.equal(tok.status, 401, id);
  }
  const basic = await fetch(`${origin}${ROUTE}/oauth/token`, { method: "POST", headers: { authorization: `Basic ${Buffer.from("%zz:%zz").toString("base64")}`, "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token" });
  assert.equal(basic.status, 401);
  const reg = await (await post("/oauth/register", JSON.stringify({ redirect_uris: [REDIRECT] }), "application/json")).json();
  for (const q of [{ response_type: "token" }, { code_challenge_method: "plain", code_challenge: "x" }]) {
    const res = await fetch(`${origin}${ROUTE}/oauth/authorize?${form({ client_id: reg.client_id, redirect_uri: REDIRECT, ...q })}`, { redirect: "manual" });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
  }
  const big = await post("/oauth/register", "x".repeat(20 * 1024), "application/json");
  assert.equal(big.status, 413);
});

test("audit: strangers cannot fill the client table, and wrong tries never lock out the owner", async () => {
  for (let i = 0; i < 30; i++) {
    const r = await post("/oauth/register", JSON.stringify({ client_name: `spam${i}`, redirect_uris: [REDIRECT] }), "application/json");
    assert.equal(r.status, 201);
  }
  assert.ok(oauth.clients().filter((c) => !c.approved).length <= 10);
  const fresh = await (await post("/oauth/register", JSON.stringify({ client_name: "Owner", redirect_uris: [REDIRECT] }), "application/json")).json();
  const q = { client_id: fresh.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" };
  await Promise.all(Array.from({ length: 12 }, () => post("/oauth/authorize", form({ ...q, approval_secret: "wrong" }))));
  const ok = await post("/oauth/authorize", form({ ...q, approval_secret: SECRET }));
  assert.equal(ok.status, 302);
  assert.ok(new URL(ok.headers.get("location")).searchParams.get("code"));
});

async function isolated(t, { file, now, redirectHosts } = {}) {
  const own = file ?? path.join(fs.mkdtempSync(path.join(DIR, "own-")), "oauth.json");
  const auth = createOAuth({ approvalSecret: SECRET, publicUrl: PUBLIC, route: ROUTE, file: own, ...(now ? { now } : {}), ...(redirectHosts ? { redirectHosts } : {}) });
  const run = await serveHttp({ server, oauth: auth, route: ROUTE });
  t.after(() => run.close());
  const base = `http://127.0.0.1:${run.port}${ROUTE}`;
  const send = (p, body, type = "application/x-www-form-urlencoded") => fetch(base + p, { method: "POST", redirect: "manual", headers: { "content-type": type }, body });
  const query = (c, uri = REDIRECT) => ({ client_id: c.client_id, redirect_uri: uri, code_challenge: challenge, code_challenge_method: "S256" });
  return {
    file: own,
    auth,
    json: (p, body) => send(p, body, "application/json"),
    register: (meta) => send("/oauth/register", JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post", ...meta }), "application/json"),
    page: (c, uri) => fetch(`${base}/oauth/authorize?${form({ ...query(c, uri), response_type: "code" })}`),
    approve: (c, secret = SECRET) => send("/oauth/authorize", form({ ...query(c), approval_secret: secret })),
    trade: (c, res, secret = c.client_secret) => send("/oauth/token", form({ grant_type: "authorization_code", code: new URL(res.headers.get("location")).searchParams.get("code"), redirect_uri: REDIRECT, client_id: c.client_id, client_secret: secret, code_verifier: verifier })),
    refresh: (c, token) => send("/oauth/token", form({ grant_type: "refresh_token", refresh_token: token, client_id: c.client_id, client_secret: c.client_secret })),
    call: (token) => fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(init) }),
  };
}

test("confidential client can refresh again after its response is lost", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const first = await s.refresh(client, initial.refresh_token);
  assert.equal(first.status, 200);
  const next = await first.json();
  const retry = await s.refresh(client, initial.refresh_token);
  assert.equal(retry.status, 200);
  assert.ok((await retry.json()).refresh_token === initial.refresh_token);
  assert.equal((await s.call(next.access_token)).status, 200);
});

test("a confidential client can recover an unexpired pre-upgrade used refresh token", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const state = JSON.parse(fs.readFileSync(s.file, "utf8"));
  const key = crypto.createHash("sha256").update(initial.refresh_token).digest("hex");
  state.used[key] = state.refresh[key];
  delete state.refresh[key];
  state.refresh[crypto.createHash("sha256").update("the successor whose response was lost").digest("hex")] = { ...state.used[key] };
  fs.writeFileSync(s.file, JSON.stringify(state));
  assert.equal((await s.refresh({ ...client, client_secret: "bad" }, initial.refresh_token)).status, 401);
  const recovered = await s.refresh(client, initial.refresh_token);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).refresh_token, initial.refresh_token);
  assert.equal((await s.call(initial.access_token)).status, 200);
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 200);
});

test("a confidential client cannot recover a used refresh token the server has revoked", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const state = JSON.parse(fs.readFileSync(s.file, "utf8"));
  const key = crypto.createHash("sha256").update(initial.refresh_token).digest("hex");
  // What the old server left after it rejected a replay: the used row, and no live token.
  state.used[key] = state.refresh[key];
  state.refresh = {};
  state.access = {};
  fs.writeFileSync(s.file, JSON.stringify(state));
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 400);
});

test("signing in again forgets a confidential client's used refresh tokens", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const state = JSON.parse(fs.readFileSync(s.file, "utf8"));
  const key = crypto.createHash("sha256").update(initial.refresh_token).digest("hex");
  state.used[key] = state.refresh[key];
  state.refresh = {};
  fs.writeFileSync(s.file, JSON.stringify(state));
  await (await s.trade(client, await s.approve(client))).json();
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 400);
});

test("a confidential client cannot recover an expired used refresh token", async (t) => {
  let clock = Date.now();
  const s = await isolated(t, { now: () => clock });
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const state = JSON.parse(fs.readFileSync(s.file, "utf8"));
  const key = crypto.createHash("sha256").update(initial.refresh_token).digest("hex");
  state.used[key] = { ...state.refresh[key], exp: clock - 1 };
  delete state.refresh[key];
  fs.writeFileSync(s.file, JSON.stringify(state));
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 400);
  assert.equal((await s.call(initial.access_token)).status, 200);
});

test("a refresh token in a JSON request must be a string", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const response = await s.json("/oauth/token", JSON.stringify({ grant_type: "refresh_token", refresh_token: [initial.refresh_token], client_id: client.client_id, client_secret: client.client_secret }));
  assert.equal(response.status, 400);
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 200);
});

test("public client still rotates and rejects a reused refresh token", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({ token_endpoint_auth_method: "none" })).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const first = await s.refresh(client, initial.refresh_token);
  assert.equal(first.status, 200);
  const next = await first.json();
  assert.ok(next.refresh_token !== initial.refresh_token);
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 400);
  assert.equal((await s.call(next.access_token)).status, 401);
});

test("confidential refresh survives restart and requires client authentication", async (t) => {
  const s = await isolated(t);
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  const restarted = await isolated(t, { file: s.file });
  assert.equal((await restarted.refresh({ ...client, client_secret: "bad" }, initial.refresh_token)).status, 401);
  const response = await restarted.refresh(client, initial.refresh_token);
  assert.equal(response.status, 200);
  const next = await response.json();
  assert.ok(next.refresh_token === initial.refresh_token);
  assert.equal((await restarted.call(next.access_token)).status, 200);
  assert.ok(!fs.readFileSync(s.file, "utf8").includes(initial.refresh_token));
});

test("confidential refresh extends the refresh lifetime", async (t) => {
  let clock = Date.now();
  const s = await isolated(t, { now: () => clock });
  const client = await (await s.register({})).json();
  const initial = await (await s.trade(client, await s.approve(client))).json();
  clock += 29 * 24 * 3_600_000;
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 200);
  clock += 2 * 24 * 3_600_000;
  assert.equal((await s.refresh(client, initial.refresh_token)).status, 200);
});

test("test_owner_pending_when_strangers_flood_registration_then_owner_still_signs_in", async (t) => {
  const s = await isolated(t);
  const owner = await (await s.register({ client_name: "Owner" })).json();
  const before = fs.readFileSync(s.file, "utf8");
  for (let i = 0; i < 60; i++) assert.equal((await s.register({ client_name: `spam${i}` })).status, 201);
  const after = fs.readFileSync(s.file, "utf8");
  const page = await s.page(owner);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<strong>Owner<\/strong>/);
  assert.equal(after, before);
  const ok = await s.approve(owner);
  assert.equal(ok.status, 302);
  assert.equal((await s.trade(owner, ok, "wrong")).status, 401);
  const res = await s.trade(owner, ok);
  assert.equal(res.status, 200);
  assert.equal((await s.call((await res.json()).access_token)).status, 200);
  assert.deepEqual(s.auth.clients().map((c) => c.name), ["Owner"]);
});

test("test_owner_pending_when_server_restarts_then_owner_still_signs_in", async (t) => {
  const s = await isolated(t);
  const owner = await (await s.register({ client_name: "Owner" })).json();
  const next = await isolated(t, { file: s.file });
  const ok = await next.approve(owner);
  assert.equal(ok.status, 302);
  assert.equal((await next.trade(owner, ok)).status, 200);
});

test("test_pending_client_when_an_hour_passes_then_it_is_unknown_and_an_approved_one_stays", async (t) => {
  let clock = Date.now();
  const s = await isolated(t, { now: () => clock });
  const kept = await (await s.register({ client_name: "Kept" })).json();
  const late = await (await s.register({ client_name: "Late" })).json();
  assert.equal((await s.approve(kept)).status, 302);
  clock += 3_600_001;
  assert.equal((await s.page(late)).status, 400);
  assert.equal((await s.approve(late)).status, 400);
  assert.equal((await s.page(kept)).status, 200);
});

test("test_pending_client_id_when_altered_then_it_is_unknown", async (t) => {
  const s = await isolated(t);
  const real = await (await s.register({ client_name: "Real" })).json();
  const [nonce, claims, mac] = real.client_id.split(".");
  const forged = Buffer.from(Buffer.from(claims, "base64url").toString("utf8").replace("Real", "Fake")).toString("base64url");
  assert.notEqual(forged, claims);
  for (const id of [`${nonce}.${forged}.${mac}`, `${nonce}.${claims}`, `${nonce}.${claims}.`, `c_other.${claims}.${mac}`]) {
    assert.equal((await s.approve({ client_id: id })).status, 400, id);
  }
  assert.equal((await s.approve(real)).status, 302);
});

test("test_state_file_from_before_when_loaded_then_its_clients_and_tokens_still_work", async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(DIR, "old-")), "oauth.json");
  const digest = (v) => crypto.createHash("sha256").update(v).digest("hex");
  const row = (over) => ({ name: "Gemini", redirectUris: [REDIRECT], method: "client_secret_post", secret: digest("demo"), approved: true, at: "2026-01-01T00:00:00.000Z", ...over });
  const exp = Date.now() + 3_600_000;
  fs.writeFileSync(file, JSON.stringify({
    clients: { "gemini-web": row(), c_waiting: row({ approved: false, at: new Date().toISOString() }), c_stale: row({ approved: false }) },
    access: { [digest("old-access")]: { client: "gemini-web", exp } },
    refresh: { [digest("old-refresh")]: { client: "gemini-web", exp } },
    used: {},
  }));
  const s = await isolated(t, { file });
  for (let i = 0; i < 30; i++) await s.register({ client_name: `spam${i}` });
  assert.equal((await s.call("old-access")).status, 200);
  assert.equal((await s.refresh({ client_id: "gemini-web", client_secret: "demo" }, "old-refresh")).status, 200);
  assert.equal((await s.approve({ client_id: "c_waiting" })).status, 302);
  assert.deepEqual(s.auth.clients().map((c) => c.id), ["gemini-web", "c_waiting"]);
});

test("test_twenty_approved_clients_when_another_pending_one_is_approved_then_it_is_refused", async (t) => {
  const s = await isolated(t);
  const all = [];
  for (let i = 0; i < 21; i++) all.push(await (await s.register({ client_name: `c${i}` })).json());
  for (const c of all.slice(0, 20)) assert.equal((await s.approve(c)).status, 302);
  assert.equal((await s.approve(all[20])).status, 400);
  assert.equal((await s.approve(all[0])).status, 302);
  assert.equal(s.auth.clients().length, 20);
  assert.equal((await s.register({})).status, 400);
});

test("test_exact_callback_urls_when_another_path_on_the_host_registers_then_only_the_listed_url_connects", async (t) => {
  const loose = await isolated(t);
  const other = new URL("/r/other", REDIRECT).href;
  const early = await (await loose.register({ redirect_uris: [REDIRECT, other] })).json();
  const { redirectHosts } = loadConfig({ PUBLIC_URL: PUBLIC, GITHUB_TOKEN: "none", APPROVAL_SECRET: SECRET, DATA_DIR: DIR, ALLOWED_REDIRECT_HOSTS: REDIRECT });
  const s = await isolated(t, { file: loose.file, redirectHosts });
  for (const uri of [other, `${REDIRECT}/more`, `${REDIRECT}?next=1`]) assert.equal((await s.register({ redirect_uris: [uri] })).status, 400);
  assert.equal((await s.register({ redirect_uris: [REDIRECT, other] })).status, 400);
  assert.equal((await s.page(early)).status, 200);
  assert.equal((await s.page(early, other)).status, 400);
  const c = await (await s.register({})).json();
  assert.equal((await s.trade(c, await s.approve(c))).status, 200);
});

test("test_registration_when_its_metadata_is_too_long_for_a_client_id_then_it_is_refused", async (t) => {
  const s = await isolated(t);
  assert.equal((await s.register({ redirect_uris: [`${REDIRECT}/${"x".repeat(4000)}`] })).status, 400);
});

test("test_revoke_command_when_the_server_is_in_the_middle_of_a_save_then_the_client_stays_revoked", async (t) => {
  let during = null;
  const s = await isolated(t, {
    now: () => {
      const run = during;
      during = null;
      run?.();
      return Date.now();
    },
  });
  const c = await (await s.register({ client_name: "Revoked" })).json();
  const first = await (await s.trade(c, await s.approve(c))).json();
  let exit;
  // The refresh has read the state and has not saved it. Give the command
  // time to finish here, which it can do only when nothing holds it back.
  during = () => {
    const child = spawn(process.execPath, [new URL("../bin/github-mcp.mjs", import.meta.url).pathname, "revoke", c.client_id], {
      env: { DATA_DIR: path.dirname(s.file), PUBLIC_URL: PUBLIC, APPROVAL_SECRET: SECRET, GITHUB_TOKEN: "none" },
      stdio: "ignore",
    });
    exit = once(child, "exit");
    const end = Date.now() + 3000;
    while (Date.now() < end && fs.readFileSync(s.file, "utf8").includes(c.client_id)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  const next = await (await s.refresh(c, first.refresh_token)).json();
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(s.auth.clients(), []);
  for (const token of [first.access_token, next.access_token]) assert.equal((await s.call(token)).status, 401);
});

test("test_json_body_when_it_is_not_an_object_then_it_is_a_bad_request", async (t) => {
  const s = await isolated(t);
  for (const body of ["null", "[]", "1"]) {
    const reg = await s.json("/oauth/register", body);
    assert.equal(reg.status, 400, body);
    assert.equal((await reg.json()).error, "invalid_client_metadata", body);
    const tok = await s.json("/oauth/token", body);
    assert.equal(tok.status, 400, body);
    assert.equal((await tok.json()).error, "invalid_request", body);
  }
});
