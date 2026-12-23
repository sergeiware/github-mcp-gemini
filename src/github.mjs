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

const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 25_000;
const REFRESH_MARGIN_MS = 5 * 60_000;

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

  async function getToken({ signal } = {}) {
    if (cached && now() + REFRESH_MARGIN_MS < expiresAt) return cached;
    const jwt = signAppJwt({ appId, privateKey, now });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetch(`${base}/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`, {
      method: "POST",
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
      throw new GitHubError(res.status, message, "GitHub App installation token exchange failed");
    }
    const data = await res.json();
    if (!data?.token) throw new GitHubError(502, "GitHub returned no installation token");
    cached = data.token;
    expiresAt = data.expires_at ? Date.parse(data.expires_at) : now() + 55 * 60_000;
    return cached;
  }

  return { getToken };
}

// `fetch` can be replaced, for tests. Accepts either a static `token` or an
// async `getToken` provider (for GitHub App installation tokens).
export function createGitHub({ token, getToken, apiUrl = "https://api.github.com", fetch = globalThis.fetch, userAgent = "github-mcp-gemini" }) {
  const loadAuth = getToken
    ? getToken
    : async () => {
        if (typeof token !== "string" || token.trim() === "") throw new Error("no GitHub token");
        return token;
      };
  if (!getToken && (typeof token !== "string" || token.trim() === "")) throw new Error("no GitHub token");
  const base = apiUrl.replace(/\/+$/, "");

  // Returns { status, headers, data }. `data` is JSON, text, or a Buffer.
  async function request(method, path, { query, body, accept = "application/vnd.github+json", as = "json", signal } = {}) {
    const activeToken = await loadAuth({ signal });
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetch(url, {
      method,
      headers: {
        accept,
        authorization: `Bearer ${activeToken}`,
        "x-github-api-version": API_VERSION,
        "user-agent": userAgent,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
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

  async function graphql(query, variables = {}, { signal } = {}) {
    const r = await request("POST", "/graphql", { body: { query, variables }, signal });
    if (Array.isArray(r.data?.errors) && r.data.errors.length) {
      const msg = r.data.errors.map((e) => e.message).filter(Boolean).join("; ") || "GraphQL error";
      throw new GitHubError(422, msg);
    }
    return r.data?.data ?? null;
  }

  const get = (path, opts) => request("GET", path, opts).then((r) => r.data);

  return { request, get, graphql, token: () => loadAuth({}) };
}

// One part of a path, for a URL. A path of a file keeps its slashes.
export const seg = (s) => encodeURIComponent(String(s));
export const filePath = (p) => String(p).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
