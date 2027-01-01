// OAuth 2.1 in front of the MCP server, for a chat product that accepts no
// fixed token, such as the Gemini app on the web. The product registers
// itself (RFC 7591), sends the owner to an approval page of this server, and
// trades a code for a token, with PKCE (RFC 7636). The discovery documents
// answer at the route and at the root with the route after them (RFC 8414,
// RFC 9728), because clients ask for both.
//
// Only the owner approves a connection: the page asks for the approval
// secret. A person who has the address and not that secret gets no token.
// The approval secret is not a bearer token: it opens the approval page and
// nothing else.
//
// Adapted from openmsg (src/oauth.mjs), with these changes: a list of allowed
// redirect hosts, short access tokens, public-client refresh reuse detection,
// no stored state for a client before the owner approves it, and stores with
// no prototype.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const CODE_MS = 5 * 60_000;
const ACCESS_MS = 3_600_000;
const REFRESH_MS = 30 * 24 * 3_600_000;
const UNAPPROVED_MS = 3_600_000;
const MAX_APPROVED = 20;
const MAX_CLIENT_ID = 2048;
const SLOW_AFTER = 10;
const LOCK_WAIT_MS = 10_000;
export const SCOPES = ["read", "write", "merge"];
const DEFAULT_NEW_SCOPE = "read";
const LEGACY_SCOPE = "merge";

// Gemini OAuth redirect hosts only by default. Other clients can be added via
// ALLOWED_REDIRECT_HOSTS when needed.
export const DEFAULT_REDIRECT_HOSTS = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
];

const random = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const sign = (key, purpose, value) => crypto.createHmac("sha256", key).update(`${purpose}:${value}`).digest("base64url");
export const sameText = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const bare = (o = {}) => Object.assign(Object.create(null), o);
const has = (o, k) => typeof k === "string" && Object.hasOwn(o, k);
const jsonObject = (text) => {
  const value = JSON.parse(text || "{}");
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
  return value;
};

