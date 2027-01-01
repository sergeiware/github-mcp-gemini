// A small client for the GitHub REST and GraphQL APIs, on fetch. The token
// goes in the Authorization header and nowhere else: not in a log, not in an
// error. Supports both fine-grained PATs and GitHub App installation tokens
// (zero npm dependencies, RS256 JWT via node:crypto).
//
// Sources:
// - https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api
// - https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
// - https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 25_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const REPO_ROOT_PATH = /^\/repos\/[^/]+\/[^/]+\/?$/;
const REPO_TRANSFER_PATH = /^\/repos\/[^/]+\/[^/]+\/transfer\/?$/;
export const FORBIDDEN_USER_SCOPES = ["delete_repo", "admin:org"];

export function ownerFromPath(path) {
  const clean = String(path ?? "").split("?")[0];
  const match = /^\/(?:repos|orgs|users)\/([^/]+)(?:\/|$)/.exec(clean);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return match[1].toLowerCase();
  }
}

export function assertSafeRequest(method, path) {
  const m = String(method ?? "GET").toUpperCase();
  const clean = String(path ?? "").split("?")[0];
  const repoMatch = /^\/repos\/([^/]+)\/([^/]+)\/?$/.exec(clean);
  if (m === "DELETE" && repoMatch) {
    const [, rawOwner, rawRepo] = repoMatch;
    throw new GitHubError(
      403,
      `Repository deletion is disabled by server policy; delete it on GitHub at https://github.com/${rawOwner}/${rawRepo}/settings`,
    );
  }
  if (m === "POST" && REPO_TRANSFER_PATH.test(clean)) {
    throw new GitHubError(403, "Repository transfer is disabled by server policy");
  }
}

export class GitHubError extends Error {
  constructor(status, message, hint = "") {
    super(`GitHub answered ${status}: ${message}${hint ? `. ${hint}` : ""}`);
    this.name = "GitHubError";
    this.status = status;
  }
}

function hintFor(status, headers, path) {
  if (status === 401) return "The GitHub token of the server is not valid or has expired. The owner of the server must replace it";
  if ((status === 403 || status === 429) && headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    const wait = Number.isFinite(reset) ? Math.max(0, Math.ceil(reset - Date.now() / 1000)) : null;
    return `The rate limit is used up${wait !== null ? `. It resets in ${wait} seconds` : ""}`;
  }
  if (status === 403) return "The token has no permission for this. The owner can add the permission to the token";
  if (status === 404) return `Not found: ${path}. Check the owner, the repository, the path and the ref. A private repository that the token cannot see also gives 404`;
  if (status === 409) return "Conflict. The branch moved, or the repository is empty";
  if (status === 422) return "GitHub refused the input";
  return "";
}

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

export function signAppJwt({ appId, privateKey, now = () => Date.now() }) {
  const iat = Math.floor(now() / 1000) - 60;
  const exp = iat + 9 * 60;
  const header = b64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = b64urlJson({ iat, exp, iss: String(appId) });
  const input = `${header}.${payload}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return `${input}.${sig}`;
}

export function createGitHubAppAuth({ appId, installationId, privateKey, apiUrl = "https://api.github.com", fetch = globalThis.fetch, userAgent = "github-mcp-gemini", now = () => Date.now() }) {
  if (!appId || !installationId || !privateKey) throw new Error("GitHub App auth needs appId, installationId and privateKey");
  const base = apiUrl.replace(/\/+$/, "");
  let cached = null;
  let expiresAt = 0;
  let login = null;
  let accountType = null;

  // A call that the App itself makes, with its JWT.
  async function asApp(method, path, what, signal) {
    const jwt = signAppJwt({ appId, privateKey, now });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetch(`${base}/app/installations/${encodeURIComponent(String(installationId))}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "x-github-api-version": API_VERSION,
        "user-agent": userAgent,
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      let message = res.statusText || "error";
      try {
        const j = await res.json();
        if (j?.message) message = j.message;
      } catch {
        // No JSON body.
      }
      throw new GitHubError(res.status, message, `GitHub App installation ${what} failed`);
    }
    return res.json();
  }

  async function getToken({ signal } = {}) {
    if (cached && now() + REFRESH_MARGIN_MS < expiresAt) return cached;
    const data = await asApp("POST", "/access_tokens", "token exchange", signal);
    if (!data?.token) throw new GitHubError(502, "GitHub returned no installation token");
    cached = data.token;
    expiresAt = data.expires_at ? Date.parse(data.expires_at) : now() + 55 * 60_000;
    return cached;
  }

  // The account that the installation belongs to, in lower case.
  async function accountInfo({ signal } = {}) {
    if (!login) {
      const info = await asApp("GET", "", "lookup", signal);
      login = info.account.login.toLowerCase();
      accountType = info.account.type ?? null;
    }
    return { login, type: accountType };
  }

  async function account({ signal } = {}) {
    return (await accountInfo({ signal })).login;
  }

  return { id: String(installationId), getToken, account, accountInfo };
}

// `fetch` can be replaced, for tests. Accepts either a static `token` or a
// list of `installations` (from createGitHubAppAuth), one for each account.
export function createGitHub({ token, installations, userToken = null, userTokenProvider = null, allowedUserTokenOwners = [], apiUrl = "https://api.github.com", fetch = globalThis.fetch, userAgent = "github-mcp-gemini" }) {
  if (!installations && (typeof token !== "string" || token.trim() === "")) throw new Error("no GitHub token");
  const auths = installations ?? [{ id: "token", getToken: async () => token }];
  const userAuth = userTokenProvider
    ? { id: "user-token-cmd", getToken: userTokenProvider }
    : userToken
      ? { id: "user-token", getToken: async () => userToken }
      : !installations
        ? auths[0]
        : null;
  const allowedOwners = new Set((allowedUserTokenOwners ?? []).map((o) => String(o).trim().toLowerCase()).filter(Boolean));
  const isAllowedUserTokenOwner = (owner) => Boolean(owner) && allowedOwners.size > 0 && allowedOwners.has(String(owner).trim().toLowerCase());
  const base = apiUrl.replace(/\/+$/, "");
  let scopeCheckPromise = null;
  let checkedScopes = null;

  // The installations to use for an owner: its own first, then the others.
  async function authsFor(owner, signal) {
    if (auths.length === 1 || !owner) return auths;
    const names = await Promise.all(auths.map((a) => a.account({ signal }).catch(() => null)));
    const own = names.indexOf(String(owner).toLowerCase());
    return own < 1 ? auths : [auths[own], ...auths.filter((_, i) => i !== own)];
  }

  // A repository that moved between accounts keeps its old name as a redirect,
  // which only the new account's token can follow. So a 404 tries the next one.
  async function tryEach(list, run) {
    let missing;
    for (const auth of list) {
      try {
        return await run(auth);
      } catch (e) {
        if (e.status !== 404 && !e.notFound) throw e;
        missing ??= e;
      }
    }
    throw missing;
  }

  async function checkUserTokenScopes({ signal, force = false } = {}) {
    if (!userAuth) {
      throw new GitHubError(403, "This operation requires a user token (GITHUB_USER_TOKEN, GITHUB_USER_TOKEN_COMMAND, or GITHUB_TOKEN)");
    }
    if (!force && checkedScopes) {
      if (checkedScopes.forbidden.length) {
        throw new GitHubError(403, `User token carries forbidden scope(s): ${checkedScopes.forbidden.join(", ")}; refusing user-token tools`);
      }
      return checkedScopes;
    }
    if (!force && scopeCheckPromise) return scopeCheckPromise;
    scopeCheckPromise = (async () => {
      const res = await send(userAuth, "GET", "/user", { signal });
      const raw = res.headers.get("x-oauth-scopes");
      const scopes = raw === null ? [] : raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      const forbidden = scopes.filter((s) => FORBIDDEN_USER_SCOPES.includes(s));
      const result = { login: String(res.data?.login ?? "").toLowerCase() || null, scopes, forbidden };
      checkedScopes = result;
      if (forbidden.length) {
        throw new GitHubError(403, `User token carries forbidden scope(s): ${forbidden.join(", ")}; refusing user-token tools`);
      }
      return result;
    })();
    try {
      return await scopeCheckPromise;
    } catch (e) {
      if (!checkedScopes?.forbidden?.length) scopeCheckPromise = null;
      throw e;
    }
  }

  // Returns { status, headers, data }. `data` is JSON, text, or a Buffer.
  // `installation` (from `installations`) skips the choice by owner.
  async function request(method, path, { installation, signal, ...opts } = {}) {
    assertSafeRequest(method, path, opts.body);
    if (installation) return send(installation, method, path, { signal, ...opts });
    const owner = ownerFromPath(path);
    try {
      return await tryEach(owner ? await authsFor(owner, signal) : auths.slice(0, 1), (auth) => send(auth, method, path, { signal, ...opts }));
    } catch (e) {
      if ((e.status === 404 || e.notFound) && owner && installations && userAuth && isAllowedUserTokenOwner(owner)) {
        return userRequest(method, path, { owner, signal, ...opts });
      }
      throw e;
    }
  }

  async function userRequest(method, path, { owner, signal, ...opts } = {}) {
    assertSafeRequest(method, path, opts.body);
    const pathOwner = ownerFromPath(path);
    const explicitOwner = owner ? String(owner).trim().toLowerCase() : null;
    if (pathOwner && !isAllowedUserTokenOwner(pathOwner)) {
      throw new GitHubError(403, `Owner "${pathOwner}" is not in the server's allowed user-token owners list`);
    }
    if (explicitOwner && !isAllowedUserTokenOwner(explicitOwner)) {
      throw new GitHubError(403, `Owner "${explicitOwner}" is not in the server's allowed user-token owners list`);
    }
    if (!pathOwner && !explicitOwner && allowedOwners.size === 0) {
      throw new GitHubError(403, "User-token requests are disabled because no allowed repository owners are configured");
    }
    await checkUserTokenScopes({ signal });
    return send(userAuth, method, path, { signal, ...opts });
  }

  async function userGraphql(query, variables = {}, { owner, signal } = {}) {
    const targetOwner = owner ? String(owner).trim().toLowerCase() : null;
    if (!targetOwner || !isAllowedUserTokenOwner(targetOwner)) {
      throw new GitHubError(403, `Owner "${targetOwner ?? ""}" is not in the server's allowed user-token owners list`);
    }
    const r = await userRequest("POST", "/graphql", { owner: targetOwner, body: { query, variables }, signal });
    if (Array.isArray(r.data?.errors) && r.data.errors.length) {
      const msg = r.data.errors.map((e) => e.message).filter(Boolean).join("; ") || "GraphQL error";
      throw Object.assign(new GitHubError(422, msg), { notFound: r.data.errors.every((e) => e.type === "NOT_FOUND") });
    }
    return r.data?.data ?? null;
  }

  async function send(auth, method, path, { query, body, accept = "application/vnd.github+json", as = "json", signal } = {}) {
    assertSafeRequest(method, path, body);
    const activeToken = await auth.getToken({ signal });
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const options = {
      method,
      headers: {
        accept,
        authorization: `Bearer ${activeToken}`,
        "x-github-api-version": API_VERSION,
        "user-agent": userAgent,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: requestSignal,
    };
    const retryable = ["GET", "HEAD"].includes(String(method).toUpperCase());
    let res;
    let retried = false;
    try {
      res = await fetch(url, options);
    } catch (error) {
      if (!retryable || !(error instanceof TypeError) || requestSignal.aborted) throw error;
      await delay(200, undefined, { signal: requestSignal });
      retried = true;
      res = await fetch(url, options);
    }
    if (retryable && !retried && [502, 503, 504].includes(res.status) && !requestSignal.aborted) {
      await res.body?.cancel();
      await delay(200, undefined, { signal: requestSignal });
      res = await fetch(url, options);
    }
    if (!res.ok && res.status !== 304) {
      let message = res.statusText || "error";
      try {
        const j = await res.json();
        if (j?.message) message = j.message;
        if (Array.isArray(j?.errors) && j.errors.length) {
          message += ` (${j.errors.map((e) => (typeof e === "string" ? e : e.message ?? e.code)).filter(Boolean).join("; ")})`;
        }
      } catch {
        // No JSON body.
      }
      throw new GitHubError(res.status, message, hintFor(res.status, res.headers, path));
    }
    let data = null;
    if (res.status !== 204) {
      if (as === "buffer") data = Buffer.from(await res.arrayBuffer());
      else if (as === "text") data = await res.text();
      else {
        const t = await res.text();
        data = t ? JSON.parse(t) : null;
      }
    }
    return { status: res.status, headers: res.headers, data };
  }

  async function graphql(query, variables = {}, { owner, signal } = {}) {
    try {
      return await tryEach(await authsFor(owner, signal), async (installation) => {
        const r = await request("POST", "/graphql", { body: { query, variables }, installation, signal });
        if (Array.isArray(r.data?.errors) && r.data.errors.length) {
          const msg = r.data.errors.map((e) => e.message).filter(Boolean).join("; ") || "GraphQL error";
          throw Object.assign(new GitHubError(422, msg), { notFound: r.data.errors.every((e) => e.type === "NOT_FOUND") });
        }
        return r.data?.data ?? null;
      });
    } catch (e) {
      if ((e.status === 404 || e.notFound) && owner && installations && userAuth && isAllowedUserTokenOwner(owner)) {
        return userGraphql(query, variables, { owner, signal });
      }
      throw e;
    }
  }

  const get = (path, opts) => request("GET", path, opts).then((r) => r.data);

  return {
    request,
    userRequest,
    userGraphql,
    checkUserTokenScopes,
    hasUserToken: Boolean(userAuth),
    isAllowedUserTokenOwner,
    hasAllowedUserTokenOwners: allowedOwners.size > 0,
    get,
    graphql,
    installations: auths,
    authsFor,
    tokenFor: async (owner) => (await authsFor(owner))[0].getToken(),
  };
}

// One part of a path, for a URL. A path of a file keeps its slashes.
export const seg = (s) => encodeURIComponent(String(s));
export const filePath = (p) => String(p).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