// `redirectHosts`: a list of host names, exact https:// callback URLs, or
// ["*"] for any https host.
export function createOAuth({ approvalSecret, publicUrl, route, file, redirectHosts = DEFAULT_REDIRECT_HOSTS, title = "GitHub", now = () => Date.now(), log = () => {} }) {
  if (typeof approvalSecret !== "string" || approvalSecret.length < 16) throw new Error("the approval secret needs 16 characters or more");
  const base = new URL(publicUrl);
  const local = (h) => h === "127.0.0.1" || h === "localhost";
  if (base.protocol !== "https:" && !local(base.hostname)) throw new Error("PUBLIC_URL must start with https://");
  const issuer = publicUrl.replace(/\/+$/, "");
  const at = (p) => `${issuer}${p}`;
  const anyHost = redirectHosts.includes("*");

  // Clients and tokens survive a restart. A token is kept as its digest, so
  // the file gives no token that works.
  // The command `github-mcp revoke` edits the same file while the server
  // runs, so each use reads the file again, and each change runs in `locked`.
  const store = { clients: bare(), access: bare(), refresh: bare(), used: bare(), keys: bare() };
  const load = () => {
    let text = "{}";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      // No file yet. After any other error, a save would erase the clients.
      if (e.code !== "ENOENT") throw e;
    }
    for (const k of Object.keys(store)) store[k] = bare();
    try {
      const saved = JSON.parse(text);
      for (const k of Object.keys(store)) if (saved[k] && typeof saved[k] === "object") store[k] = bare(saved[k]);
    } catch {
      // A damaged file counts as empty.
    }
  };
  // Runs `change` on fresh state while no other process changes the file.
  // SQLite serves only as the lock: Node has no file lock of its own, and the
  // system frees this one when a process dies. `change` must not be async.
  const locked = (change) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = new DatabaseSync(`${file}.lock`);
    try {
      lock.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}; BEGIN IMMEDIATE`);
      load();
      return change();
    } finally {
      lock.close();
    }
  };
  const save = () => {
    const t = now();
    for (const kind of ["access", "refresh", "used"]) {
      for (const [k, v] of Object.entries(store[kind])) if (v.exp < t) delete store[kind][k];
    }
    pruneClients();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const codes = new Map();
  let tries = [];

  const metadata = {
    issuer,
    authorization_endpoint: at("/oauth/authorize"),
    token_endpoint: at("/oauth/token"),
    registration_endpoint: at("/oauth/register"),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [...SCOPES],
  };
  const resource = {
    resource: issuer,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [...SCOPES],
    resource_name: title,
  };
  const resourceMetadataUrl = at("/.well-known/oauth-protected-resource");

  const wellKnown = {
    [`${route}/.well-known/oauth-protected-resource`]: resource,
    [`/.well-known/oauth-protected-resource${route}`]: resource,
    [`${route}/.well-known/oauth-authorization-server`]: metadata,
    [`/.well-known/oauth-authorization-server${route}`]: metadata,
    [`${route}/.well-known/openid-configuration`]: metadata,
    [`/.well-known/openid-configuration${route}`]: metadata,
  };

  // Returns { client, scope } for a valid access token, or null.
  // Approved clients stored before scopes existed keep "merge" so existing
  // connections do not break; lower them by approving again.
  function validToken(header) {
    const m = /^Bearer\s+(\S+)$/i.exec(String(header ?? ""));
    if (!m) return null;
    load();
    const key = hash(m[1]);
    const row = has(store.access, key) ? store.access[key] : null;
    if (!row || row.exp <= now() || !has(store.clients, row.client)) return null;
    const clientRow = store.clients[row.client];
    const scope = SCOPES.includes(clientRow.scope) ? clientRow.scope : LEGACY_SCOPE;
    return { client: row.client, scope };
  }

  function handles(pathname) {
    return Object.hasOwn(wellKnown, pathname) || pathname.startsWith(`${route}/oauth/`);
  }

  // `send(code, body, headers)` writes JSON. `html(code, text)` writes a page.
  async function handle(req, pathname, body, { send, html, redirect, pause }) {
    load();
    if (Object.hasOwn(wellKnown, pathname)) {
      if (req.method !== "GET") return send(405, null, { allow: "GET" });
      return send(200, wellKnown[pathname], { "access-control-allow-origin": "*" });
    }
    const op = pathname.slice(`${route}/oauth/`.length);
    if (op === "register") return register(req, body, send);
    if (op === "authorize") return authorize(req, body, { send, html, redirect, pause });
    if (op === "token") return token(req, body, { send, pause });
    return send(404);
  }

  function allowedRedirect(u) {
    if (typeof u !== "string") return false;
    let url;
    try {
      url = new URL(u);
    } catch {
      return false;
    }
    if (local(url.hostname)) return url.protocol === "http:" || url.protocol === "https:";
    if (url.protocol !== "https:") return false;
    return anyHost || redirectHosts.includes(url.hostname) || redirectHosts.includes(u);
  }

  function pruneClients() {
    const t = now();
    for (const [id, c] of Object.entries(store.clients)) {
      if (!c.approved && t - Date.parse(c.at) > UNAPPROVED_MS) delete store.clients[id];
    }
  }

  const full = () => Object.values(store.clients).filter((c) => c.approved).length >= MAX_APPROVED;

  function pendingClient(id) {
    if (typeof id !== "string" || id.length > MAX_CLIENT_ID || !store.keys.registration) return null;
    const cut = id.lastIndexOf(".");
    const unsigned = id.slice(0, cut);
    if (cut === -1 || !sameText(id.slice(cut + 1), sign(store.keys.registration, "id", unsigned))) return null;
    const [name, redirectUris, method, at] = JSON.parse(Buffer.from(unsigned.slice(unsigned.indexOf(".") + 1), "base64url").toString("utf8"));
    if (now() - at > UNAPPROVED_MS) return null;
    const secret = method === "none" ? null : hash(sign(store.keys.registration, "secret", id));
    return { name, redirectUris, method, secret, approved: false, at: new Date(at).toISOString() };
  }

  function register(req, body, send) {
    if (req.method !== "POST") return send(405, null, { allow: "POST" });
    let meta;
    try {
      meta = jsonObject(body);
    } catch {
      return send(400, { error: "invalid_client_metadata", error_description: "the body is not a JSON object" });
    }
    const uris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
    if (uris.length === 0 || uris.length > 16 || !uris.every(allowedRedirect)) {
      log(`refused a registration: redirect address not allowed`);
      return send(400, {
        error: "invalid_redirect_uri",
        error_description: "each redirect_uri must be an allowed https address. The owner sets the hosts or exact URLs in ALLOWED_REDIRECT_HOSTS.",
      });
    }
    // Registration needs no auth, so a stranger can register too. The client
    // id carries its own signed metadata for one hour, and only an approval
    // stores a client, so no number of strangers can push the owner out.
    if (full()) {
      return send(400, { error: "invalid_client_metadata", error_description: "this server holds the most clients that it takes. The owner runs: github-mcp revoke <id>" });
    }
    const method = ["client_secret_post", "client_secret_basic"].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : "none";
    if (!store.keys.registration) {
      locked(() => {
        if (store.keys.registration) return;
        store.keys.registration = random(32);
        save();
      });
    }
    const name = String(meta.client_name ?? "a client").slice(0, 80);
    const claims = Buffer.from(JSON.stringify([name, uris, method, now()])).toString("base64url");
    const unsigned = `c_${random(12)}.${claims}`;
    const id = `${unsigned}.${sign(store.keys.registration, "id", unsigned)}`;
    if (id.length > MAX_CLIENT_ID) {
      return send(400, { error: "invalid_client_metadata", error_description: "the redirect_uris are too long" });
    }
    const secret = method === "none" ? null : sign(store.keys.registration, "secret", id);
    log(`registered the client ${id} (${name})`);
    return send(201, {
      client_id: id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    });
  }

  function page(client, params, error = null, selectedLevel = DEFAULT_NEW_SCOPE) {
    const host = new URL(params.redirect_uri).host;
    const selected = SCOPES.includes(selectedLevel) ? selectedLevel : DEFAULT_NEW_SCOPE;
    const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"]
      .map((k) => `<input type="hidden" name="${k}" value="${escape(params[k] ?? "")}">`)
      .join("");
    const levelOption = (value, label) =>
      `<label style="display:block;margin:.35rem 0"><input type="radio" name="access_level" value="${value}"${selected === value ? " checked" : ""}> ${label}</label>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}: approve a connection</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fafafa}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box}button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem}
fieldset{border:1px solid #ccc;padding:.6rem .9rem;margin:1rem 0}
.err{color:#b00020}code{background:#eee;padding:0 .3rem}</style></head><body>
<h1>Approve a connection</h1>
<p><strong>${escape(client.name)}</strong> asks for access to GitHub through <code>${escape(title)}</code>.</p>
<p>After the approval, the browser goes to <code>${escape(host)}</code>. Approve only if you started this connection there.</p>
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post">${hidden}
<fieldset><legend>Access level</legend>
${levelOption("read", "<strong>read</strong> — read repositories, files, issues, and pull requests")}
${levelOption("write", "<strong>write</strong> — read plus commits, patches, branches, issues, and pull requests on non-default, non-protected branches (no merging, no default-branch writes, no repo creation/settings/workflows)")}
${levelOption("merge", "<strong>merge</strong> — full access: read, write, merge pull requests, default-branch writes (per server policy), create repositories, change settings/topics, and run workflows")}
</fieldset>
<label for="s">Approval secret of this server</label>
<input id="s" name="approval_secret" type="password" autocomplete="off" required autofocus>
<button type="submit">Approve</button></form></body></html>`;
  }

  async function authorize(req, body, { send, html, redirect, pause }) {
    const params = req.method === "POST" ? Object.fromEntries(new URLSearchParams(body)) : Object.fromEntries(new URL(req.url, "http://local").searchParams);
    const find = () => (has(store.clients, params.client_id) ? store.clients[params.client_id] : pendingClient(params.client_id));
    const client = find();
    // With no known client or no known address, the page sends nobody back,
    // because the address could belong to an attacker.
    if (!client) return html(400, "<p>Unknown client. Register it first.</p>");
    if (!client.redirectUris.includes(params.redirect_uri) || !allowedRedirect(params.redirect_uri)) return html(400, "<p>That redirect_uri is not registered for this client, or this server no longer allows it.</p>");
    // Before the approval, an error shows a page and sends nobody to the
    // redirect address, so this server is no open redirect.
    const back = (query) => {
      const u = new URL(params.redirect_uri);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      if (params.state) u.searchParams.set("state", params.state);
      return redirect(u.toString());
    };
    if (req.method === "GET" && (params.response_type ?? "code") !== "code") return html(400, "<p>Only response_type=code is supported.</p>");
    if (!params.code_challenge || params.code_challenge_method !== "S256") return html(400, "<p>PKCE with S256 is required.</p>");
    if (req.method === "GET") return html(200, page(client, params));
    if (req.method !== "POST") return send(405, null, { allow: "GET, POST" });

    // The secret is compared first, so wrong tries from a stranger never
    // lock the owner out. Each wrong try waits, and many wrong tries in one
    // minute wait longer. The secret is random, so a guess cannot win.
    const t = now();
    if (!sameText(params.approval_secret ?? "", approvalSecret)) {
      tries = tries.filter((x) => t - x < 60_000);
      tries.push(t);
      await pause(tries.length > SLOW_AFTER ? 3000 : 500);
      log(`refused an approval for ${params.client_id}: wrong secret`);
      return html(401, page(client, params, "That is not the approval secret. Try again.", params.access_level));
    }
    const requestedLevel = params.access_level ?? DEFAULT_NEW_SCOPE;
    if (!SCOPES.includes(requestedLevel)) {
      return html(400, page(client, params, "Choose read, write, or merge.", DEFAULT_NEW_SCOPE));
    }
    const refused = locked(() => {
      const current = find();
      if (!current) return "<p>Unknown client. Register it first.</p>";
      if (!current.approved && full()) return "<p>This server holds the most clients that it takes. Remove one with: github-mcp-gemini revoke &lt;id&gt;</p>";
      current.approved = true;
      current.scope = requestedLevel;
      store.clients[params.client_id] = current;
      save();
      return null;
    });
    if (refused) return html(400, refused);
    for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
    const code = random(32);
    codes.set(hash(code), { client: params.client_id, redirectUri: params.redirect_uri, challenge: params.code_challenge, exp: t + CODE_MS });
    log(`the owner approved the client ${params.client_id} (${client.name})`);
    return back({ code });
  }

  function clientOf(req, params) {
    let id = params.client_id;
    let clientCredential = params.client_secret;
    const basic = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    if (basic) {
      const raw = Buffer.from(basic[1], "base64").toString("utf8");
      const at = raw.indexOf(":");
      try {
        id = decodeURIComponent(at === -1 ? raw : raw.slice(0, at));
        clientCredential = decodeURIComponent(at === -1 ? "" : raw.slice(at + 1));
      } catch {
        return null;
      }
    }
    if (!has(store.clients, id)) return null;
    const client = store.clients[id];
    if (client.secret && !(clientCredential && sameText(hash(clientCredential), client.secret))) return null;
    return { id, client };
  }

  function issue(clientId, existingRefresh = null) {
    const access = random(32);
    const refresh = existingRefresh ?? random(32);
    const t = now();
    store.access[hash(access)] = { client: clientId, exp: t + ACCESS_MS };
    store.refresh[hash(refresh)] = { client: clientId, exp: t + REFRESH_MS };
    save();
    const clientRow = store.clients[clientId];
    const scope = clientRow && SCOPES.includes(clientRow.scope) ? clientRow.scope : LEGACY_SCOPE;
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope };
  }

  function dropTokens(clientId) {
    for (const kind of ["access", "refresh"]) {
      for (const [k, v] of Object.entries(store[kind])) if (v.client === clientId) delete store[kind][k];
    }
  }

  async function token(req, body, { send, pause }) {
    if (req.method !== "POST") return send(405, null, { allow: "POST" });
    const type = String(req.headers["content-type"] ?? "");
    let params = {};
    try {
      params = type.includes("application/json") ? jsonObject(body) : Object.fromEntries(new URLSearchParams(body));
    } catch {
      return send(400, { error: "invalid_request" });
    }
    const cors = { "access-control-allow-origin": "*" };
    const { code, reply, wait } = locked(() => grant(req, params));
    if (wait) await pause(wait);
    return send(code, reply, cors);
  }

  function grant(req, params) {
    const invalid = { code: 400, reply: { error: "invalid_grant" }, wait: 300 };
    const who = clientOf(req, params);
    if (!who) return { code: 401, reply: { error: "invalid_client" }, wait: 300 };
    if (params.grant_type === "authorization_code") {
      const key = hash(params.code ?? "");
      const row = codes.get(key);
      codes.delete(key);
      const challenge = crypto.createHash("sha256").update(String(params.code_verifier ?? "")).digest("base64url");
      if (!row || row.exp < now() || row.client !== who.id || row.redirectUri !== params.redirect_uri || !sameText(challenge, row.challenge)) return invalid;
      if (who.client.secret) {
        for (const [k, v] of Object.entries(store.used)) if (v.client === who.id) delete store.used[k];
      }
      log(`gave a token to the client ${who.id}`);
      return { code: 200, reply: issue(who.id) };
    }
    if (params.grant_type === "refresh_token") {
      if (typeof params.refresh_token !== "string") return invalid;
      const key = hash(params.refresh_token);
      // Public-client reuse revokes that client's tokens. A confidential
      // client that has proved its secret gets a token used before this
      // upgrade back, but only while a successor of it is still live: no live
      // successor means the server revoked the client, and that stands.
      if (has(store.used, key) && store.used[key].client === who.id) {
        if (!Number.isFinite(store.used[key].exp) || store.used[key].exp <= now()) return invalid;
        if (who.client.secret) {
          const { exp } = store.used[key];
          if (!Object.values(store.refresh).some((r) => r.client === who.id && r.exp >= exp)) return invalid;
          delete store.used[key];
          return { code: 200, reply: issue(who.id, params.refresh_token) };
        }
        dropTokens(who.id);
        save();
        log(`a used refresh token came back for ${who.id}: revoked all its tokens`);
        return invalid;
      }
      const row = has(store.refresh, key) ? store.refresh[key] : null;
      if (!row || row.exp < now() || row.client !== who.id) return invalid;
      // A confidential client proves its identity on every token request.
      // Keep its refresh token so a lost response can safely be retried.
      if (who.client.secret) return { code: 200, reply: issue(who.id, params.refresh_token) };
      delete store.refresh[key];
      store.used[key] = { client: who.id, exp: row.exp };
      return { code: 200, reply: issue(who.id) };
    }
    return { code: 400, reply: { error: "unsupported_grant_type" } };
  }

  function revoke(clientId) {
    return locked(() => {
      if (clientId === "all") {
        for (const k of Object.keys(store)) store[k] = bare();
        save();
        return true;
      }
      if (!has(store.clients, clientId)) return false;
      dropTokens(clientId);
      delete store.clients[clientId];
      save();
      return true;
    });
  }

  function clients() {
    load();
    return Object.entries(store.clients).map(([id, c]) => ({
      id,
      name: c.name,
      approved: c.approved,
      scope: SCOPES.includes(c.scope) ? c.scope : LEGACY_SCOPE,
      at: c.at,
      redirectHosts: [...new Set(c.redirectUris.map((u) => new URL(u).host))],
    }));
  }

  return { handles, handle, validToken, resourceMetadataUrl, revoke, clients, metadata };
}
